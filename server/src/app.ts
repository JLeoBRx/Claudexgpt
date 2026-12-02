import fs from 'node:fs/promises';
import type { AppConfig } from './config/env.js';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { EventBus } from './events/bus.js';
import { createLogger, type Logger } from './lib/logger.js';
import { Redactor } from './lib/redact.js';
import { systemClock, type Clock } from './lib/util.js';
import { Repositories } from './repositories/index.js';
import { WorkspaceService } from './workspace/workspace-service.js';
import { TaskService } from './orchestrator/task-service.js';
import { AGENT_SEEDS, DEFAULT_SETTINGS, PROVIDER_SEEDS, SETTINGS_KEY, type OrchestrationSettings } from './domain/defaults.js';

export interface AppOptions {
  clock?: Clock;
  logger?: Logger;
  /** Run migrations on startup (default true). */
  migrate?: boolean;
  /** Seed providers/agents/settings (default true). */
  seed?: boolean;
  /** Bridge events across processes with LISTEN/NOTIFY (default true). */
  crossProcessEvents?: boolean;
}

/** Dependency container shared by the API, the worker and tests. */
export class App {
  readonly redactor: Redactor;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly pool: DbPool;
  readonly repos: Repositories;
  readonly bus: EventBus;
  readonly workspace: WorkspaceService;
  readonly tasks: TaskService;

  private constructor(readonly config: AppConfig, opts: AppOptions) {
    this.redactor = new Redactor(config.secretValues);
    this.logger =
      opts.logger ??
      createLogger({ level: config.env.AICC_LOG_LEVEL, pretty: config.env.AICC_LOG_PRETTY, redactor: this.redactor });
    this.clock = opts.clock ?? systemClock;
    this.pool = createPool(config.env.DATABASE_URL, { applicationName: `aicc-${config.workerId}` });
    this.repos = new Repositories(this.pool);
    this.bus = new EventBus(opts.crossProcessEvents === false ? null : this.pool, this.logger);
    this.workspace = new WorkspaceService(config.workspacesDir, this.repos);
    this.tasks = new TaskService(this);
  }

  static async create(config: AppConfig, opts: AppOptions = {}): Promise<App> {
    const app = new App(config, opts);
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.mkdir(config.workspacesDir, { recursive: true });
    if (opts.migrate !== false) {
      const applied = await runMigrations(app.pool);
      if (applied.length) app.logger.info({ applied }, 'migrations applied');
    }
    if (opts.seed !== false) await app.seed();
    return app;
  }

  /** Idempotent: inserts defaults without overwriting user edits. */
  async seed(): Promise<void> {
    for (const p of PROVIDER_SEEDS) {
      await this.repos.providers.upsert({ ...p, enabled: true });
    }
    for (const a of AGENT_SEEDS) {
      await this.repos.agents.upsert({ ...a, enabled: true, typePriorities: {} });
    }
    const current = await this.repos.settings.get<OrchestrationSettings | null>(SETTINGS_KEY, null);
    if (!current) await this.repos.settings.set(SETTINGS_KEY, DEFAULT_SETTINGS, 'system');
    await this.tasks.defaultProject();
  }

  async settings(): Promise<OrchestrationSettings> {
    const stored = await this.repos.settings.get<Partial<OrchestrationSettings>>(SETTINGS_KEY, {});
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      limits: { ...DEFAULT_SETTINGS.limits, ...(stored.limits ?? {}) },
      circuitBreaker: { ...DEFAULT_SETTINGS.circuitBreaker, ...(stored.circuitBreaker ?? {}) },
    };
  }

  async close(): Promise<void> {
    await this.bus.close();
    await this.pool.end();
  }
}
