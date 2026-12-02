import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { App } from '../../app.js';
import { TASK_STATUSES, TASK_TYPES } from '../../domain/types.js';
import { credentialStatus } from '../../config/env.js';
import { badRequest, notFound } from '../../lib/util.js';
import type { Provider } from '../../repositories/index.js';

const IdParam = z.object({ id: z.string().uuid() });
const TextIdParam = z.object({ id: z.string().min(1).max(64) });

export function providerView(app: App, p: Provider): Record<string, unknown> {
  // Never expose secret values; only whether the referenced credential is configured.
  const authMode =
    p.kind === 'simulated' ? 'não se aplica' : p.kind === 'claude_code' ? app.config.env.CLAUDE_AUTH_MODE : p.kind === 'codex_cli' ? app.config.env.CODEX_AUTH_MODE : 'api_key';
  const usesStoredLogin = authMode === 'claude_login' || authMode === 'chatgpt_login';
  return {
    ...p,
    authMode,
    credentialStatus: p.isSimulated ? 'not_required' : usesStoredLogin ? 'login_managed_by_cli' : credentialStatus(app.config, p.credentialRef),
  };
}

export function registerCoreRoutes(server: FastifyInstance, app: App): void {
  server.get('/api/health', async () => {
    await app.pool.query('SELECT 1');
    return { ok: true, time: app.clock.now().toISOString(), version: '0.1.0' };
  });

  // ---------------------------------------------------------------- tasks
  server.get('/api/tasks', async (req) => {
    const q = z
      .object({
        status: z.union([z.enum(TASK_STATUSES), z.string().transform((s) => s.split(',').filter(Boolean))]).optional(),
        projectId: z.string().uuid().optional(),
        parentId: z.string().optional(),
        rootOnly: z.coerce.boolean().optional(),
        agentId: z.string().optional(),
        search: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .parse(req.query);
    const statuses = Array.isArray(q.status) ? (q.status.filter((s) => (TASK_STATUSES as readonly string[]).includes(s)) as typeof TASK_STATUSES[number][]) : q.status;
    return app.repos.tasks.list({
      ...(statuses ? { status: statuses } : {}),
      ...(q.projectId ? { projectId: q.projectId } : {}),
      ...(q.rootOnly ? { parentId: null } : q.parentId ? { parentId: q.parentId } : {}),
      ...(q.agentId ? { agentId: q.agentId } : {}),
      ...(q.search ? { search: q.search } : {}),
      limit: q.limit,
      offset: q.offset,
    });
  });

  server.post('/api/tasks', async (req, reply) => {
    const task = await app.tasks.create(req.body as never, req.user ?? 'user');
    return reply.code(201).send(task);
  });

  server.get('/api/tasks/:id', async (req) => {
    const { id } = IdParam.parse(req.params);
    const task = await app.repos.tasks.get(id);
    if (!task) throw notFound('task');
    const [attempts, checkpoints, handoffs, routing, children, messages, events] = await Promise.all([
      app.repos.tasks.attempts(id),
      app.repos.checkpoints.list(id),
      app.repos.checkpoints.handoffs(id),
      app.repos.tasks.routingDecisions(id),
      app.repos.tasks.children(id),
      app.repos.conversations.messagesForTask(id),
      app.repos.tasks.events(id, { limit: 300 }),
    ]);
    return { task, attempts, checkpoints, handoffs, routing, children, messages, events };
  });

  server.get('/api/tasks/:id/events', async (req) => {
    const { id } = IdParam.parse(req.params);
    const q = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(2000).default(500) }).parse(req.query);
    return app.repos.tasks.events(id, { afterId: q.after, limit: q.limit });
  });

  server.post('/api/tasks/:id/cancel', async (req) => {
    const { id } = IdParam.parse(req.params);
    const body = z.object({ reason: z.string().max(500).optional() }).parse(req.body ?? {});
    return app.tasks.cancel(id, req.user ?? 'user', body.reason ?? 'cancelled by user');
  });

  server.post('/api/tasks/:id/retry', async (req) => {
    const { id } = IdParam.parse(req.params);
    const body = z.object({ maxCostUsd: z.number().positive().max(10_000).optional(), resetAttempts: z.boolean().optional() }).parse(req.body ?? {});
    return app.tasks.retry(id, req.user ?? 'user', body);
  });

  server.post('/api/tasks/:id/transfer', async (req) => {
    const { id } = IdParam.parse(req.params);
    const body = z.object({ agentId: z.string().min(1).max(64) }).parse(req.body);
    return app.tasks.transfer(id, body.agentId, req.user ?? 'user');
  });

  // ---------------------------------------------------------------- projects
  server.get('/api/projects', async () => app.repos.projects.list());
  server.post('/api/projects', async (req, reply) => {
    const body = z.object({ name: z.string().trim().min(2).max(120), description: z.string().max(5000).optional() }).parse(req.body);
    return reply.code(201).send(await app.tasks.createProject(body, req.user ?? 'user'));
  });
  server.get('/api/projects/:id', async (req) => {
    const { id } = IdParam.parse(req.params);
    const project = await app.repos.projects.get(id);
    if (!project) throw notFound('project');
    return project;
  });

  // ---------------------------------------------------------------- agents
  server.get('/api/agents', async () => app.repos.agents.list());

  const Permissions = z.object({
    fsRead: z.boolean(),
    fsWrite: z.boolean(),
    fsDelete: z.boolean(),
    shell: z.enum(['none', 'restricted', 'standard']),
    network: z.boolean(),
    webSearch: z.boolean(),
    canDelegate: z.boolean(),
    canMessage: z.boolean(),
    allowedTaskTypes: z.array(z.enum(TASK_TYPES)),
  });
  const Limits = z.object({
    maxConcurrent: z.number().int().min(1).max(20),
    maxTurns: z.number().int().min(1).max(500),
    timeoutMs: z.number().int().min(10_000).max(6 * 3600_000),
    maxCostPerTaskUsd: z.number().positive().max(10_000).nullable(),
    dailyBudgetUsd: z.number().positive().max(100_000).nullable(),
  });
  const AgentPatch = z
    .object({
      name: z.string().min(1).max(60),
      role: z.string().max(500),
      description: z.string().max(2000),
      providerId: z.string().min(1).max(64),
      model: z.string().max(100).nullable(),
      enabled: z.boolean(),
      priority: z.number().int().min(0).max(100),
      affinity: z.record(z.enum(TASK_TYPES), z.number().min(0).max(1)),
      typePriorities: z.record(z.enum(TASK_TYPES), z.number().int().min(0).max(100)),
      permissions: Permissions,
      limits: Limits,
      costTier: z.number().int().min(1).max(5),
    })
    .partial();

  server.patch('/api/agents/:id', async (req) => {
    const { id } = TextIdParam.parse(req.params);
    const patch = AgentPatch.parse(req.body);
    const before = await app.repos.agents.get(id);
    if (!before) throw notFound('agent');
    if (patch.providerId && !(await app.repos.providers.get(patch.providerId))) throw badRequest(`unknown provider ${patch.providerId}`);
    const updated = await app.repos.agents.update(id, patch);
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'agent.update', entityType: 'agent', entityId: id, details: { changes: patch } });
    app.bus.publish('agent.updated', { agentId: id });
    return updated;
  });

  // ---------------------------------------------------------------- providers
  server.get('/api/providers', async () => (await app.repos.providers.list()).map((p) => providerView(app, p)));

  const ProviderPatch = z
    .object({
      displayName: z.string().min(1).max(100),
      enabled: z.boolean(),
      // Only the NAME of the env var is stored; values are never accepted through the API (ADR-0008).
      credentialRef: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/, 'must be an environment variable name').nullable(),
      config: z.record(z.string(), z.union([z.string().max(500), z.number(), z.boolean(), z.null()])),
    })
    .partial();

  server.patch('/api/providers/:id', async (req) => {
    const { id } = TextIdParam.parse(req.params);
    const patch = ProviderPatch.parse(req.body);
    if (!(await app.repos.providers.get(id))) throw notFound('provider');
    const updated = await app.repos.providers.update(id, {
      ...patch,
      ...(patch.enabled === false ? { healthState: 'disabled' as const, healthReason: 'disabled by user' } : {}),
      ...(patch.enabled === true ? { healthState: 'unknown' as const, healthReason: null, availableAt: null } : {}),
    });
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'provider.update', entityType: 'provider', entityId: id, details: { changes: patch } });
    app.bus.publish('provider.status', { providerId: id, healthState: updated.healthState });
    return providerView(app, updated);
  });
}
