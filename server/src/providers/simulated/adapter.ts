import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentTurnOutputSchema, type AgentTurnOutput } from '../../domain/agent-output.js';
import type { Provider, ResearchSource } from '../../repositories/index.js';
import { ClaudeStreamAccumulator } from '../claude-code/stream.js';
import { CodexStreamAccumulator } from '../codex/adapter.js';
import { classifyHttp, makeError } from '../errors.js';
import type { AgentRunRequest, AgentRunResult, HealthCheckResult, NormalizedEvent, ProviderAdapter, ProviderCapabilities, RunUsage } from '../types.js';
import { sleep } from '../../lib/util.js';

/**
 * SIMULATED provider — tests and demos only (ADR-0009). Disabled in production. Failure payloads
 * use the real provider formats and go through the real parsers/classifiers, so orchestration
 * logic is exercised exactly as with real providers.
 */
export interface SimulatedOutcome {
  delayMs?: number;
  events?: NormalizedEvent[];
  /** Files to write in the workspace (relative paths), simulating an agent editing code. */
  writeFiles?: Record<string, string>;
  output?: Partial<AgentTurnOutput>;
  /** Raw Claude Agent SDK / stream-json messages (real format) → ClaudeStreamAccumulator. */
  claudeStream?: unknown[];
  /** Raw Codex ThreadEvents (real format) → CodexStreamAccumulator. */
  codexEvents?: unknown[];
  /** HTTP error in OpenAI format → classifyHttp. */
  httpError?: { status: number; code?: string; type?: string; message: string; retryAfterMs?: number };
  usage?: Partial<RunUsage>;
  sessionId?: string;
  verifiedSources?: ResearchSource[];
  /** Never finishes until aborted (crash / cancellation tests). */
  hang?: boolean;
  /** Invoke a tool (through the policy gate) before finishing — exercises coordination tools. */
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
}

export type SimulatedHandler = (req: AgentRunRequest, ctx: { call: number; providerId: string }) => SimulatedOutcome | Promise<SimulatedOutcome>;

const DEFAULT_HANDLER: SimulatedHandler = (req) => ({
  delayMs: 200,
  events: [{ type: 'text', text: `[SIMULADO] processando "${req.prompt.slice(0, 80)}"` }],
  output: {
    status: 'completed',
    summary: '[SIMULADO] Resposta determinística do provedor simulado (não é um modelo real).',
    result: '[SIMULADO] Este resultado foi produzido pelo provedor simulado, usado apenas para testes e demonstração.',
  },
});

export class SimulatedAdapter implements ProviderAdapter {
  readonly kind = 'simulated' as const;
  readonly capabilities: ProviderCapabilities = {
    fileSystem: true,
    shell: false,
    webSearch: false,
    structuredOutput: true,
    resumableSessions: false,
    reportsCost: false,
    reportsRateLimits: true,
  };
  private handlers = new Map<string, SimulatedHandler>();
  private calls = new Map<string, number>();
  /** Record of every request received (assertions in tests). */
  readonly requests: Array<{ providerId: string; agentId: string; taskId: string; prompt: string; resumeSessionId: string | null; mode: string }> = [];

  setHandler(providerId: string, handler: SimulatedHandler): void {
    this.handlers.set(providerId, handler);
    this.calls.set(providerId, 0);
  }

  callCount(providerId: string): number {
    return this.calls.get(providerId) ?? 0;
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const providerId = req.provider.id;
    const call = (this.calls.get(providerId) ?? 0) + 1;
    this.calls.set(providerId, call);
    this.requests.push({ providerId, agentId: req.agent.id, taskId: req.taskId, prompt: req.prompt, resumeSessionId: req.resumeSessionId, mode: req.mode });
    const outcome = await (this.handlers.get(providerId) ?? DEFAULT_HANDLER)(req, { call, providerId });
    const sessionId = outcome.sessionId ?? `sim-${providerId}-${req.taskId.slice(0, 8)}-${call}`;
    req.onEvent({ type: 'session', sessionId, model: 'simulated' });

    if (outcome.delayMs) {
      try {
        await sleep(outcome.delayMs, req.signal);
      } catch {
        return this.failure(makeError('cancelled', 'simulated run aborted', 'internal'), sessionId);
      }
    }
    for (const e of outcome.events ?? []) req.onEvent(e);
    for (const [rel, content] of Object.entries(outcome.writeFiles ?? {})) {
      const abs = path.resolve(req.workspaceDir, rel);
      if (!abs.startsWith(path.resolve(req.workspaceDir))) throw new Error('simulated write outside workspace');
      const decision = await req.policy.evaluateToolCall('Write', { file_path: abs, content });
      if (decision.decision !== 'allow') {
        req.onEvent({ type: 'policy_denied', tool: 'Write', reason: decision.reason, approvalId: decision.approvalId ?? null });
        continue;
      }
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
      req.onEvent({ type: 'file_change', changes: [{ path: rel, kind: 'update' }] });
    }
    for (const tc of outcome.toolCalls ?? []) {
      const tool = req.tools.find((t) => t.name === tc.name);
      req.onEvent({ type: 'tool_use', tool: tc.name, input: tc.args });
      const decision = await req.policy.evaluateToolCall(tc.name, tc.args);
      if (decision.decision !== 'allow') {
        req.onEvent({ type: 'policy_denied', tool: tc.name, reason: decision.reason, approvalId: decision.approvalId ?? null });
        continue;
      }
      const text = tool ? await tool.handler(tc.args) : `unknown tool ${tc.name}`;
      req.onEvent({ type: 'tool_result', tool: tc.name, ok: !!tool, summary: text.slice(0, 1500) });
    }

    if (outcome.hang) {
      await new Promise<void>((resolve) => req.signal.addEventListener('abort', () => resolve(), { once: true }));
      return this.failure(makeError('cancelled', 'simulated run aborted', 'internal'), sessionId);
    }

    if (outcome.claudeStream) {
      const acc = new ClaudeStreamAccumulator((e) => req.onEvent(e));
      for (const m of outcome.claudeStream) acc.handle(m);
      return { ...acc.finish({ costSource: 'simulated' }), isSimulated: true, sessionId: acc.sessionId ?? sessionId };
    }
    if (outcome.codexEvents) {
      const acc = new CodexStreamAccumulator((e) => req.onEvent(e));
      for (const ev of outcome.codexEvents) {
        acc.handle(ev as Record<string, unknown>);
        if (acc.fatal) break;
      }
      return { ...acc.finish({ costSource: 'simulated' }), isSimulated: true, sessionId: acc.sessionId ?? sessionId };
    }
    if (outcome.httpError) {
      const h = outcome.httpError;
      return this.failure(classifyHttp({ status: h.status, code: h.code ?? null, type: h.type ?? null, message: h.message, retryAfterMs: h.retryAfterMs ?? null }), sessionId);
    }
    const output = AgentTurnOutputSchema.parse({ status: 'completed', summary: '', result: '', ...(outcome.output ?? {}) });
    return {
      ok: true,
      output,
      outputValid: true,
      rawText: output.result,
      sessionId,
      usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, costUsd: 0, costSource: 'simulated', ...(outcome.usage ?? {}) },
      rateLimit: null,
      error: null,
      numTurns: 1,
      verifiedSources: outcome.verifiedSources ?? [],
      isSimulated: true,
    };
  }

  private failure(error: ReturnType<typeof makeError>, sessionId: string): AgentRunResult {
    return { ok: false, output: null, outputValid: false, rawText: '', sessionId, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, costSource: 'simulated' }, rateLimit: null, error, numTurns: null, verifiedSources: [], isSimulated: true };
  }

  async checkHealth(_provider: Provider): Promise<HealthCheckResult> {
    return { healthy: true, authStatus: 'not_required', detail: 'provedor SIMULADO (somente testes/demonstração)', checkedAt: new Date() };
  }
}
