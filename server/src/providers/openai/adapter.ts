import OpenAI from 'openai';
import { z } from 'zod';
import type { AppConfig } from '../../config/env.js';
import type { Logger } from '../../lib/logger.js';
import type { Redactor } from '../../lib/redact.js';
import type { Provider, ResearchSource } from '../../repositories/index.js';
import { parseAgentOutput } from '../../domain/agent-output.js';
import { classifyHttp, classifySystemError, makeError, parseHeaderDuration } from '../errors.js';
import type { AgentRunRequest, AgentRunResult, AgentTool, HealthCheckResult, NormalizedEvent, ProviderAdapter, ProviderCapabilities, RateLimitInfo } from '../types.js';
import { EMPTY_USAGE } from '../types.js';

type Json = Record<string, unknown>;

/**
 * ChatGPT agent via the OpenAI Responses API (ADR-0004). The API key is billed separately from
 * any ChatGPT subscription. SDK retries are disabled: retry/fallback is the orchestrator's job.
 */
export class OpenAIAdapter implements ProviderAdapter {
  readonly kind = 'openai_api' as const;
  readonly capabilities: ProviderCapabilities = {
    fileSystem: false,
    shell: false,
    webSearch: true,
    structuredOutput: true,
    resumableSessions: true,
    reportsCost: false,
    reportsRateLimits: true,
  };

  constructor(private readonly deps: { config: AppConfig; logger: Logger; redactor: Redactor; fetch?: typeof fetch }) {}

  private client(timeoutMs: number): OpenAI {
    const env = this.deps.config.env;
    return new OpenAI({
      apiKey: env.OPENAI_API_KEY ?? 'missing',
      ...(env.OPENAI_BASE_URL ? { baseURL: env.OPENAI_BASE_URL } : {}),
      ...(env.OPENAI_ORG_ID ? { organization: env.OPENAI_ORG_ID } : {}),
      ...(env.OPENAI_PROJECT_ID ? { project: env.OPENAI_PROJECT_ID } : {}),
      maxRetries: 0,
      timeout: timeoutMs,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
    });
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const env = this.deps.config.env;
    if (!env.OPENAI_API_KEY) return failure(makeError('auth', 'OPENAI_API_KEY is not configured', 'internal'));
    const client = this.client(req.limits.timeoutMs);
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(req.limits.timeoutMs)]);
    const model = req.model ?? env.OPENAI_MODEL;
    const functionTools = req.tools.map(toFunctionTool);
    const builtinTools: Json[] = req.agent.permissions.webSearch && req.agent.permissions.network ? [{ type: 'web_search' }] : [];
    const verifiedSources = new Map<string, ResearchSource>();
    const usage = { ...EMPTY_USAGE, costSource: 'unknown' as const };
    let rateLimit: RateLimitInfo | null = null;
    let previousResponseId: string | null = req.resumeSessionId;
    let input: unknown = [{ role: 'user', content: req.prompt }];
    let lastText = '';
    const maxRounds = Math.min(env.OPENAI_MAX_TOOL_ROUNDS, req.limits.maxTurns);
    const emit = (e: NormalizedEvent) => req.onEvent(e);

    try {
      for (let round = 0; round < maxRounds; round++) {
        const body: Json = {
          model,
          instructions: req.systemPrompt,
          input,
          tools: [...builtinTools, ...functionTools],
          text: { format: { type: 'json_schema', name: 'agent_turn_output', schema: req.outputSchema, strict: true } },
          store: true,
          ...(builtinTools.length ? { include: ['web_search_call.action.sources'] } : {}),
          ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
        };
        const { data, response } = await client.responses
          .create(body as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming, { signal })
          .withResponse();
        const res = data as unknown as Json;
        previousResponseId = String(res['id']);
        if (round === 0 && !req.resumeSessionId) emit({ type: 'session', sessionId: previousResponseId, model: String(res['model'] ?? model) });
        rateLimit = rateLimitFromHeaders(response.headers) ?? rateLimit;
        if (rateLimit) emit({ type: 'rate_limit', info: rateLimit });
        const u = (res['usage'] ?? {}) as Json;
        usage.inputTokens += num(u['input_tokens']);
        usage.outputTokens += num(u['output_tokens']);
        usage.cachedInputTokens += num((u['input_tokens_details'] as Json | undefined)?.['cached_tokens']);

        const status = String(res['status'] ?? 'completed');
        if (status === 'failed') {
          const e = (res['error'] ?? {}) as Json;
          const err = classifyHttp({ status: 500, code: str(e['code']), message: str(e['message']) ?? 'response failed' });
          return { ...failure(err), sessionId: previousResponseId, usage, rateLimit, verifiedSources: [...verifiedSources.values()] };
        }

        const calls: Array<{ call_id: string; name: string; arguments: string }> = [];
        for (const item of (res['output'] ?? []) as Json[]) {
          const type = item['type'];
          if (type === 'web_search_call') {
            const action = (item['action'] ?? {}) as Json;
            const sources = ((action['sources'] ?? []) as Json[])
              .map((s) => str(s['url']))
              .filter((u): u is string => !!u)
              .map((url) => ({ url, title: '', accessedAt: new Date().toISOString(), domain: safeDomain(url) }));
            for (const s of sources) verifiedSources.set(s.url, s);
            const queries = (action['queries'] as string[] | undefined) ?? (str(action['query']) ? [str(action['query']) as string] : []);
            emit({ type: 'web_search', query: queries.join(' | '), sources });
          } else if (type === 'message') {
            for (const c of (item['content'] ?? []) as Json[]) {
              if (c['type'] !== 'output_text') continue;
              lastText = String(c['text'] ?? '');
              for (const a of (c['annotations'] ?? []) as Json[]) {
                const url = str(a['url']);
                if (a['type'] === 'url_citation' && url) verifiedSources.set(url, { url, title: str(a['title']) ?? '', accessedAt: new Date().toISOString(), domain: safeDomain(url) });
              }
            }
          } else if (type === 'function_call') {
            calls.push({ call_id: String(item['call_id']), name: String(item['name']), arguments: String(item['arguments'] ?? '{}') });
          } else if (type === 'reasoning') {
            const summary = ((item['summary'] ?? []) as Json[]).map((s) => String(s['text'] ?? '')).join('\n');
            if (summary) emit({ type: 'thinking', text: summary.slice(0, 2000) });
          }
        }

        if (calls.length === 0) {
          if (status === 'incomplete') {
            const reason = str(((res['incomplete_details'] ?? {}) as Json)['reason']) ?? 'incomplete';
            if (reason === 'content_filter') return { ...failure(makeError('invalid_request', 'response blocked by content filter', 'structured')), sessionId: previousResponseId, usage, rateLimit };
            const { output } = parseAgentOutput(null, lastText);
            return okResult({ ...output, status: 'in_progress', summary: `Resposta incompleta (${reason}). ${output.summary}`.slice(0, 800) }, false, lastText, previousResponseId, usage, rateLimit, verifiedSources, round + 1);
          }
          if (lastText) emit({ type: 'text', text: lastText });
          const { output, valid } = parseAgentOutput(safeJson(lastText), lastText);
          return okResult(output, valid, lastText, previousResponseId, usage, rateLimit, verifiedSources, round + 1);
        }

        // Execute function tools under the policy gate, then continue the response chain.
        const outputs: Json[] = [];
        for (const call of calls) {
          const args = (safeJson(call.arguments) ?? {}) as Record<string, unknown>;
          emit({ type: 'tool_use', tool: call.name, input: args, id: call.call_id });
          const toolDef = req.tools.find((t) => t.name === call.name);
          let text: string;
          let ok = true;
          if (!toolDef) {
            text = `ferramenta desconhecida: ${call.name}`;
            ok = false;
          } else {
            const decision = await req.policy.evaluateToolCall(call.name, args);
            if (decision.decision !== 'allow') {
              ok = false;
              emit({ type: 'policy_denied', tool: call.name, reason: decision.reason, approvalId: decision.approvalId ?? null });
              text = decision.decision === 'require_approval'
                ? `Ação requer aprovação humana (pedido ${decision.approvalId ?? 'registrado'}): ${decision.reason}. Não tente contornar.`
                : `Negado pela política: ${decision.reason}`;
            } else {
              try {
                text = await toolDef.handler(stripNulls(args));
              } catch (err) {
                ok = false;
                text = `erro: ${this.deps.redactor.redactString(String((err as Error)?.message ?? err))}`;
              }
            }
          }
          emit({ type: 'tool_result', tool: call.name, id: call.call_id, ok, summary: text.slice(0, 1500) });
          outputs.push({ type: 'function_call_output', call_id: call.call_id, output: text.slice(0, 60_000) });
        }
        input = outputs;
      }
      // Tool-round budget exhausted: partial progress, continue in a later iteration.
      const { output } = parseAgentOutput(null, lastText);
      return okResult({ ...output, status: 'in_progress', summary: `Limite de rodadas de ferramentas atingido. ${output.summary}`.slice(0, 800) }, false, lastText, previousResponseId, usage, rateLimit, verifiedSources, maxRounds);
    } catch (err) {
      const error = this.classify(err, req.signal);
      error.message = this.deps.redactor.redactString(error.message);
      if (error.httpStatus === 429) {
        const headers = (err as { headers?: Headers }).headers;
        rateLimit = (headers && rateLimitFromHeaders(headers)) ?? rateLimit;
      }
      return { ...failure(error), sessionId: previousResponseId, usage, rateLimit, verifiedSources: [...verifiedSources.values()] };
    }
  }

  classify(err: unknown, outerSignal: AbortSignal): ReturnType<typeof makeError> {
    if (err instanceof OpenAI.APIUserAbortError || (err as Error)?.name === 'AbortError' || (err as Error)?.name === 'TimeoutError') {
      return outerSignal.aborted ? makeError('cancelled', 'run cancelled', 'internal') : makeError('timeout', 'OpenAI request timed out', 'internal');
    }
    if (err instanceof OpenAI.APIConnectionTimeoutError) return makeError('timeout', String(err.message), 'system');
    if (err instanceof OpenAI.APIError && typeof err.status === 'number') {
      const headers = err.headers as Headers | undefined;
      const retryAfter = parseHeaderDuration(headers?.get?.('retry-after') ?? null);
      return classifyHttp({ status: err.status, code: err.code ?? null, type: err.type ?? null, message: String(err.message), retryAfterMs: retryAfter });
    }
    return classifySystemError(err) ?? makeError('unknown', String((err as Error)?.message ?? err), 'internal');
  }

  /** Free check: GET /v1/models validates the key without generating tokens. */
  async checkHealth(_provider: Provider): Promise<HealthCheckResult> {
    const checkedAt = new Date();
    if (!this.deps.config.env.OPENAI_API_KEY) return { healthy: false, authStatus: 'missing', detail: 'OPENAI_API_KEY ausente (a assinatura ChatGPT não fornece créditos de API)', checkedAt };
    try {
      await this.client(15_000).models.list();
      return { healthy: true, authStatus: 'configured', detail: 'chave válida (GET /v1/models)', checkedAt };
    } catch (err) {
      const c = this.classify(err, new AbortController().signal);
      return { healthy: false, authStatus: c.category === 'auth' ? 'invalid' : 'unknown', detail: `${c.category}: ${this.deps.redactor.redactString(c.message).slice(0, 200)}`, checkedAt };
    }
  }
}

export function rateLimitFromHeaders(h: Headers | undefined): RateLimitInfo | null {
  if (!h || typeof h.get !== 'function') return null;
  const limReq = numOrNull(h.get('x-ratelimit-limit-requests'));
  const limTok = numOrNull(h.get('x-ratelimit-limit-tokens'));
  const remReq = numOrNull(h.get('x-ratelimit-remaining-requests'));
  const remTok = numOrNull(h.get('x-ratelimit-remaining-tokens'));
  if (limReq === null && limTok === null && remReq === null && remTok === null) return null;
  const resetReqMs = parseHeaderDuration(h.get('x-ratelimit-reset-requests'));
  const resetTokMs = parseHeaderDuration(h.get('x-ratelimit-reset-tokens'));
  const utilReq = limReq && remReq !== null ? 1 - remReq / limReq : 0;
  const utilTok = limTok && remTok !== null ? 1 - remTok / limTok : 0;
  const utilization = Math.max(utilReq, utilTok);
  const exhausted = remReq === 0 || remTok === 0;
  const resetMs = Math.max(resetReqMs ?? 0, resetTokMs ?? 0);
  return {
    status: exhausted ? 'rejected' : utilization >= 0.9 ? 'allowed_warning' : 'allowed',
    limitType: exhausted ? (remReq === 0 ? 'requests' : 'tokens') : null,
    resetsAt: resetMs > 0 ? new Date(Date.now() + resetMs).toISOString() : null,
    utilization: Math.round(utilization * 1000) / 1000,
    remaining: {
      ...(remReq !== null ? { requests: remReq } : {}),
      ...(remTok !== null ? { tokens: remTok } : {}),
      ...(limReq !== null ? { limitRequests: limReq } : {}),
      ...(limTok !== null ? { limitTokens: limTok } : {}),
    },
    source: 'openai_headers',
  };
}

/** Converts a zod tool schema to an OpenAI strict function tool. */
export function toFunctionTool(t: AgentTool): Json {
  const schema = z.toJSONSchema(t.schema) as Json;
  return { type: 'function', name: t.name, description: t.description, parameters: strictify(schema), strict: true };
}

/** Strict mode: every property required, optional ones made nullable, no additional properties. */
export function strictify(schema: Json): Json {
  const out: Json = { ...schema };
  delete out['$schema'];
  if (out['type'] === 'object' && out['properties']) {
    const props = out['properties'] as Record<string, Json>;
    const required = new Set((out['required'] as string[] | undefined) ?? []);
    const next: Record<string, Json> = {};
    for (const [k, v] of Object.entries(props)) {
      const strict = strictify(v);
      next[k] = required.has(k) ? strict : { anyOf: [strict, { type: 'null' }] };
    }
    out['properties'] = next;
    out['required'] = Object.keys(next);
    out['additionalProperties'] = false;
  }
  if (out['type'] === 'array' && out['items']) out['items'] = strictify(out['items'] as Json);
  return out;
}

function okResult(
  output: AgentRunResult['output'],
  valid: boolean,
  rawText: string,
  sessionId: string | null,
  usage: AgentRunResult['usage'],
  rateLimit: RateLimitInfo | null,
  sources: Map<string, ResearchSource>,
  rounds: number,
): AgentRunResult {
  return { ok: true, output, outputValid: valid, rawText, sessionId, usage, rateLimit, error: null, numTurns: rounds, verifiedSources: [...sources.values()], isSimulated: false };
}

function failure(error: ReturnType<typeof makeError>): AgentRunResult {
  return { ok: false, output: null, outputValid: false, rawText: '', sessionId: null, usage: { ...EMPTY_USAGE }, rateLimit: null, error, numTurns: null, verifiedSources: [], isSimulated: false };
}

function stripNulls(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null));
}
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
function safeDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
function numOrNull(v: string | null): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
