import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.js';
import { newSessionToken, verifyPassword } from '../security/password.js';
import { sha256 } from '../lib/util.js';

export const SESSION_COOKIE = 'aicc_session';
export const CSRF_HEADER = 'x-aicc-csrf';

const PUBLIC_ROUTES = new Set(['/api/health', '/api/auth/login']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MAX_ATTEMPTS = 10;
const WINDOW_MS = 15 * 60 * 1000;

declare module 'fastify' {
  interface FastifyRequest {
    user: string | null;
  }
}

const LoginBody = z.object({
  username: z.string().min(1).max(100),
  password: z.string().min(1).max(500),
  /** API clients may ask for the token in the body to use it as a Bearer token. */
  tokenInBody: z.boolean().optional(),
});

export function registerAuth(server: FastifyInstance, app: App): void {
  const attempts = new Map<string, { count: number; resetAt: number }>();
  server.decorateRequest('user', null);

  server.post('/api/auth/login', async (req, reply) => {
    const ip = req.ip;
    const now = Date.now();
    const entry = attempts.get(ip);
    if (entry && entry.resetAt > now && entry.count >= MAX_ATTEMPTS) {
      return reply.code(429).send({ error: 'too_many_attempts', message: 'Muitas tentativas. Aguarde alguns minutos.' });
    }
    const body = LoginBody.parse(req.body);
    const ok = await checkCredentials(app, body.username, body.password);
    if (!ok) {
      const e = entry && entry.resetAt > now ? entry : { count: 0, resetAt: now + WINDOW_MS };
      e.count += 1;
      attempts.set(ip, e);
      await app.repos.audit.log({ actorType: 'user', actorId: body.username.slice(0, 100), action: 'auth.login_failed', details: { ip } });
      return reply.code(401).send({ error: 'invalid_credentials', message: 'Usuário ou senha inválidos.' });
    }
    attempts.delete(ip);
    const token = newSessionToken();
    const expiresAt = new Date(Date.now() + app.config.env.AICC_SESSION_TTL_HOURS * 3600_000);
    await app.repos.sessions.create({ tokenHash: sha256(token), username: body.username, expiresAt, ip, userAgent: req.headers['user-agent'] });
    await app.repos.audit.log({ actorType: 'user', actorId: body.username, action: 'auth.login', details: { ip } });
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: app.config.isProduction || (app.config.env.AICC_PUBLIC_ORIGIN?.startsWith('https://') ?? false),
      path: '/',
      expires: expiresAt,
    });
    return { username: body.username, expiresAt: expiresAt.toISOString(), ...(body.tokenInBody ? { token } : {}) };
  });

  server.post('/api/auth/logout', async (req, reply) => {
    const token = extractToken(req);
    if (token) await app.repos.sessions.revoke(sha256(token));
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  server.get('/api/auth/me', async (req) => ({ username: req.user }));

  server.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const urlPath = req.url.split('?')[0] ?? '';
    const isApi = urlPath.startsWith('/api/') || urlPath === '/ws';
    if (!isApi || PUBLIC_ROUTES.has(urlPath)) return;
    const fromCookie = req.cookies[SESSION_COOKIE];
    const token = extractToken(req);
    if (!token) return reply.code(401).send({ error: 'unauthenticated', message: 'Autenticação necessária.' });
    const session = await app.repos.sessions.touch(sha256(token));
    if (!session) return reply.code(401).send({ error: 'session_expired', message: 'Sessão inválida ou expirada.' });
    // CSRF: cookie-authenticated state changes must carry a custom header (cannot be sent cross-site without CORS).
    if (fromCookie && token === fromCookie && !SAFE_METHODS.has(req.method) && req.headers[CSRF_HEADER] !== '1') {
      return reply.code(403).send({ error: 'csrf', message: `Cabeçalho ${CSRF_HEADER} ausente.` });
    }
    req.user = session.username;
  });
}

function extractToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim() || null;
  const fromQuery = (req.query as Record<string, unknown> | undefined)?.['token'];
  if (req.url.startsWith('/ws') && typeof fromQuery === 'string') return fromQuery;
  return req.cookies[SESSION_COOKIE] ?? null;
}

async function checkCredentials(app: App, username: string, password: string): Promise<boolean> {
  const env = app.config.env;
  const userOk = username === env.AICC_ADMIN_USER;
  if (env.AICC_ADMIN_PASSWORD_HASH) {
    const pwOk = await verifyPassword(password, env.AICC_ADMIN_PASSWORD_HASH).catch(() => false);
    return userOk && pwOk;
  }
  if (!app.config.isProduction && env.AICC_ADMIN_PASSWORD) {
    // Constant-time-ish comparison through hashing (dev convenience mode only).
    return userOk && sha256(password) === sha256(env.AICC_ADMIN_PASSWORD);
  }
  return false;
}
