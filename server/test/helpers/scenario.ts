import { createTestApp, type TestContext } from './app.js';
import { createRuntime, type Runtime } from '../../src/runtime.js';
import { SimulatedAdapter, type SimulatedHandler } from '../../src/providers/simulated/adapter.js';
import type { AgentTurnOutput } from '../../src/domain/agent-output.js';
import type { Task } from '../../src/repositories/index.js';
import type { App } from '../../src/app.js';

/**
 * SIMULATED scenario environment: real PostgreSQL, real worker/engine/router/policy, agents bound
 * to clearly-labelled simulated providers (one per agent) whose failures use real provider formats.
 */
export interface Scenario {
  ctx: TestContext;
  app: App;
  runtime: Runtime;
  sim: SimulatedAdapter;
  providerOf: Record<'claude' | 'chatgpt' | 'codex', string>;
  setHandler(agent: 'claude' | 'chatgpt' | 'codex', handler: SimulatedHandler): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  cleanup(): Promise<void>;
  waitForTask(id: string, statuses: Task['status'][], timeoutMs?: number): Promise<Task>;
}

export async function createScenario(opts: { env?: Record<string, string>; startWorker?: boolean; reuse?: Parameters<typeof createTestApp>[1] } = {}): Promise<Scenario> {
  const ctx = await createTestApp(opts.env ?? {}, opts.reuse ?? {});
  const app = ctx.app;
  const providerOf = { claude: 'sim_claude', chatgpt: 'sim_chatgpt', codex: 'sim_codex' } as const;
  for (const [agentId, providerId] of Object.entries(providerOf)) {
    await app.repos.providers.upsert({ id: providerId, kind: 'simulated', displayName: `SIMULADO (${agentId})`, enabled: true, isSimulated: true, config: {}, credentialRef: null });
    await app.repos.agents.update(agentId, { providerId });
  }
  const sim = new SimulatedAdapter();
  const runtime = await createRuntime(app, { adapterOverrides: { simulated: sim }, worker: { concurrency: 3, leaseSeconds: 10, pollIntervalMs: 25, maintenanceIntervalMs: 100 } });
  const scenario: Scenario = {
    ctx,
    app,
    runtime,
    sim,
    providerOf,
    setHandler: (agent, handler) => sim.setHandler(providerOf[agent], handler),
    start: () => runtime.worker.start(),
    stop: () => runtime.worker.stop(5_000),
    async cleanup() {
      await runtime.worker.stop(5_000).catch(() => {});
      await ctx.cleanup();
    },
    async waitForTask(id, statuses, timeoutMs = 15_000) {
      const start = Date.now();
      let last: Task | null = null;
      while (Date.now() - start < timeoutMs) {
        last = await app.repos.tasks.get(id);
        if (last && statuses.includes(last.status)) return last;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`task ${id} did not reach ${statuses.join('/')} (last: ${last?.status ?? 'missing'}; error: ${last?.errorCategory ?? ''} ${last?.errorMessage ?? ''})`);
    },
  };
  if (opts.startWorker !== false) await scenario.start();
  return scenario;
}

export function out(partial: Partial<AgentTurnOutput>): Partial<AgentTurnOutput> {
  return { status: 'completed', summary: '', result: '', ...partial };
}

export async function waitUntil(cond: () => Promise<boolean>, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`timeout waiting for ${label}`);
}
