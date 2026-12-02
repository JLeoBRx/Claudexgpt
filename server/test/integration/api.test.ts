import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestApp, TEST_ADMIN_PASSWORD, type TestContext } from '../helpers/app.js';
import { buildServer } from '../../src/api/server.js';

let ctx: TestContext;
let server: FastifyInstance;
let cookie = '';

beforeAll(async () => {
  ctx = await createTestApp({ OPENAI_API_KEY: 'sk-test-secret-value-0123456789' });
  server = await buildServer(ctx.app);
});
afterAll(async () => {
  await server.close();
  await ctx.cleanup();
});

describe('API authentication', () => {
  it('health is public, everything else requires a session', async () => {
    expect((await server.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    expect((await server.inject({ method: 'GET', url: '/api/tasks' })).statusCode).toBe(401);
  });

  it('rejects wrong credentials and logs the failure', async () => {
    const res = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'wrong-password' } });
    expect(res.statusCode).toBe(401);
    const audit = await ctx.app.repos.audit.list({ action: 'auth.login_failed' });
    expect(audit.length).toBeGreaterThan(0);
  });

  it('logs in with an HttpOnly SameSite=Strict cookie', async () => {
    const res = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: TEST_ADMIN_PASSWORD } });
    expect(res.statusCode).toBe(200);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    cookie = setCookie.split(';')[0] ?? '';
    expect(JSON.parse(res.body).token).toBeUndefined();
  });

  it('requires the CSRF header for cookie-authenticated mutations', async () => {
    const payload = { title: 'Criar documento', description: 'teste', type: 'documentation' };
    const noCsrf = await server.inject({ method: 'POST', url: '/api/tasks', headers: { cookie }, payload });
    expect(noCsrf.statusCode).toBe(403);
    const ok = await server.inject({ method: 'POST', url: '/api/tasks', headers: { cookie, 'x-aicc-csrf': '1' }, payload });
    expect(ok.statusCode).toBe(201);
    const task = JSON.parse(ok.body);
    const detail = await server.inject({ method: 'GET', url: `/api/tasks/${task.id}`, headers: { cookie } });
    const body = JSON.parse(detail.body);
    expect(body.task.title).toBe('Criar documento');
    expect(body.messages[0].kind).toBe('user_request');
  });

  it('bearer tokens work for API clients', async () => {
    const login = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: TEST_ADMIN_PASSWORD, tokenInBody: true } });
    const { token } = JSON.parse(login.body);
    const res = await server.inject({ method: 'GET', url: '/api/agents', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toHaveLength(3);
  });
});

describe('API never exposes secrets', () => {
  it('provider view reports credential status only', async () => {
    const res = await server.inject({ method: 'GET', url: '/api/providers', headers: { cookie } });
    expect(res.body).not.toContain('sk-test-secret-value');
    const providers = JSON.parse(res.body) as Array<{ id: string; credentialStatus: string }>;
    expect(providers.find((p) => p.id === 'openai_api')?.credentialStatus).toBe('configured');
    expect(providers.find((p) => p.id === 'claude_code')?.credentialStatus).toBe('missing');
  });

  it('refuses secret values as credential references', async () => {
    const res = await server.inject({ method: 'PATCH', url: '/api/providers/openai_api', headers: { cookie, 'x-aicc-csrf': '1' }, payload: { credentialRef: 'sk-abc123' } });
    expect(res.statusCode).toBe(400);
  });

  it('validates input with clear errors', async () => {
    const res = await server.inject({ method: 'POST', url: '/api/tasks', headers: { cookie, 'x-aicc-csrf': '1' }, payload: { title: 'x' } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe('validation');
  });

  it('records settings changes in the audit log', async () => {
    const res = await server.inject({ method: 'PUT', url: '/api/settings', headers: { cookie, 'x-aicc-csrf': '1' }, payload: { coordinatorPreference: ['chatgpt', 'claude'] } });
    expect(res.statusCode).toBe(200);
    expect((await ctx.app.settings()).coordinatorPreference[0]).toBe('chatgpt');
    const audit = await ctx.app.repos.audit.list({ action: 'settings.update' });
    expect(audit[0]?.actorId).toBe('admin');
  });
});
