/**
 * LIVE tests against REAL providers (they generate tokens and may cost money / plan usage).
 * Disabled by default. Enable with AICC_LIVE_TESTS=1 plus the credentials of each provider:
 *   - Claude:  ANTHROPIC_API_KEY (CLAUDE_AUTH_MODE=api_key) or CLAUDE_AUTH_MODE=claude_login after
 *              `HOME=<AICC_DATA_DIR>/agent-home/claude claude auth login` done by YOU (official flow)
 *   - OpenAI:  OPENAI_API_KEY (Platform API key — ChatGPT subscriptions do not include API credits)
 *   - Codex:   CODEX_API_KEY, or CODEX_AUTH_MODE=chatgpt_login after `CODEX_HOME=... codex login`
 * Each test runs one tiny task end-to-end through the REAL adapter → orchestrator → PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestContext } from '../helpers/app.js';
import { createRuntime, type Runtime } from '../../src/runtime.js';

const live = process.env.AICC_LIVE_TESTS === '1';
const env = process.env;
const hasClaude = env.CLAUDE_AUTH_MODE === 'claude_login' || !!env.ANTHROPIC_API_KEY;
const hasOpenAI = !!env.OPENAI_API_KEY;
const hasCodex = env.CODEX_AUTH_MODE === 'chatgpt_login' || !!env.CODEX_API_KEY;

let ctx: TestContext;
let runtime: Runtime;

const passthrough = ['ANTHROPIC_API_KEY', 'CLAUDE_AUTH_MODE', 'CLAUDE_MODEL', 'OPENAI_API_KEY', 'OPENAI_MODEL', 'CODEX_API_KEY', 'CODEX_AUTH_MODE', 'CODEX_MODEL', 'CODEX_HOME'];

describe.runIf(live)('LIVE — provedores reais', () => {
  beforeAll(async () => {
    const extra: Record<string, string> = { AICC_ENABLE_SIMULATED_PROVIDER: 'false', AICC_TASK_TIMEOUT_MS: '600000' };
    for (const k of passthrough) if (env[k]) extra[k] = env[k] as string;
    if (env.AICC_LIVE_DATA_DIR) extra['AICC_DATA_DIR'] = env.AICC_LIVE_DATA_DIR;
    ctx = await createTestApp(extra);
    runtime = await createRuntime(ctx.app, { worker: { concurrency: 1, leaseSeconds: 60, pollIntervalMs: 200 } });
    await runtime.health.checkAll();
    await runtime.worker.start();
  }, 120_000);
  afterAll(async () => {
    await runtime?.worker.stop();
    await ctx?.cleanup();
  });

  async function runOn(agentId: 'claude' | 'chatgpt' | 'codex', type: 'analysis' | 'code_review') {
    const task = await ctx.app.tasks.create({
      title: `Teste live ${agentId}`,
      description: 'Responda apenas com o objeto JSON pedido. Em "result" escreva exatamente: AICC-LIVE-OK. Não crie nem altere arquivos.',
      type,
      preferredAgentId: agentId,
      maxCostUsd: 0.5,
    });
    const start = Date.now();
    let t = await ctx.app.repos.tasks.get(task.id);
    while (t && !['completed', 'failed', 'paused', 'interrupted'].includes(t.status) && Date.now() - start < 540_000) {
      await new Promise((r) => setTimeout(r, 1000));
      t = await ctx.app.repos.tasks.get(task.id);
    }
    const attempts = await ctx.app.repos.tasks.attempts(task.id);
    return { task: t!, attempts };
  }

  it.runIf(hasClaude)('Claude (Claude Code via Agent SDK) executa uma tarefa real', async () => {
    const { task, attempts } = await runOn('claude', 'analysis');
    expect(attempts[0]).toMatchObject({ agentId: 'claude', isSimulated: false });
    expect(task.status, `${task.errorCategory}: ${task.errorMessage}`).toBe('completed');
    expect(task.result).toContain('AICC-LIVE-OK');
  }, 600_000);

  it.runIf(hasOpenAI)('ChatGPT (OpenAI Responses API) executa uma tarefa real', async () => {
    const { task, attempts } = await runOn('chatgpt', 'analysis');
    expect(attempts[0]).toMatchObject({ agentId: 'chatgpt', isSimulated: false });
    expect(task.status, `${task.errorCategory}: ${task.errorMessage}`).toBe('completed');
    expect(task.result).toContain('AICC-LIVE-OK');
  }, 600_000);

  it.runIf(hasCodex)('Codex (Codex SDK) executa uma revisão real em modo somente leitura', async () => {
    const { task, attempts } = await runOn('codex', 'code_review');
    expect(attempts[0]).toMatchObject({ agentId: 'codex', isSimulated: false });
    expect(task.status, `${task.errorCategory}: ${task.errorMessage}`).toBe('completed');
  }, 600_000);
});
