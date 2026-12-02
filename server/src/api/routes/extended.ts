import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Runtime } from '../../runtime.js';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../../domain/defaults.js';
import { MEMORY_KINDS } from '../../domain/types.js';
import { ApprovalService } from '../../security/approval-service.js';
import { badRequest, notFound } from '../../lib/util.js';
import { providerView } from './core.js';

const UuidParam = z.object({ id: z.string().uuid() });
const TextIdParam = z.object({ id: z.string().min(1).max(64) });

/** Settings, conversations, memory, research, approvals, provider monitor, dashboard, files. */
export function registerExtendedRoutes(server: FastifyInstance, app: App, runtime: Runtime | null): void {
  const approvals = new ApprovalService(app);

  // ---------------------------------------------------------------- settings & audit
  server.get('/api/settings', async () => app.settings());

  const SettingsPatch = z
    .object({
      coordinatorPreference: z.array(z.string().min(1).max(64)).min(1).max(10),
      fallbackChains: z.record(z.string(), z.array(z.string().min(1).max(64)).max(10)),
      typePreferences: z.record(z.string(), z.array(z.string().min(1).max(64)).max(10)),
      limits: z
        .object({
          maxMessagesPerConversation: z.number().int().min(2).max(500),
          maxPairExchanges: z.number().int().min(1).max(50),
          maxDelegationDepth: z.number().int().min(0).max(10),
          maxSubtasksPerTask: z.number().int().min(0).max(50),
          maxIterationsPerTask: z.number().int().min(1).max(50),
          maxReviewCycles: z.number().int().min(0).max(10),
          maxRetriesPerProvider: z.number().int().min(0).max(10),
          maxTasksPerRoot: z.number().int().min(1).max(500),
        })
        .partial(),
      circuitBreaker: z.object({ failureThreshold: z.number().int().min(1).max(50), cooldownMs: z.number().int().min(1000).max(24 * 3600_000) }).partial(),
      autoReview: z.record(z.string(), z.boolean()),
      globalDailyBudgetUsd: z.number().positive().max(1_000_000).nullable(),
    })
    .partial();

  server.put('/api/settings', async (req) => {
    const patch = SettingsPatch.parse(req.body);
    const current = await app.settings();
    const next = { ...current, ...patch, limits: { ...current.limits, ...(patch.limits ?? {}) }, circuitBreaker: { ...current.circuitBreaker, ...(patch.circuitBreaker ?? {}) } };
    await app.repos.settings.set(SETTINGS_KEY, next, req.user ?? 'user');
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'settings.update', entityType: 'settings', entityId: SETTINGS_KEY, details: { changes: patch } });
    app.bus.publish('settings.updated', {});
    return next;
  });

  server.post('/api/settings/reset', async (req) => {
    await app.repos.settings.set(SETTINGS_KEY, DEFAULT_SETTINGS, req.user ?? 'user');
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'settings.reset', entityType: 'settings', entityId: SETTINGS_KEY });
    return DEFAULT_SETTINGS;
  });

  const Pricing = z.record(z.string().min(1).max(100), z.object({ inputPerMTok: z.number().min(0).max(10_000), outputPerMTok: z.number().min(0).max(10_000), cachedInputPerMTok: z.number().min(0).max(10_000).optional() }));
  server.get('/api/settings/pricing', async () => app.repos.settings.get('pricing', {}));
  server.put('/api/settings/pricing', async (req) => {
    const pricing = Pricing.parse(req.body);
    await app.repos.settings.set('pricing', pricing, req.user ?? 'user');
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'settings.pricing', entityType: 'settings', entityId: 'pricing', details: { models: Object.keys(pricing) } });
    return pricing;
  });

  server.get('/api/audit', async (req) => {
    const q = z.object({ entityType: z.string().max(50).optional(), entityId: z.string().max(100).optional(), action: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query);
    return app.repos.audit.list(q);
  });

  // ---------------------------------------------------------------- dashboard
  server.get('/api/dashboard', async () => {
    const [counts, agents, providers, running, recent, approvalsPending, handoffs] = await Promise.all([
      app.repos.tasks.countByStatus(),
      app.repos.agents.list(),
      app.repos.providers.list(),
      app.repos.tasks.list({ status: 'running', limit: 50 }),
      app.repos.tasks.list({ limit: 15 }),
      app.repos.approvals.list('pending', 50),
      app.repos.checkpoints.handoffs(undefined, 10),
    ]);
    const providerById = new Map(providers.map((p) => [p.id, p]));
    return {
      counts,
      agents: agents.map((a) => {
        const p = providerById.get(a.providerId);
        const working = running.filter((t) => t.assignedAgentId === a.id);
        return { id: a.id, name: a.name, role: a.role, enabled: a.enabled, providerId: a.providerId, isSimulated: p?.isSimulated ?? false, healthState: p?.healthState ?? 'unknown', availableAt: p?.availableAt ?? null, authStatus: p?.authStatus ?? 'unknown', working: working.map((t) => ({ id: t.id, title: t.title })) };
      }),
      running,
      recent,
      approvalsPending: approvalsPending.length,
      recentHandoffs: handoffs,
    };
  });

  // ---------------------------------------------------------------- conversations
  server.get('/api/conversations', async (req) => {
    const q = z.object({ projectId: z.string().uuid().optional(), status: z.enum(['open', 'closed']).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return app.repos.conversations.list(q);
  });
  server.get('/api/conversations/:id', async (req) => {
    const { id } = UuidParam.parse(req.params);
    const conversation = await app.repos.conversations.get(id);
    if (!conversation) throw notFound('conversation');
    return { conversation, messages: await app.repos.conversations.messages(id, 2000) };
  });
  server.post('/api/conversations/:id/messages', async (req, reply) => {
    const { id } = UuidParam.parse(req.params);
    const body = z.object({ to: z.string().min(1).max(64).nullable().default(null), content: z.string().trim().min(1).max(20_000), expectsReply: z.boolean().default(true) }).parse(req.body);
    if (!runtime) throw badRequest('runtime not available');
    const conversation = await app.repos.conversations.get(id);
    if (!conversation) throw notFound('conversation');
    const rootTask = conversation.rootTaskId ? await app.repos.tasks.get(conversation.rootTaskId) : null;
    const r = await runtime.conversations.post({ conversation, task: rootTask, fromAgentId: 'user', toAgentId: body.to, kind: body.expectsReply ? 'question' : 'message', content: body.content, expectsReply: body.expectsReply && !!body.to });
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'message.send', entityType: 'conversation', entityId: id, details: { to: body.to } });
    return reply.code(201).send(r);
  });

  // ---------------------------------------------------------------- memory
  server.get('/api/memory', async (req) => {
    const q = z.object({ projectId: z.string().uuid().optional(), kind: z.enum(MEMORY_KINDS).optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query);
    return app.repos.memory.list({ ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.kind ? { kind: q.kind } : {}), limit: q.limit });
  });
  server.get('/api/memory/search', async (req) => {
    const q = z.object({ q: z.string().trim().min(2).max(300), projectId: z.string().uuid().optional() }).parse(req.query);
    if (!runtime) throw badRequest('runtime not available');
    return runtime.memory.search(q.q, { projectId: q.projectId ?? null, limit: 20 });
  });
  server.post('/api/memory', async (req, reply) => {
    const body = z.object({ projectId: z.string().uuid().nullable(), kind: z.enum(MEMORY_KINDS), title: z.string().trim().min(1).max(300), content: z.string().max(20_000).default(''), importance: z.number().int().min(1).max(5).default(3), tags: z.array(z.string().max(40)).max(20).default([]) }).parse(req.body);
    if (!runtime) throw badRequest('runtime not available');
    return reply.code(201).send(await runtime.memory.add({ ...body, sourceAgentId: null }, { type: 'user', id: req.user ?? 'user' }));
  });
  server.patch('/api/memory/:id', async (req) => {
    const { id } = UuidParam.parse(req.params);
    const body = z.object({ title: z.string().min(1).max(300), content: z.string().max(20_000), status: z.enum(['active', 'resolved', 'superseded', 'done']), importance: z.number().int().min(1).max(5) }).partial().parse(req.body);
    const updated = await app.repos.memory.update(id, body);
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'memory.update', entityType: 'memory', entityId: id, details: body });
    app.bus.publish('memory.updated', { entryId: id });
    return updated;
  });

  // ---------------------------------------------------------------- research
  server.get('/api/research', async (req) => {
    const q = z.object({ projectId: z.string().uuid().optional(), status: z.enum(['valid', 'stale', 'disputed', 'quarantined']).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return app.repos.research.list(q);
  });
  server.get('/api/research/lookup', async (req) => {
    const q = z.object({ q: z.string().trim().min(3).max(500), projectId: z.string().uuid().optional() }).parse(req.query);
    if (!runtime) throw badRequest('runtime not available');
    return runtime.research.lookup(q.q, { projectId: q.projectId ?? null, minScore: 0.2, limit: 10 });
  });
  server.post('/api/research/:id/status', async (req) => {
    const { id } = UuidParam.parse(req.params);
    const body = z.object({ status: z.enum(['valid', 'stale', 'disputed', 'quarantined']) }).parse(req.body);
    await app.repos.research.setStatus(id, body.status);
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'research.status', entityType: 'research', entityId: id, details: body });
    return app.repos.research.get(id);
  });

  // ---------------------------------------------------------------- approvals
  server.get('/api/approvals', async (req) => {
    const q = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'expired', 'consumed']).optional() }).parse(req.query);
    return app.repos.approvals.list(q.status, 200);
  });
  server.post('/api/approvals/:id/decision', async (req) => {
    const { id } = UuidParam.parse(req.params);
    const body = z.object({ decision: z.enum(['approved', 'rejected']), reason: z.string().max(1000).optional() }).parse(req.body);
    return approvals.decide(id, body.decision, req.user ?? 'user', body.reason ?? null);
  });

  // ---------------------------------------------------------------- provider monitor
  server.get('/api/providers/:id/monitor', async (req) => {
    const { id } = TextIdParam.parse(req.params);
    const provider = await app.repos.providers.get(id);
    if (!provider) throw notFound('provider');
    const [errors, limits, usage] = await Promise.all([
      app.repos.providers.recentErrors(id, 50),
      app.pool.query('SELECT source, data, created_at FROM provider_limit_snapshots WHERE provider_id = $1 ORDER BY created_at DESC LIMIT 20', [id]),
      app.repos.providers.usageSummary(14),
    ]);
    return { provider: providerView(app, provider), errors, limits: limits.rows, usage: usage.filter((u) => u.providerId === id) };
  });
  server.post('/api/providers/:id/check', async (req) => {
    const { id } = TextIdParam.parse(req.params);
    if (!runtime) throw badRequest('runtime not available');
    const provider = await app.repos.providers.get(id);
    if (!provider) throw notFound('provider');
    if (!runtime.registry.has(provider.kind)) throw badRequest('provider adapter not enabled');
    const updated = await runtime.health.check(provider);
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'provider.check', entityType: 'provider', entityId: id, details: { authStatus: updated.authStatus } });
    return providerView(app, updated);
  });
  server.post('/api/providers/:id/reset', async (req) => {
    const { id } = TextIdParam.parse(req.params);
    const updated = await app.repos.providers.update(id, { healthState: 'unknown', healthReason: 'reiniciado manualmente', availableAt: null, consecutiveFailures: 0 });
    await app.repos.audit.log({ actorType: 'user', actorId: req.user ?? 'user', action: 'provider.reset', entityType: 'provider', entityId: id });
    app.bus.publish('provider.status', { providerId: id, healthState: 'unknown' });
    return providerView(app, updated);
  });
  server.get('/api/usage', async (req) => {
    const q = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }).parse(req.query);
    return app.repos.providers.usageSummary(q.days);
  });
  server.get('/api/errors', async () => app.repos.providers.recentErrors(null, 100));

  // ---------------------------------------------------------------- operational memory
  server.get('/api/checkpoints', async () => app.repos.checkpoints.recent(50));
  server.get('/api/handoffs', async () => app.repos.checkpoints.handoffs(undefined, 100));

  // ---------------------------------------------------------------- shared files
  server.get('/api/projects/:id/files', async (req) => {
    const { id } = UuidParam.parse(req.params);
    const project = await app.repos.projects.get(id);
    if (!project) throw notFound('project');
    const [files, artifacts] = await Promise.all([app.workspace.list(project, '.'), app.repos.artifacts.latest(id)]);
    return { files, artifacts };
  });
  server.get('/api/projects/:id/file', async (req) => {
    const { id } = UuidParam.parse(req.params);
    const q = z.object({ path: z.string().min(1).max(500) }).parse(req.query);
    const project = await app.repos.projects.get(id);
    if (!project) throw notFound('project');
    const [file, history] = await Promise.all([app.workspace.read(project, q.path), app.repos.artifacts.history(id, q.path)]);
    return { ...file, history };
  });
  server.get('/api/projects/:id/memory', async (req) => {
    const { id } = UuidParam.parse(req.params);
    if (!runtime) throw badRequest('runtime not available');
    const snap = await runtime.memory.snapshot(id);
    if (!snap) throw notFound('project');
    return snap;
  });
}
