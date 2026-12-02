import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OpenAIAdapter, strictify, toFunctionTool } from '../../src/providers/openai/adapter.js';
import { loadConfig } from '../../src/config/env.js';
import { createLogger } from '../../src/lib/logger.js';
import { Redactor } from '../../src/lib/redact.js';
import { AGENT_OUTPUT_JSON_SCHEMA } from '../../src/domain/agent-output.js';
import { AGENT_SEEDS } from '../../src/domain/defaults.js';
import type { AgentRunRequest, NormalizedEvent, PolicyDecision } from '../../src/providers/types.js';

const FINAL = { status: 'completed', summary: 'Pesquisa concluída', result: 'BullMQ x pg-boss', completed_steps: [], remaining_steps: [], files_changed: [], messages: [{ to: 'claude', kind: 'answer', content: 'Recomendo pg-boss', expects_reply: false }], delegations: [], findings: [{ question: 'melhor fila?', answer: 'pg-boss', summary: 's', sources: [{ url: 'https://github.com/timgit/pg-boss', title: 'pg-boss' }], confidence: 0.8 }], decisions: [], issues: [], next_steps: [], review: null };
const RL_HEADERS = { 'x-ratelimit-limit-requests': '60', 'x-ratelimit-remaining-requests': '59', 'x-ratelimit-limit-tokens': '150000', 'x-ratelimit-remaining-tokens': '149984', 'x-ratelimit-reset-requests': '1s', 'x-ratelimit-reset-tokens': '6m0s', 'content-type': 'application/json' };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function setup(responses: Array<(body: Record<string, unknown>) => Response>, policy?: (tool: string) => PolicyDecision) {
  const bodies: Record<string, unknown>[] = [];
  let i = 0;
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    const r = responses[i++];
    if (!r) throw new Error('unexpected request');
    return r(body);
  }) as unknown as typeof fetch;
  const config = loadConfig({ DATABASE_URL: 'postgres://u:p@localhost/x', OPENAI_API_KEY: 'sk-test-openai-0123456789abcdef' });
  const redactor = new Redactor(config.secretValues);
  const adapter = new OpenAIAdapter({ config, logger: createLogger({ level: 'silent', redactor }), redactor, fetch: fakeFetch });
  const events: NormalizedEvent[] = [];
  const handled: string[] = [];
  const agent = { ...AGENT_SEEDS[1]!, enabled: true, typePriorities: {}, createdAt: new Date(), updatedAt: new Date() };
  const req: AgentRunRequest = {
    taskId: 't', attemptId: 'a', agent, provider: { id: 'openai_api', kind: 'openai_api' } as never, model: null, systemPrompt: 'sys', prompt: 'Pesquise filas para Node', workspaceDir: '/tmp',
    outputSchema: AGENT_OUTPUT_JSON_SCHEMA, mode: 'read_only', limits: { maxTurns: 10, maxCostUsd: null, timeoutMs: 10_000 }, resumeSessionId: null,
    tools: [{ name: 'search_memory', description: 'Busca na memória', schema: z.object({ query: z.string(), kinds: z.array(z.string()).optional() }), handler: async (args) => { handled.push(String(args['query'])); return '[]'; } }],
    policy: { evaluateToolCall: async (tool) => policy?.(tool) ?? { decision: 'allow', reason: 'ok' } },
    signal: new AbortController().signal, onEvent: (e) => events.push(e),
  };
  return { adapter, req, bodies, events, handled };
}

describe('OpenAIAdapter (Responses API, fetch injetado com formatos documentados)', () => {
  it('runs the tool loop, chains previous_response_id and keeps verified web sources', async () => {
    const { adapter, req, bodies, events, handled } = setup([
      () => json(200, { id: 'resp_1', model: 'gpt-6.2-sol', status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'search_memory', arguments: '{"query":"fila","kinds":null}' }], usage: { input_tokens: 100, output_tokens: 20 } }, RL_HEADERS),
      () => json(200, {
        id: 'resp_2', model: 'gpt-6.2-sol', status: 'completed',
        output: [
          { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', queries: ['node job queue postgres'], sources: [{ type: 'url', url: 'https://github.com/timgit/pg-boss' }] } },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(FINAL), annotations: [{ type: 'url_citation', url: 'https://docs.bullmq.io/', title: 'BullMQ', start_index: 0, end_index: 5 }] }] },
        ],
        usage: { input_tokens: 300, output_tokens: 150, input_tokens_details: { cached_tokens: 64 } },
      }, RL_HEADERS),
    ]);
    const r = await adapter.run(req);
    expect(r.ok).toBe(true);
    expect(r.outputValid).toBe(true);
    expect(r.output?.messages[0]?.to).toBe('claude');
    expect(handled).toEqual(['fila']); // null optional arg stripped, handler executed
    expect(bodies[0]?.['tools']).toEqual(expect.arrayContaining([{ type: 'web_search' }]));
    expect((bodies[0]?.['text'] as { format: { strict: boolean } }).format.strict).toBe(true);
    expect(bodies[1]?.['previous_response_id']).toBe('resp_1');
    expect(bodies[1]?.['input']).toEqual([{ type: 'function_call_output', call_id: 'call_1', output: '[]' }]);
    expect(r.sessionId).toBe('resp_2');
    expect(r.usage).toMatchObject({ inputTokens: 400, outputTokens: 170, cachedInputTokens: 64 });
    expect(r.verifiedSources.map((s) => s.url).sort()).toEqual(['https://docs.bullmq.io/', 'https://github.com/timgit/pg-boss']);
    expect(r.rateLimit).toMatchObject({ status: 'allowed', source: 'openai_headers', remaining: { requests: 59, tokens: 149984 } });
    expect(events.some((e) => e.type === 'web_search')).toBe(true);
  });

  it('routes tool calls through the policy gate (denied calls never reach the handler)', async () => {
    const { adapter, req, bodies, events, handled } = setup(
      [
        () => json(200, { id: 'r1', status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: 'search_memory', arguments: '{"query":"x","kinds":null}' }], usage: {} }),
        () => json(200, { id: 'r2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(FINAL), annotations: [] }] }], usage: {} }),
      ],
      () => ({ decision: 'deny', reason: 'sem permissão' }),
    );
    await adapter.run(req);
    expect(handled).toEqual([]);
    expect(String((bodies[1]?.['input'] as Array<{ output: string }>)[0]?.output)).toContain('Negado');
    expect(events.some((e) => e.type === 'policy_denied')).toBe(true);
  });

  const cases: Array<[string, Response, string, boolean]> = [
    ['429 rate limit (Retry-After)', json(429, { error: { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' } }, { 'retry-after': '7', 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-limit-requests': '60' }), 'rate_limit', true],
    ['429 insufficient_quota', json(429, { error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } }), 'quota_exhausted', false],
    ['401 invalid_api_key', json(401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } }), 'auth', false],
    ['503 overloaded', json(503, { error: { message: 'Model temporarily overloaded', type: 'service_unavailable_error', code: 'server_is_overloaded' } }), 'overloaded', true],
    ['400 context length', json(400, { error: { message: 'maximum context length exceeded', type: 'invalid_request_error', code: 'context_length_exceeded' } }), 'invalid_request', false],
  ];
  for (const [name, response, category, retryable] of cases) {
    it(`classifies ${name}`, async () => {
      const { adapter, req } = setup([() => response.clone()]);
      const r = await adapter.run(req);
      expect(r.ok).toBe(false);
      expect(r.error?.category).toBe(category);
      expect(r.error?.retryable).toBe(retryable);
      if (category === 'rate_limit') {
        expect(r.error?.retryAfterMs).toBe(7000);
        expect(r.rateLimit?.status).toBe('rejected');
      }
      expect(JSON.stringify(r)).not.toContain('sk-test-openai');
    });
  }

  it('produces strict-mode function schemas', () => {
    const tool = toFunctionTool({ name: 'x', description: 'd', schema: z.object({ a: z.string(), b: z.number().optional() }), handler: async () => '' });
    const params = tool['parameters'] as { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> };
    expect(params.required).toEqual(['a', 'b']);
    expect(params.additionalProperties).toBe(false);
    expect(params.properties['b']).toEqual({ anyOf: [{ type: 'number' }, { type: 'null' }] });
    expect(strictify({ type: 'object', properties: {} })).toMatchObject({ additionalProperties: false, required: [] });
  });
});
