import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestContext } from '../helpers/app.js';
import { runMigrations } from '../../src/db/migrate.js';
import { Worker, type ExecutionContext, type TaskExecutor } from '../../src/queue/worker.js';
import type { Task } from '../../src/repositories/index.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => ctx.cleanup());

describe('database & migrations', () => {
  it('migrations are idempotent', async () => {
    expect(await runMigrations(ctx.app.pool)).toEqual([]);
  });

  it('seeds providers, agents, settings and the default project', async () => {
    const agents = await ctx.app.repos.agents.list();
    expect(agents.map((a) => a.id).sort()).toEqual(['chatgpt', 'claude', 'codex']);
    const providers = await ctx.app.repos.providers.list();
    expect(providers.map((p) => p.id).sort()).toEqual(['claude_code', 'codex_cli', 'openai_api']);
    expect(providers.every((p) => !JSON.stringify(p).includes('sk-'))).toBe(true);
    expect((await ctx.app.settings()).coordinatorPreference[0]).toBe('claude');
    expect(await ctx.app.repos.projects.bySlug('geral')).not.toBeNull();
  });

  it('audit_log is append-only (UPDATE/DELETE/TRUNCATE rejected)', async () => {
    await ctx.app.repos.audit.log({ actorType: 'system', actorId: 'test', action: 'test.event' });
    await expect(ctx.app.pool.query(`UPDATE audit_log SET action = 'tampered'`)).rejects.toThrow(/append-only/);
    await expect(ctx.app.pool.query(`DELETE FROM audit_log`)).rejects.toThrow(/append-only/);
    await expect(ctx.app.pool.query(`TRUNCATE audit_log`)).rejects.toThrow(/append-only/);
  });
});

describe('persistent queue', () => {
  it('each queued task is claimed exactly once under concurrency (SKIP LOCKED)', async () => {
    const created: string[] = [];
    for (let i = 0; i < 30; i++) {
      const t = await ctx.app.tasks.create({ title: `Tarefa de fila ${i}`, description: 'x', type: 'general' });
      created.push(t.id);
    }
    const claimed: string[] = [];
    await Promise.all(
      Array.from({ length: 6 }, async (_, w) => {
        for (;;) {
          const t = await ctx.app.repos.tasks.claimNext(`w${w}`, 30);
          if (!t) break;
          claimed.push(t.id);
        }
      }),
    );
    expect(claimed.length).toBe(created.length);
    expect(new Set(claimed).size).toBe(created.length);
    const running = await ctx.app.repos.tasks.list({ status: 'running', limit: 500 });
    expect(running.filter((t) => created.includes(t.id)).every((t) => t.attempts === 1 && t.leaseOwner)).toBe(true);
  });

  it('respects priority and available_at (backoff)', async () => {
    await ctx.app.pool.query(`UPDATE tasks SET status = 'completed' WHERE status IN ('queued','running')`);
    const low = await ctx.app.tasks.create({ title: 'baixa prioridade', description: 'x', type: 'general', priority: 10 });
    const high = await ctx.app.tasks.create({ title: 'alta prioridade', description: 'x', type: 'general', priority: 90 });
    const later = await ctx.app.tasks.create({ title: 'adiada', description: 'x', type: 'general', priority: 100 });
    await ctx.app.repos.tasks.update(later.id, { availableAt: new Date(Date.now() + 3600_000) });
    expect((await ctx.app.repos.tasks.claimNext('w', 30))?.id).toBe(high.id);
    expect((await ctx.app.repos.tasks.claimNext('w', 30))?.id).toBe(low.id);
    expect(await ctx.app.repos.tasks.claimNext('w', 30)).toBeNull();
  });

  it('heartbeat renews only the owner lease; expired leases are detectable', async () => {
    const t = await ctx.app.tasks.create({ title: 'lease', description: 'x', type: 'general', priority: 100 });
    const claimed = await ctx.app.repos.tasks.claimNext('owner', 30);
    expect(claimed?.id).toBe(t.id);
    expect(await ctx.app.repos.tasks.heartbeat(t.id, 'owner', 30)).toBe(true);
    expect(await ctx.app.repos.tasks.heartbeat(t.id, 'intruder', 30)).toBe(false);
    await ctx.app.pool.query(`UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [t.id]);
    const expired = await ctx.app.repos.tasks.expiredLeases();
    expect(expired.map((x) => x.id)).toContain(t.id);
  });
});

describe('Worker', () => {
  it('processes tasks through the executor and aborts on cancel', async () => {
    await ctx.app.pool.query(`UPDATE tasks SET status = 'completed' WHERE status IN ('queued','running')`);
    const seen: string[] = [];
    let abortedWith: unknown = null;
    const executor: TaskExecutor = {
      async execute(task: Task, ectx: ExecutionContext) {
        seen.push(task.title);
        if (task.title === 'longa') {
          await new Promise<void>((resolve) => ectx.signal.addEventListener('abort', () => resolve(), { once: true }));
          abortedWith = ectx.signal.reason;
          return;
        }
        await ctx.app.repos.tasks.update(task.id, { status: 'completed', leaseOwner: null, leaseExpiresAt: null });
      },
      async maintenance() {},
      async recoverOnStartup() {},
    };
    const worker = new Worker(ctx.app, executor, { concurrency: 2, leaseSeconds: 30, pollIntervalMs: 50, maintenanceIntervalMs: 1000 });
    await worker.start();
    const a = await ctx.app.tasks.create({ title: 'rapida', description: 'x', type: 'general' });
    const long = await ctx.app.tasks.create({ title: 'longa', description: 'x', type: 'general' });
    await waitFor(async () => (await ctx.app.repos.tasks.get(a.id))?.status === 'completed');
    await waitFor(async () => worker.activeTaskIds.includes(long.id));
    await ctx.app.tasks.cancel(long.id, 'tester', 'teste de cancelamento');
    await waitFor(async () => abortedWith !== null);
    expect(abortedWith).toMatchObject({ kind: 'cancelled' });
    expect((await ctx.app.repos.tasks.get(long.id))?.status).toBe('cancelled');
    await worker.stop();
    expect(seen).toEqual(expect.arrayContaining(['rapida', 'longa']));
  });
});

async function waitFor(cond: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timeout');
}
