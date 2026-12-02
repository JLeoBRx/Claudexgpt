import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { App } from '../../app.js';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../../domain/defaults.js';

/** Settings, audit and dashboard routes (extended in later phases). */
export function registerExtendedRoutes(server: FastifyInstance, app: App): void {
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
    const next = {
      ...current,
      ...patch,
      limits: { ...current.limits, ...(patch.limits ?? {}) },
      circuitBreaker: { ...current.circuitBreaker, ...(patch.circuitBreaker ?? {}) },
    };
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

  server.get('/api/audit', async (req) => {
    const q = z.object({ entityType: z.string().max(50).optional(), entityId: z.string().max(100).optional(), action: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query);
    return app.repos.audit.list(q);
  });
}
