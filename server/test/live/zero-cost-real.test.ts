/**
 * REAL provider tests with ZERO cost (no tokens generated): they hit the real APIs/CLIs with
 * missing/invalid credentials and assert the error classification. Enabled with
 * AICC_ZERO_COST_REAL_TESTS=1 (needs network; in sandboxes with a proxy also NODE_USE_ENV_PROXY=1).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OpenAIAdapter } from '../../src/providers/openai/adapter.js';
import { CodexAdapter } from '../../src/providers/codex/adapter.js';
import { loadConfig } from '../../src/config/env.js';
import { createLogger } from '../../src/lib/logger.js';
import { Redactor } from '../../src/lib/redact.js';
import { AGENT_OUTPUT_JSON_SCHEMA } from '../../src/domain/agent-output.js';
import { AGENT_SEEDS } from '../../src/domain/defaults.js';
import type { AgentRunRequest } from '../../src/providers/types.js';

const enabled = process.env.AICC_ZERO_COST_REAL_TESTS === '1';

function baseRequest(agentIndex: number, workspaceDir: string): AgentRunRequest {
  const agent = { ...AGENT_SEEDS[agentIndex]!, enabled: true, typePriorities: {}, createdAt: new Date(), updatedAt: new Date() };
  return {
    taskId: 'live', attemptId: 'live', agent, provider: { id: 'p' } as never, model: null, systemPrompt: 's', prompt: 'say hi', workspaceDir,
    outputSchema: AGENT_OUTPUT_JSON_SCHEMA, mode: 'read_only', limits: { maxTurns: 1, maxCostUsd: null, timeoutMs: 90_000 }, resumeSessionId: null, tools: [],
    policy: { evaluateToolCall: async () => ({ decision: 'allow', reason: 'ok' }) }, signal: new AbortController().signal, onEvent: () => {},
  };
}

describe.runIf(enabled)('REAL (custo zero) — provedores reais com credencial inválida/ausente', () => {
  it('OpenAI API real: chave inválida → categoria auth (HTTP 401 invalid_api_key)', async () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://u:p@localhost/x', OPENAI_API_KEY: 'sk-invalid-aicc-zero-cost-test-0000' });
    const redactor = new Redactor(config.secretValues);
    const adapter = new OpenAIAdapter({ config, logger: createLogger({ level: 'silent', redactor }), redactor });
    const r = await adapter.run(baseRequest(1, os.tmpdir()));
    expect(r.ok).toBe(false);
    expect(r.error).toMatchObject({ category: 'auth', httpStatus: 401, code: 'invalid_api_key', retryable: false });
    expect(JSON.stringify(r)).not.toContain('sk-invalid-aicc');
    const health = await adapter.checkHealth({} as never);
    expect(health.authStatus).toBe('invalid');
  }, 60_000);

  it('Codex CLI real (binário oficial): sem login → categoria auth com aborto antecipado', async () => {
    const data = fs.mkdtempSync(path.join(os.homedir(), '.aicc-live-'));
    const ws = path.join(data, 'ws');
    fs.mkdirSync(ws);
    try {
      const config = loadConfig({ DATABASE_URL: 'postgres://u:p@localhost/x', AICC_DATA_DIR: data, CODEX_AUTH_MODE: 'chatgpt_login' });
      const redactor = new Redactor(config.secretValues);
      const adapter = new CodexAdapter({ config, logger: createLogger({ level: 'silent', redactor }), redactor });
      const health = await adapter.checkHealth({} as never);
      expect(health).toMatchObject({ authStatus: 'not_logged_in', binaryAvailable: true });
      const started = Date.now();
      const r = await adapter.run(baseRequest(2, ws));
      expect(r.ok).toBe(false);
      expect(r.error?.category).toBe('auth');
      expect(Date.now() - started).toBeLessThan(15_000); // early abort instead of ~20 s of retries
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  }, 90_000);
});
