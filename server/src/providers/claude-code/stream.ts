import { parseAgentOutput } from '../../domain/agent-output.js';
import type { TodoItem } from '../../repositories/index.js';
import { classifyHttp, classifyText, makeError } from '../errors.js';
import type { AgentRunResult, ClassifiedError, CostSourceKind, NormalizedEvent, RateLimitInfo } from '../types.js';
import { EMPTY_USAGE } from '../types.js';
import type { ErrorCategory } from '../../domain/types.js';

/**
 * Pure accumulator over Claude Agent SDK / `claude -p --output-format stream-json` messages.
 * Kept free of I/O so it can be tested with real captured message streams.
 */

type Json = Record<string, unknown>;

const ASSISTANT_ERROR_MAP: Record<string, ErrorCategory> = {
  authentication_failed: 'auth',
  oauth_org_not_allowed: 'auth',
  account_on_hold: 'auth',
  verification_required: 'auth',
  cloud_credential_error: 'auth',
  billing_error: 'quota_exhausted',
  rate_limit: 'rate_limit',
  overloaded: 'overloaded',
  server_error: 'server_error',
  invalid_request: 'invalid_request',
  model_not_found: 'invalid_request',
  max_output_tokens: 'unknown',
  unknown: 'unknown',
};

export class ClaudeStreamAccumulator {
  sessionId: string | null = null;
  model: string | null = null;
  readonly texts: string[] = [];
  lastRateLimit: RateLimitInfo | null = null;
  rejectedRateLimit: RateLimitInfo | null = null;
  assistantError: string | null = null;
  result: Json | null = null;
  todo: TodoItem[] = [];
  permissionDenials = 0;
  private toolNames = new Map<string, string>();

  constructor(private readonly emit: (e: NormalizedEvent) => void) {}

  handle(raw: unknown): void {
    const msg = raw as Json;
    const type = msg['type'];
    if (type === 'system') {
      const subtype = msg['subtype'];
      if (subtype === 'init') {
        this.sessionId = str(msg['session_id']) ?? this.sessionId;
        this.model = str(msg['model']) ?? this.model;
        if (this.sessionId) this.emit({ type: 'session', sessionId: this.sessionId, model: this.model });
      } else if (subtype === 'api_retry') {
        this.emit({
          type: 'retry',
          attempt: num(msg['attempt']) ?? 0,
          maxRetries: num(msg['max_retries']),
          delayMs: num(msg['retry_delay_ms']),
          errorStatus: num(msg['error_status']),
          error: str(msg['error']) ?? undefined,
        });
      } else if (subtype === 'permission_denied') {
        this.permissionDenials += 1;
        this.emit({ type: 'policy_denied', tool: str(msg['tool_name']) ?? 'unknown', reason: str(msg['reason']) ?? str(msg['message']) ?? 'denied' });
      }
      return;
    }
    if (type === 'assistant') {
      const err = str(msg['error']);
      if (err) this.assistantError = err;
      const content = ((msg['message'] as Json | undefined)?.['content'] ?? []) as Json[];
      for (const block of Array.isArray(content) ? content : []) {
        if (block['type'] === 'text' && typeof block['text'] === 'string') {
          this.texts.push(block['text']);
          this.emit({ type: 'text', text: block['text'] });
        } else if (block['type'] === 'thinking' && typeof block['thinking'] === 'string') {
          this.emit({ type: 'thinking', text: block['thinking'].slice(0, 2000) });
        } else if (block['type'] === 'tool_use') {
          const id = str(block['id']) ?? '';
          const name = str(block['name']) ?? 'unknown';
          this.toolNames.set(id, name);
          this.emit({ type: 'tool_use', tool: name, input: block['input'], id });
          if (name === 'TodoWrite') this.captureTodo(block['input']);
          if (name === 'Bash') {
            const cmd = str((block['input'] as Json | undefined)?.['command']);
            if (cmd) this.emit({ type: 'command', command: cmd, status: 'started' });
          }
        }
      }
      return;
    }
    if (type === 'user') {
      const content = ((msg['message'] as Json | undefined)?.['content'] ?? []) as Json[];
      for (const block of Array.isArray(content) ? content : []) {
        if (block['type'] !== 'tool_result') continue;
        const id = str(block['tool_use_id']) ?? '';
        const text = toolResultText(block['content']);
        const tool = this.toolNames.get(id);
        this.emit({ type: 'tool_result', id, ok: block['is_error'] !== true, summary: text.slice(0, 1500), ...(tool ? { tool } : {}) });
        if (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit') {
          // file changes are confirmed by workspace manifest diffs; this is the live hint
        }
      }
      return;
    }
    if (type === 'rate_limit_event') {
      const info = toRateLimitInfo((msg['rate_limit_info'] ?? {}) as Json);
      this.lastRateLimit = info;
      if (info.status === 'rejected') this.rejectedRateLimit = info;
      this.emit({ type: 'rate_limit', info });
      return;
    }
    if (type === 'result') {
      this.result = msg;
      this.sessionId = str(msg['session_id']) ?? this.sessionId;
    }
  }

  private captureTodo(input: unknown): void {
    const todos = (input as Json | undefined)?.['todos'];
    if (!Array.isArray(todos)) return;
    this.todo = todos
      .map((t) => t as Json)
      .filter((t) => typeof t['content'] === 'string')
      .map((t) => ({
        text: t['content'] as string,
        status: t['status'] === 'completed' ? 'completed' : t['status'] === 'in_progress' ? 'in_progress' : 'pending',
      }));
    this.emit({ type: 'todo', items: this.todo });
  }

  /** Builds the run result. `stderrTail` and `aborted` come from the process wrapper. */
  finish(opts: { costSource: CostSourceKind; stderrTail?: string; abortReason?: 'timeout' | 'cancelled' | null; now?: Date }): AgentRunResult {
    const r = this.result;
    const usageRaw = (r?.['usage'] ?? {}) as Json;
    const usage = {
      inputTokens: (num(usageRaw['input_tokens']) ?? 0) + (num(usageRaw['cache_creation_input_tokens']) ?? 0),
      outputTokens: num(usageRaw['output_tokens']) ?? 0,
      cachedInputTokens: num(usageRaw['cache_read_input_tokens']) ?? 0,
      costUsd: num(r?.['total_cost_usd']) ?? 0,
      costSource: r ? opts.costSource : 'unknown',
    } satisfies AgentRunResult['usage'];
    const rawText = str(r?.['result']) ?? this.texts.join('\n');
    const base = {
      rawText,
      sessionId: this.sessionId,
      usage: r ? usage : { ...EMPTY_USAGE },
      rateLimit: this.lastRateLimit,
      numTurns: num(r?.['num_turns']),
      verifiedSources: [],
      isSimulated: false,
    };

    if (opts.abortReason) {
      const category = opts.abortReason === 'timeout' ? 'timeout' : 'cancelled';
      return { ...base, ok: false, output: null, outputValid: false, error: makeError(category, `run ${opts.abortReason}`, 'internal') };
    }
    if (!r) {
      const err = this.classifyFailure(opts.stderrTail ?? '', null, opts.now) ?? makeError('unknown', `Claude Code exited without a result. ${opts.stderrTail ?? ''}`.trim(), 'internal');
      return { ...base, ok: false, output: null, outputValid: false, error: err };
    }
    const subtype = str(r['subtype']);
    const isError = r['is_error'] === true;
    if (subtype === 'success' && !isError) {
      const { output, valid } = parseAgentOutput(r['structured_output'], rawText);
      return { ...base, ok: true, output, outputValid: valid, error: null };
    }
    if (subtype === 'error_max_turns') {
      // Not a provider failure: the agent needs another iteration to finish.
      const { output } = parseAgentOutput(null, this.texts.join('\n'));
      return {
        ...base,
        ok: true,
        outputValid: false,
        error: null,
        output: {
          ...output,
          status: 'in_progress',
          summary: `Limite de turnos atingido. ${output.summary}`.slice(0, 800),
          completed_steps: this.todo.filter((t) => t.status === 'completed').map((t) => t.text),
          remaining_steps: this.todo.filter((t) => t.status !== 'completed').map((t) => t.text),
        },
      };
    }
    if (subtype === 'error_max_budget_usd') {
      return { ...base, ok: false, output: null, outputValid: false, error: makeError('budget_exceeded', 'max budget (USD) reached for this run', 'structured') };
    }
    if (subtype === 'error_max_structured_output_retries') {
      const { output } = parseAgentOutput(null, this.texts.join('\n'));
      return { ...base, ok: true, output, outputValid: false, error: null };
    }
    const errorsText = Array.isArray(r['errors']) ? (r['errors'] as unknown[]).map(String).join('\n') : '';
    const text = [rawText, errorsText, opts.stderrTail ?? ''].filter(Boolean).join('\n');
    const err = this.classifyFailure(text, num(r['api_error_status']), opts.now) ?? makeError('unknown', text || 'Claude Code reported an error', 'internal');
    return { ...base, ok: false, output: null, outputValid: false, error: err };
  }

  /** Structured evidence first (rate_limit_event, assistant.error, HTTP status), then text. */
  classifyFailure(text: string, apiStatus: number | null, now?: Date): ClassifiedError | null {
    if (this.rejectedRateLimit) {
      const resetsAt = this.rejectedRateLimit.resetsAt ? new Date(this.rejectedRateLimit.resetsAt) : null;
      return makeError('usage_limit', `Claude usage limit reached (${this.rejectedRateLimit.limitType ?? 'unknown window'})`, 'structured', {
        resetsAt,
        retryAfterMs: resetsAt ? Math.max(0, resetsAt.getTime() - (now ?? new Date()).getTime()) : null,
      });
    }
    if (this.assistantError) {
      const category = ASSISTANT_ERROR_MAP[this.assistantError] ?? 'unknown';
      const fromText = classifyText(text, now);
      // A text hint can refine "rate_limit" into a usage window with a reset time.
      if (category === 'rate_limit' && fromText?.category === 'usage_limit') return { ...fromText, source: 'structured' };
      return makeError(category, `${this.assistantError}: ${text}`.slice(0, 2000), 'structured', {
        ...(fromText?.resetsAt ? { resetsAt: fromText.resetsAt } : {}),
        ...(fromText?.retryAfterMs ? { retryAfterMs: fromText.retryAfterMs } : {}),
      });
    }
    if (apiStatus) return classifyHttp({ status: apiStatus, message: text.slice(0, 2000) });
    return classifyText(text, now);
  }
}

export function toRateLimitInfo(info: Json): RateLimitInfo {
  const status = info['status'] === 'rejected' ? 'rejected' : info['status'] === 'allowed_warning' ? 'allowed_warning' : 'allowed';
  const resets = num(info['resetsAt']);
  return {
    status,
    limitType: str(info['rateLimitType']),
    resetsAt: resets ? new Date(resets * 1000).toISOString() : null,
    utilization: num(info['utilization']),
    windows: (info['unifiedWindows'] as Record<string, unknown> | undefined) ?? undefined,
    source: 'claude_rate_limit_event',
  };
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && (c as Json)['type'] === 'text' ? String((c as Json)['text'] ?? '') : ''))
      .join('\n');
  }
  return '';
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
