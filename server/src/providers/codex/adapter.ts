import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { Codex, type ThreadEvent, type ThreadOptions } from '@openai/codex-sdk';
import type { AppConfig } from '../../config/env.js';
import type { Logger } from '../../lib/logger.js';
import type { Redactor } from '../../lib/redact.js';
import type { Provider, TodoItem } from '../../repositories/index.js';
import { parseAgentOutput } from '../../domain/agent-output.js';
import { agentHome, buildChildEnv } from '../child-env.js';
import { classifySystemError, classifyText, makeError } from '../errors.js';
import type { AgentRunRequest, AgentRunResult, ClassifiedError, CostSourceKind, HealthCheckResult, NormalizedEvent, ProviderAdapter, ProviderCapabilities } from '../types.js';
import { EMPTY_USAGE } from '../types.js';
import { runCapture } from '../claude-code/adapter.js';

type Json = Record<string, unknown>;

/** Categories that will not recover through the CLI's own reconnect loop → abort early. */
const FATAL_EARLY: ReadonlySet<string> = new Set(['auth', 'usage_limit', 'quota_exhausted']);

/** Pure accumulator over Codex `exec --json` / SDK ThreadEvents (testable with captured JSONL). */
export class CodexStreamAccumulator {
  sessionId: string | null = null;
  texts: string[] = [];
  todo: TodoItem[] = [];
  usage = { input: 0, cached: 0, output: 0 };
  turnCompleted = false;
  failure: string | null = null;
  errors: string[] = [];
  fatal: ClassifiedError | null = null;

  constructor(private readonly emit: (e: NormalizedEvent) => void) {}

  handle(ev: ThreadEvent | Json): void {
    const e = ev as Json;
    switch (e['type']) {
      case 'thread.started':
        this.sessionId = String(e['thread_id']);
        this.emit({ type: 'session', sessionId: this.sessionId });
        break;
      case 'turn.completed': {
        const u = (e['usage'] ?? {}) as Json;
        this.usage.input += n(u['input_tokens']);
        this.usage.cached += n(u['cached_input_tokens']);
        this.usage.output += n(u['output_tokens']);
        this.turnCompleted = true;
        break;
      }
      case 'turn.failed':
        this.failure = String(((e['error'] ?? {}) as Json)['message'] ?? 'turn failed');
        this.emit({ type: 'error', message: this.failure });
        break;
      case 'error': {
        const message = String(e['message'] ?? '');
        this.errors.push(message);
        this.emit({ type: 'error', message });
        const c = classifyText(message);
        if (c && FATAL_EARLY.has(c.category) && !this.fatal) this.fatal = c;
        break;
      }
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        this.handleItem(String(e['type']), (e['item'] ?? {}) as Json);
        break;
      default:
        break;
    }
  }

  private handleItem(phase: string, item: Json): void {
    const completed = phase === 'item.completed';
    switch (item['type']) {
      case 'agent_message':
        if (completed) {
          const text = String(item['text'] ?? '');
          this.texts.push(text);
          this.emit({ type: 'text', text });
        }
        break;
      case 'reasoning':
        if (completed) this.emit({ type: 'thinking', text: String(item['text'] ?? '').slice(0, 2000) });
        break;
      case 'command_execution':
        if (phase === 'item.started') this.emit({ type: 'command', command: String(item['command'] ?? ''), status: 'started' });
        if (completed) {
          this.emit({
            type: 'command',
            command: String(item['command'] ?? ''),
            status: item['status'] === 'failed' ? 'failed' : 'completed',
            exitCode: typeof item['exit_code'] === 'number' ? item['exit_code'] : null,
            output: String(item['aggregated_output'] ?? '').slice(-2000),
          });
        }
        break;
      case 'file_change':
        if (completed) {
          const changes = ((item['changes'] ?? []) as Json[]).map((c) => ({
            path: String(c['path'] ?? ''),
            kind: (c['kind'] === 'add' || c['kind'] === 'delete' ? c['kind'] : 'update') as 'add' | 'update' | 'delete',
          }));
          this.emit({ type: 'file_change', changes });
        }
        break;
      case 'mcp_tool_call':
        if (completed) this.emit({ type: 'tool_result', tool: `${item['server']}/${item['tool']}`, ok: item['status'] !== 'failed', summary: JSON.stringify(item['error'] ?? item['result'] ?? {}).slice(0, 1500) });
        break;
      case 'web_search':
        if (completed) this.emit({ type: 'web_search', query: String(item['query'] ?? '') });
        break;
      case 'todo_list':
        this.todo = ((item['items'] ?? []) as Json[]).map((t) => ({ text: String(t['text'] ?? ''), status: t['completed'] ? 'completed' : 'pending' }));
        this.emit({ type: 'todo', items: this.todo });
        break;
      case 'error':
        // Non-fatal notices (e.g. transport fallback) arrive as error items.
        if (completed) this.emit({ type: 'error', message: String(item['message'] ?? '') });
        break;
      default:
        break;
    }
  }

  finish(opts: { costSource: CostSourceKind; abortReason?: 'timeout' | 'cancelled' | 'fatal' | null; thrown?: unknown; now?: Date }): AgentRunResult {
    const usage = {
      inputTokens: this.usage.input,
      outputTokens: this.usage.output,
      cachedInputTokens: this.usage.cached,
      costUsd: 0,
      costSource: this.turnCompleted ? opts.costSource : ('unknown' as CostSourceKind),
    };
    const rawText = this.texts.at(-1) ?? '';
    const base = { rawText, sessionId: this.sessionId, usage, rateLimit: null, numTurns: this.turnCompleted ? 1 : null, verifiedSources: [], isSimulated: false };
    if (this.fatal) return { ...base, ok: false, output: null, outputValid: false, error: { ...this.fatal, source: 'text' } };
    if (opts.abortReason === 'timeout') return { ...base, ok: false, output: null, outputValid: false, error: makeError('timeout', 'Codex run timed out', 'internal') };
    if (opts.abortReason === 'cancelled') return { ...base, ok: false, output: null, outputValid: false, error: makeError('cancelled', 'Codex run cancelled', 'internal') };
    if (this.failure || (!this.turnCompleted && opts.thrown)) {
      const text = [this.failure, ...this.errors.slice(-3), opts.thrown ? String((opts.thrown as Error)?.message ?? opts.thrown) : ''].filter(Boolean).join('\n');
      const err = (opts.thrown ? classifySystemError(opts.thrown) : null) ?? classifyText(text, opts.now) ?? makeError('unknown', text || 'Codex turn failed', 'text');
      return { ...base, ok: false, output: null, outputValid: false, error: err };
    }
    let structured: unknown = null;
    try {
      structured = JSON.parse(rawText);
    } catch {
      structured = null;
    }
    const { output, valid } = parseAgentOutput(structured, rawText);
    return { ...base, ok: true, output, outputValid: valid, error: null };
  }
}

/**
 * Codex agent via the official Codex SDK (wraps `codex exec`, ADR-0005): explicit minimal env,
 * dedicated CODEX_HOME, read-only sandbox for reviews, workspace-write without network otherwise.
 */
export class CodexAdapter implements ProviderAdapter {
  readonly kind = 'codex_cli' as const;
  readonly capabilities: ProviderCapabilities = {
    fileSystem: true,
    shell: true,
    webSearch: false,
    structuredOutput: true,
    resumableSessions: true,
    reportsCost: false,
    reportsRateLimits: false,
  };

  constructor(private readonly deps: { config: AppConfig; logger: Logger; redactor: Redactor; codexPathOverride?: string }) {}

  private get authMode(): 'api_key' | 'chatgpt_login' {
    return this.deps.config.env.CODEX_AUTH_MODE;
  }

  childEnv(): Record<string, string> {
    const { config } = this.deps;
    fs.mkdirSync(config.codexHome, { recursive: true });
    return buildChildEnv({ home: agentHome(config.dataDir, 'codex'), extra: { CODEX_HOME: config.codexHome } });
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const env = this.deps.config.env;
    if (this.authMode === 'api_key' && !env.CODEX_API_KEY) {
      return {
        ok: false, output: null, outputValid: false, rawText: '', sessionId: null, usage: { ...EMPTY_USAGE }, rateLimit: null,
        error: makeError('auth', 'CODEX_API_KEY is not configured (CODEX_AUTH_MODE=api_key)', 'internal'), numTurns: null, verifiedSources: [], isSimulated: false,
      };
    }
    const codex = new Codex({
      env: this.childEnv(),
      ...(this.authMode === 'api_key' && env.CODEX_API_KEY ? { apiKey: env.CODEX_API_KEY } : {}),
      ...((this.deps.codexPathOverride ?? env.CODEX_PATH) ? { codexPathOverride: (this.deps.codexPathOverride ?? env.CODEX_PATH) as string } : {}),
      // Commands run by Codex only see core variables (no keys/tokens).
      config: { shell_environment_policy: { inherit: 'core' } },
    });
    const threadOptions: ThreadOptions = {
      ...(req.model ?? env.CODEX_MODEL ? { model: (req.model ?? env.CODEX_MODEL) as string } : {}),
      workingDirectory: req.workspaceDir,
      skipGitRepoCheck: true,
      sandboxMode: req.mode === 'read_only' ? 'read-only' : 'workspace-write',
      networkAccessEnabled: false,
      approvalPolicy: 'never',
      webSearchMode: 'disabled',
    };
    const thread = req.resumeSessionId ? codex.resumeThread(req.resumeSessionId, threadOptions) : codex.startThread(threadOptions);
    const acc = new CodexStreamAccumulator((e) => req.onEvent(e));
    const controller = new AbortController();
    let abortReason: 'timeout' | 'cancelled' | 'fatal' | null = null;
    const onAbort = () => {
      abortReason = abortReason ?? 'cancelled';
      controller.abort();
    };
    req.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      abortReason = 'timeout';
      controller.abort();
    }, req.limits.timeoutMs);
    let thrown: unknown = null;
    try {
      const { events } = await thread.runStreamed(req.prompt, { outputSchema: req.outputSchema, signal: controller.signal });
      for await (const ev of events) {
        acc.handle(ev);
        if (acc.fatal) {
          abortReason = 'fatal';
          controller.abort();
          break;
        }
      }
    } catch (err) {
      thrown = err;
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener('abort', onAbort);
    }
    const result = acc.finish({
      costSource: this.authMode === 'chatgpt_login' ? 'subscription_included' : 'unknown',
      abortReason: abortReason === 'fatal' ? null : abortReason,
      thrown,
    });
    if (result.error) result.error.message = this.deps.redactor.redactString(result.error.message);
    return result;
  }

  /** Free check: `codex login status` (local) or presence of CODEX_API_KEY. */
  async checkHealth(_provider: Provider): Promise<HealthCheckResult> {
    const checkedAt = new Date();
    const bin = this.deps.codexPathOverride ?? this.deps.config.env.CODEX_PATH ?? resolveCodexBinary();
    const binaryAvailable = !!bin && fs.existsSync(bin);
    if (this.authMode === 'api_key') {
      const configured = !!this.deps.config.env.CODEX_API_KEY;
      return { healthy: configured && binaryAvailable, authStatus: configured ? 'configured' : 'missing', detail: configured ? 'CODEX_API_KEY configurada' : 'CODEX_API_KEY ausente', binaryAvailable, checkedAt };
    }
    if (!bin || !binaryAvailable) return { healthy: false, authStatus: 'unknown', detail: 'binário do Codex não encontrado', binaryAvailable: false, checkedAt };
    const out = await runCapture(bin, ['login', 'status'], this.childEnv(), 20_000);
    const text = `${out.stdout}\n${out.stderr}`;
    const loggedIn = /logged in/i.test(text) && !/not logged in/i.test(text);
    return { healthy: loggedIn, authStatus: loggedIn ? 'logged_in' : 'not_logged_in', detail: (text.match(/(Not logged in|Logged in[^\n]*)/i)?.[1] ?? 'status desconhecido').trim(), binaryAvailable, checkedAt };
  }
}

/** Resolves the platform binary shipped by @openai/codex (same lookup the SDK performs). */
export function resolveCodexBinary(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const pkgJson = require.resolve('@openai/codex/package.json');
    const root = path.dirname(pkgJson);
    const triples: Record<string, string> = {
      'linux-x64': 'x86_64-unknown-linux-musl',
      'linux-arm64': 'aarch64-unknown-linux-musl',
      'darwin-x64': 'x86_64-apple-darwin',
      'darwin-arm64': 'aarch64-apple-darwin',
      'win32-x64': 'x86_64-pc-windows-msvc',
      'win32-arm64': 'aarch64-pc-windows-msvc',
    };
    const triple = triples[`${process.platform}-${process.arch}`];
    const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const candidates = [
      path.join(root, '..', `codex-${process.platform}-${process.arch}`, 'vendor', triple ?? '', 'bin', exe),
      path.join(root, '..', `codex-${process.platform}-${process.arch}`, 'vendor', triple ?? '', 'codex', exe),
      path.join(root, 'vendor', triple ?? '', 'bin', exe),
      path.join(root, 'vendor', triple ?? '', 'codex', exe),
    ];
    return candidates.find((c) => fs.existsSync(c)) ?? null;
  } catch {
    return null;
  }
}

function n(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
