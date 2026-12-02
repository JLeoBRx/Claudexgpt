import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClaudeStreamAccumulator } from '../../src/providers/claude-code/stream.js';
import { ClaudeCodeAdapter, type QueryFn } from '../../src/providers/claude-code/adapter.js';
import { loadConfig } from '../../src/config/env.js';
import { createLogger } from '../../src/lib/logger.js';
import { Redactor } from '../../src/lib/redact.js';
import { AGENT_OUTPUT_JSON_SCHEMA } from '../../src/domain/agent-output.js';
import type { AgentRunRequest, NormalizedEvent } from '../../src/providers/types.js';
import { AGENT_SEEDS } from '../../src/domain/defaults.js';
import { claudeUsageLimitStream, loadJsonl } from '../helpers/fixtures.js';

type HookFn = (input: unknown, id: string, opts: unknown) => Promise<unknown>;
type HooksOption = Record<string, Array<{ hooks: HookFn[] }>>;

function run(messages: unknown[], costSource: 'provider_reported' | 'subscription_included' = 'provider_reported') {
  const events: NormalizedEvent[] = [];
  const acc = new ClaudeStreamAccumulator((e) => events.push(e));
  for (const m of messages) acc.handle(m);
  return { result: acc.finish({ costSource, now: new Date('2026-12-02T12:00:00Z') }), events };
}

describe('Claude stream (formato real capturado em 2026-12-02)', () => {
  it('parses the real success stream: session, text, rate-limit info, cost', () => {
    const { result, events } = run(loadJsonl('claude-stream-success.real.jsonl'));
    expect(result.ok).toBe(true);
    expect(result.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.rawText).toContain('Hi!');
    expect(result.outputValid).toBe(false); // free text, not the structured protocol
    expect(result.output?.result).toContain('Hi!');
    expect(result.usage.costUsd).toBeCloseTo(0.0244837, 6);
    expect(result.usage.costSource).toBe('provider_reported');
    expect(result.rateLimit).toMatchObject({ status: 'allowed', limitType: 'five_hour', source: 'claude_rate_limit_event' });
    expect(result.rateLimit?.resetsAt).toBe(new Date(1796237400 * 1000).toISOString());
    expect(events.map((e) => e.type)).toEqual(['session', 'text', 'rate_limit']);
  });

  it('classifies an exhausted subscription window as usage_limit with the exact reset time', () => {
    const resetsAt = Math.floor(new Date('2026-12-02T15:45:00Z').getTime() / 1000);
    const { result, events } = run(claudeUsageLimitStream(resetsAt), 'subscription_included');
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ category: 'usage_limit', retryable: false, fallback: true, providerState: 'usage_limited', source: 'structured' });
    expect(result.error?.resetsAt?.toISOString()).toBe('2026-12-02T15:45:00.000Z');
    expect(events.find((e) => e.type === 'todo')).toMatchObject({ items: [{ text: 'Criar esquema', status: 'completed' }, { text: 'Implementar API', status: 'in_progress' }, { text: 'Escrever testes', status: 'pending' }] });
  });

  it('does not confuse authentication with rate limits', () => {
    const { result } = run([
      { type: 'system', subtype: 'init', session_id: 's1' },
      { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] } },
      { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', session_id: 's1', usage: {} },
    ]);
    expect(result.error).toMatchObject({ category: 'auth', retryable: false, needsHuman: true });
  });

  it('uses api_error_status when no structured error is present (529 → overloaded)', () => {
    const { result } = run([{ type: 'result', subtype: 'success', is_error: true, api_error_status: 529, result: 'API Error: 529 overloaded', usage: {} }]);
    expect(result.error).toMatchObject({ category: 'overloaded', retryable: true });
  });

  it('treats the server throttle notice as a short rate limit, not a usage window', () => {
    const { result } = run([{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['API Error: Server is temporarily limiting requests (not your usage limit)'], usage: {} }]);
    expect(result.error?.category).toBe('rate_limit');
  });

  it('max turns is progress (in_progress), not a provider failure', () => {
    const { result } = run([
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'TodoWrite', input: { todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'pending' }] } }] } },
      { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 40, usage: {} },
    ]);
    expect(result.ok).toBe(true);
    expect(result.output).toMatchObject({ status: 'in_progress', completed_steps: ['A'], remaining_steps: ['B'] });
  });

  it('budget exhaustion is our limit (no fallback)', () => {
    const { result } = run([{ type: 'result', subtype: 'error_max_budget_usd', is_error: true, usage: {}, total_cost_usd: 5.01 }]);
    expect(result.error).toMatchObject({ category: 'budget_exceeded', fallback: false, needsHuman: true });
  });

  it('parses structured_output (protocol) when present', () => {
    const structured = { status: 'needs_input', summary: 's', result: '', completed_steps: [], remaining_steps: [], files_changed: [], messages: [{ to: 'chatgpt', kind: 'request_analysis', content: 'Pesquise bibliotecas', expects_reply: true }], delegations: [], findings: [], decisions: [], issues: [], next_steps: [], review: null };
    const { result } = run([{ type: 'result', subtype: 'success', is_error: false, result: 'ok', structured_output: structured, usage: { input_tokens: 10, output_tokens: 5 } }]);
    expect(result.outputValid).toBe(true);
    expect(result.output?.messages[0]).toMatchObject({ to: 'chatgpt', kind: 'request_analysis', expects_reply: true });
  });
});

describe('ClaudeCodeAdapter wiring (query injetada — sem chamada de rede)', () => {
  const agent = { ...AGENT_SEEDS[0]!, enabled: true, typePriorities: {}, createdAt: new Date(), updatedAt: new Date() };
  const provider = { id: 'claude_code', kind: 'claude_code' as const, displayName: 'x', enabled: true, isSimulated: false, config: {}, credentialRef: 'ANTHROPIC_API_KEY', healthState: 'unknown' as const, healthReason: null, availableAt: null, consecutiveFailures: 0, lastSuccessAt: null, lastErrorAt: null, lastErrorCategory: null, authStatus: 'unknown', authDetail: null, lastHealthCheckAt: null, limits: {}, createdAt: new Date(), updatedAt: new Date() };

  function makeAdapter(env: Record<string, string>, queryFn?: QueryFn) {
    const config = loadConfig({ DATABASE_URL: 'postgres://u:dbsecretpw@localhost/x', AICC_DATA_DIR: '/tmp/aicc-claude-test', ...env });
    const redactor = new Redactor(config.secretValues);
    return new ClaudeCodeAdapter({ config, logger: createLogger({ level: 'silent', redactor }), redactor, ...(queryFn ? { queryFn } : {}) });
  }

  function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
    return {
      taskId: 't', attemptId: 'a', agent, provider, model: null, systemPrompt: 'sys', prompt: 'faça X', workspaceDir: '/tmp/aicc-claude-test/ws',
      outputSchema: AGENT_OUTPUT_JSON_SCHEMA, mode: 'workspace_write', limits: { maxTurns: 5, maxCostUsd: 2, timeoutMs: 10_000 }, resumeSessionId: null,
      tools: [{ name: 'search_memory', description: 'd', schema: z.object({ query: z.string() }), handler: async () => 'ok' }],
      policy: { evaluateToolCall: async (tool, input) => (tool === 'Bash' && String(input['command']).includes('sudo') ? { decision: 'deny', reason: 'privilege escalation' } : { decision: 'allow', reason: 'ok' }) },
      signal: new AbortController().signal, onEvent: () => {}, ...overrides,
    };
  }

  it('refuses to run without a credential in api_key mode (no process spawned)', async () => {
    let called = false;
    const adapter = makeAdapter({}, (() => { called = true; throw new Error('should not run'); }) as unknown as QueryFn);
    const r = await adapter.run(request());
    expect(called).toBe(false);
    expect(r.error?.category).toBe('auth');
  });

  it('passes safe options, isolated env and enforces policy through the PreToolUse hook', async () => {
    let captured: Record<string, unknown> = {};
    const hookDecisions: unknown[] = [];
    const fakeQuery = (({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
      captured = options;
      return (async function* () {
        for await (const _m of prompt) break; // consume the streamed user message
        const hooks = options['hooks'] as HooksOption;
        const hook = hooks['PreToolUse']![0]!.hooks[0]!;
        hookDecisions.push(await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'sudo rm -rf /' } }, 'x', { signal: new AbortController().signal }));
        hookDecisions.push(await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } }, 'y', { signal: new AbortController().signal }));
        yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'm' };
        yield { type: 'result', subtype: 'success', is_error: false, result: '{}', structured_output: { status: 'completed', summary: 'feito', result: 'r', completed_steps: [], remaining_steps: [], files_changed: [], messages: [], delegations: [], findings: [], decisions: [], issues: [], next_steps: [], review: null }, session_id: 'sess-1', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } };
      })();
    }) as unknown as QueryFn;
    const adapter = makeAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test-key-123456789' }, fakeQuery);
    const r = await adapter.run(request());
    expect(r.ok).toBe(true);
    expect(r.output?.summary).toBe('feito');
    expect(captured['settingSources']).toEqual([]);
    expect(captured['permissionMode']).toBe('default');
    expect(captured['cwd']).toBe('/tmp/aicc-claude-test/ws');
    expect(captured['disallowedTools']).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch']));
    expect(captured['outputFormat']).toMatchObject({ type: 'json_schema' });
    expect(Object.keys(captured['mcpServers'] as object)).toEqual(['aicc']);
    const env = captured['env'] as Record<string, string>;
    expect(env['ANTHROPIC_API_KEY']).toBe('sk-ant-test-key-123456789');
    expect(env['DATABASE_URL']).toBeUndefined();
    expect(env['HOME']).toContain('agent-home/claude');
    expect(hookDecisions[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(hookDecisions[1]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
  });

  it('never forwards credentials in claude_login mode (login belongs to the official binary)', async () => {
    let env: Record<string, string> = {};
    const fakeQuery = (({ options }: { options: Record<string, unknown> }) => {
      env = options['env'] as Record<string, string>;
      return (async function* () {
        yield { type: 'result', subtype: 'success', is_error: false, result: 'x', usage: {} };
      })();
    }) as unknown as QueryFn;
    const adapter = makeAdapter({ CLAUDE_AUTH_MODE: 'claude_login', ANTHROPIC_API_KEY: 'sk-ant-should-not-leak-123' }, fakeQuery);
    await adapter.run(request());
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(Object.values(env).join(' ')).not.toContain('sk-ant');
  });

  it('reports cancellation when the task is aborted', async () => {
    const controller = new AbortController();
    const fakeQuery = (({ options }: { options: { abortController: AbortController } }) =>
      (async function* () {
        await new Promise<void>((resolve) => options.abortController.signal.addEventListener('abort', () => resolve()));
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      })()) as unknown as QueryFn;
    const adapter = makeAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test-key-123456789' }, fakeQuery);
    setTimeout(() => controller.abort(), 50);
    const r = await adapter.run(request({ signal: controller.signal }));
    expect(r.error?.category).toBe('cancelled');
  });
});
