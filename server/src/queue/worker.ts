import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { App } from '../app.js';
import type { Task } from '../repositories/index.js';
import { errorMessage, sleep } from '../lib/util.js';

export const WORKER_HEARTBEAT_FILE = path.join(os.tmpdir(), 'aicc-worker.heartbeat');

export interface ExecutionContext {
  workerId: string;
  signal: AbortSignal;
  /** Renews the lease; returns false if the lease was lost (task cancelled or taken over). */
  heartbeat(): Promise<boolean>;
}

export interface AbortReason {
  kind: 'shutdown' | 'cancelled' | 'transfer' | 'lease_lost' | 'timeout';
  detail?: string;
  toAgentId?: string;
}

export interface TaskExecutor {
  /** Executes one claimed task. Must leave the task in a non-'running' state (or re-queued) when it returns. */
  execute(task: Task, ctx: ExecutionContext): Promise<void>;
  /** Periodic housekeeping: lease recovery, dependency promotion, wake-ups, provider recovery. */
  maintenance(): Promise<void>;
  /** Called once at startup before claiming (crash recovery). */
  recoverOnStartup(workerId: string): Promise<void>;
}

/**
 * Persistent-queue consumer. N slots claim tasks with FOR UPDATE SKIP LOCKED, keep a heartbeat on
 * the lease and abort executions on cancel/transfer/shutdown requests.
 */
export class Worker {
  private running = false;
  private slots: Promise<void>[] = [];
  private maintenanceLoop: Promise<void> | null = null;
  private readonly controllers = new Map<string, AbortController>();
  private wake: (() => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private stopController = new AbortController();

  constructor(
    private readonly app: App,
    private readonly executor: TaskExecutor,
    private readonly opts: { concurrency: number; leaseSeconds: number; pollIntervalMs: number; maintenanceIntervalMs?: number } = {
      concurrency: app.config.env.AICC_WORKER_CONCURRENCY,
      leaseSeconds: app.config.env.AICC_LEASE_SECONDS,
      pollIntervalMs: app.config.env.AICC_POLL_INTERVAL_MS,
    },
  ) {}

  get workerId(): string {
    return this.app.config.workerId;
  }

  get activeTaskIds(): string[] {
    return [...this.controllers.keys()];
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopController = new AbortController();
    this.unsubscribe = this.app.bus.subscribe((e) => {
      if (e.type === 'task.queued') this.wake?.();
      const taskId = typeof e.payload['taskId'] === 'string' ? e.payload['taskId'] : null;
      if (!taskId) return;
      if (e.type === 'task.cancel_requested') this.abortTask(taskId, { kind: 'cancelled', detail: String(e.payload['reason'] ?? '') });
      if (e.type === 'task.transfer_requested') this.abortTask(taskId, { kind: 'transfer', toAgentId: String(e.payload['toAgentId'] ?? '') });
    });
    await this.executor.recoverOnStartup(this.workerId);
    for (let i = 0; i < this.opts.concurrency; i++) this.slots.push(this.slotLoop(i));
    this.maintenanceLoop = this.runMaintenance();
    this.app.logger.info({ workerId: this.workerId, concurrency: this.opts.concurrency }, 'worker started');
  }

  /** Graceful shutdown: stop claiming, abort running tasks (they checkpoint + re-queue), wait. */
  async stop(timeoutMs = 30_000): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.stopController.abort();
    this.wake?.();
    for (const id of [...this.controllers.keys()]) this.abortTask(id, { kind: 'shutdown' });
    const all = Promise.allSettled([...this.slots, this.maintenanceLoop ?? Promise.resolve()]);
    await Promise.race([all, sleep(timeoutMs)]);
    this.unsubscribe?.();
    this.slots = [];
    this.app.logger.info({ workerId: this.workerId }, 'worker stopped');
  }

  abortTask(taskId: string, reason: AbortReason): boolean {
    const c = this.controllers.get(taskId);
    if (!c) return false;
    c.abort(reason);
    return true;
  }

  private async slotLoop(slot: number): Promise<void> {
    while (this.running) {
      let task: Task | null = null;
      try {
        task = await this.app.repos.tasks.claimNext(this.workerId, this.opts.leaseSeconds);
      } catch (err) {
        this.app.logger.error({ err, slot }, 'claim failed');
      }
      if (!task) {
        await this.idle();
        continue;
      }
      await this.run(task);
    }
  }

  private async run(task: Task): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    const heartbeat = async (): Promise<boolean> => {
      const ok = await this.app.repos.tasks.heartbeat(task.id, this.workerId, this.opts.leaseSeconds).catch(() => false);
      if (!ok && !controller.signal.aborted) controller.abort({ kind: 'lease_lost' } satisfies AbortReason);
      return ok;
    };
    const hbTimer = setInterval(() => void heartbeat(), Math.max(1000, (this.opts.leaseSeconds * 1000) / 3));
    this.app.bus.publish('task.started', { taskId: task.id, workerId: this.workerId });
    try {
      await this.executor.execute(task, { workerId: this.workerId, signal: controller.signal, heartbeat });
    } catch (err) {
      // The executor is responsible for state transitions; this is a last-resort guard.
      this.app.logger.error({ err, taskId: task.id }, 'executor crashed');
      await this.app.repos.tasks
        .transition(task.id, ['running'], 'interrupted', { errorCategory: 'unknown', errorMessage: this.app.redactor.redactString(errorMessage(err)), leaseOwner: null, leaseExpiresAt: null })
        .catch(() => null);
    } finally {
      clearInterval(hbTimer);
      this.controllers.delete(task.id);
    }
  }

  private async idle(): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, this.opts.pollIntervalMs);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wake = done;
    });
    this.wake = null;
  }

  private async runMaintenance(): Promise<void> {
    const interval = this.opts.maintenanceIntervalMs ?? 5_000;
    while (this.running) {
      try {
        await this.executor.maintenance();
        // Liveness signal for container health checks (the worker serves no HTTP).
        await fs.writeFile(WORKER_HEARTBEAT_FILE, String(Date.now())).catch(() => {});
      } catch (err) {
        this.app.logger.error({ err }, 'maintenance failed');
      }
      await sleep(interval, this.stopController.signal).catch(() => {});
    }
  }
}
