import type { App } from './app.js';
import type { ProviderKind } from './domain/types.js';
import { ProviderRegistry } from './providers/registry.js';
import type { ProviderAdapter } from './providers/types.js';
import { HealthMonitor } from './orchestrator/health.js';
import { Router } from './orchestrator/router.js';
import { CoordinatorService } from './orchestrator/coordinator.js';
import { Engine } from './orchestrator/engine.js';
import { PolicyEngine } from './security/policy-engine.js';
import { ConversationService } from './messaging/conversation-service.js';
import { MemoryService } from './memory/memory-service.js';
import { ResearchService, type SearchProvider } from './research/research-service.js';
import { Worker } from './queue/worker.js';

export interface RuntimeOptions {
  adapterOverrides?: Partial<Record<ProviderKind, ProviderAdapter>>;
  searchProviders?: SearchProvider[];
  worker?: { concurrency?: number; leaseSeconds?: number; pollIntervalMs?: number; maintenanceIntervalMs?: number };
}

/** Everything the orchestrator needs, wired once (used by the worker process, API and tests). */
export interface Runtime {
  registry: ProviderRegistry;
  health: HealthMonitor;
  router: Router;
  coordinator: CoordinatorService;
  policy: PolicyEngine;
  conversations: ConversationService;
  memory: MemoryService;
  research: ResearchService;
  engine: Engine;
  worker: Worker;
}

export async function createRuntime(app: App, opts: RuntimeOptions = {}): Promise<Runtime> {
  const registry = new ProviderRegistry(app, opts.adapterOverrides ?? {});
  const health = new HealthMonitor(app, registry);
  const router = new Router(app, health);
  const coordinator = new CoordinatorService(app, health);
  const policy = new PolicyEngine(app);
  const conversations = new ConversationService(app);
  const memory = new MemoryService(app);
  const research = opts.searchProviders ? new ResearchService(app, opts.searchProviders) : ResearchService.fromConfig(app);
  const engine = new Engine(app, { registry, health, router, coordinator, policy, conversations, memory, research });
  const worker = new Worker(app, engine, {
    concurrency: opts.worker?.concurrency ?? app.config.env.AICC_WORKER_CONCURRENCY,
    leaseSeconds: opts.worker?.leaseSeconds ?? app.config.env.AICC_LEASE_SECONDS,
    pollIntervalMs: opts.worker?.pollIntervalMs ?? app.config.env.AICC_POLL_INTERVAL_MS,
    ...(opts.worker?.maintenanceIntervalMs ? { maintenanceIntervalMs: opts.worker.maintenanceIntervalMs } : {}),
  });
  return { registry, health, router, coordinator, policy, conversations, memory, research, engine, worker };
}
