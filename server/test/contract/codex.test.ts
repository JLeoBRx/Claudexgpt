import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CodexAdapter, CodexStreamAccumulator } from '../../src/providers/codex/adapter.js';
import { loadConfig } from '../../src/config/env.js';
import { createLogger } from '../../src/lib/logger.js';
import { Redactor } from '../../src/lib/redact.js';
import { AGENT_OUTPUT_JSON_SCHEMA } from '../../src/domain/agent-output.js';
import { AGENT_SEEDS } from '../../src/domain/defaults.js';
import type { AgentRunRequest, NormalizedEvent } from '../../src/providers/types.js';
import { loadJsonl } from '../helpers/fixtures.js';

function acc(events: unknown[]) {
  const out: NormalizedEvent[] = [];
  const a = new CodexStreamAccumulator((e) => out.push(e));
  for (const e of events) {
    a.handle(e as Record<string, unknown>);
    if (a.fatal) break;
  }
  return { result: a.finish({ costSource: 'unknown' }), out, a };
}

const FINAL = { status: 'completed', summary: 'Revisão concluída', result: '## Revisão\n2 problemas', completed_steps: ['ler código'], remaining_steps: [], files_changed: [], messages: [], delegations: [], findings: [], decisions: [], issues: [{ title: 'SQL sem índice', description: 'x', severity: 'medium' }], next_steps: [], review: { verdict: 'changes_requested', comments: 'Adicionar índice' } };

describe('Codex JSONL (formato real capturado em 2026-12-02)', () => {
  it('classifies the real 401 stream as auth on the FIRST error event (early abort)', () => {
    const { result, a } = acc(loadJsonl('codex-noauth-401.real.jsonl'));
    expect(result.error).toMatchObject({ category: 'auth', retryable: false, needsHuman: true });
    expect(a.errors).toHaveLength(1); // did not wait for the CLI's ~10 reconnect attempts
    expect(result.sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('parses a successful turn (documented event shapes) with the structured final message', () => {
    const { result, out } = acc([
      { type: 'thread.started', thread_id: '0199a213-81c0-7800-8aa1-bbab2a035a53' },
      { type: 'turn.started' },
      { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', aggregated_output: 'src\n', exit_code: 0, status: 'completed' } },
      { type: 'item.completed', item: { id: 'item_2', type: 'todo_list', items: [{ text: 'ler código', completed: true }, { text: 'reportar', completed: false }] } },
      { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: JSON.stringify(FINAL) } },
      { type: 'turn.completed', usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122, reasoning_output_tokens: 0 } },
    ]);
    expect(result.ok).toBe(true);
    expect(result.outputValid).toBe(true);
    expect(result.output?.review).toEqual({ verdict: 'changes_requested', comments: 'Adicionar índice' });
    expect(result.usage).toMatchObject({ inputTokens: 24763, cachedInputTokens: 24448, outputTokens: 122 });
    expect(out.filter((e) => e.type === 'command')).toHaveLength(2);
    expect(out.find((e) => e.type === 'todo')).toMatchObject({ items: [{ text: 'ler código', status: 'completed' }, { text: 'reportar', status: 'pending' }] });
  });

  it('classifies plan usage limits with a retry hint', () => {
    const { result } = acc([
      { type: 'thread.started', thread_id: 't' },
      { type: 'error', message: "You've hit your usage limit. Upgrade to Pro or try again in 2h 10m." },
    ]);
    expect(result.error?.category).toBe('usage_limit');
    expect(result.error?.retryAfterMs).toBe(130 * 60_000);
  });

  it('a failed turn with a network message is a network error, not auth', () => {
    const { result } = acc([{ type: 'thread.started', thread_id: 't' }, { type: 'turn.failed', error: { message: 'stream disconnected before completion: connection reset' } }]);
    expect(result.error?.category).toBe('network');
  });
});

describe('CodexAdapter + Codex SDK real com binário falso (sem rede)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aicc-codex-'));
  const ws = path.join(base, 'ws');
  fs.mkdirSync(ws);
  const dump = path.join(base, 'invocation.json');
  const fake = path.join(base, 'fake-codex.mjs');
  fs.writeFileSync(
    fake,
    `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, input }));
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  out({ type: 'thread.started', thread_id: '11111111-2222-3333-4444-555555555555' });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: ${JSON.stringify(JSON.stringify(FINAL))} } });
  out({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } });
});
`,
  );
  fs.chmodSync(fake, 0o755);
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  it('runs through the official SDK with read-only sandbox, minimal env and output schema', async () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://u:dbsecretpw@localhost/x', AICC_DATA_DIR: path.join(base, 'data'), CODEX_API_KEY: 'sk-codex-test-0123456789', OPENAI_API_KEY: 'sk-openai-must-not-leak-01234' });
    const redactor = new Redactor(config.secretValues);
    const adapter = new CodexAdapter({ config, logger: createLogger({ level: 'silent', redactor }), redactor, codexPathOverride: fake });
    const agent = { ...AGENT_SEEDS[2]!, enabled: true, typePriorities: {}, createdAt: new Date(), updatedAt: new Date() };
    const req: AgentRunRequest = {
      taskId: 't', attemptId: 'a', agent, provider: { id: 'codex_cli', kind: 'codex_cli' } as never, model: null, systemPrompt: 's', prompt: 'Revise o código', workspaceDir: ws,
      outputSchema: AGENT_OUTPUT_JSON_SCHEMA, mode: 'read_only', limits: { maxTurns: 5, maxCostUsd: null, timeoutMs: 20_000 }, resumeSessionId: null, tools: [],
      policy: { evaluateToolCall: async () => ({ decision: 'allow', reason: 'ok' }) }, signal: new AbortController().signal, onEvent: () => {},
    };
    const r = await adapter.run(req);
    expect(r.ok).toBe(true);
    expect(r.output?.review?.verdict).toBe('changes_requested');
    const inv = JSON.parse(fs.readFileSync(dump, 'utf8')) as { argv: string[]; env: Record<string, string>; input: string };
    expect(inv.argv.slice(0, 2)).toEqual(['exec', '--experimental-json']);
    expect(inv.argv.join(' ')).toContain('--sandbox read-only');
    expect(inv.argv.join(' ')).toContain(`--cd ${ws}`);
    expect(inv.argv).toContain('--skip-git-repo-check');
    expect(inv.argv).toContain('--output-schema');
    expect(inv.argv.join(' ')).toContain('approval_policy="never"');
    expect(inv.input).toContain('Revise o código');
    expect(inv.env['CODEX_API_KEY']).toBe('sk-codex-test-0123456789');
    expect(inv.env['CODEX_HOME']).toBe(path.join(base, 'data', 'codex-home'));
    expect(inv.env['OPENAI_API_KEY']).toBeUndefined();
    expect(inv.env['DATABASE_URL']).toBeUndefined();
    expect(inv.env['HOME']).toContain(path.join('agent-home', 'codex'));
  });
});
