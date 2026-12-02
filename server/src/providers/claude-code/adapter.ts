import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import {
  createSdkMcpServer,
  query as sdkQuery,
  tool as sdkTool,
  type HookCallback,
  type Options,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { AppConfig } from '../../config/env.js';
import type { Logger } from '../../lib/logger.js';
import type { Redactor } from '../../lib/redact.js';
import type { Provider } from '../../repositories/index.js';
import { agentHome, buildChildEnv } from '../child-env.js';
import { classifySystemError, makeError } from '../errors.js';
import type { AgentRunRequest, AgentRunResult, HealthCheckResult, ProviderAdapter, ProviderCapabilities } from '../types.js';
import { EMPTY_USAGE } from '../types.js';
import { ClaudeStreamAccumulator } from './stream.js';

export type QueryFn = typeof sdkQuery;

/** Built-in Claude Code tools that touch the network. */
const NETWORK_TOOLS = ['WebFetch', 'WebSearch'];

/**
 * Claude agent via the official Claude Agent SDK, which runs the official Claude Code binary
 * (ADR-0003). Policy is enforced on every tool call through an in-process PreToolUse hook.
 */
export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly kind = 'claude_code' as const;
  readonly capabilities: ProviderCapabilities = {
    fileSystem: true,
    shell: true,
    webSearch: true,
    structuredOutput: true,
    resumableSessions: true,
    reportsCost: true,
    reportsRateLimits: true,
  };

  constructor(
    private readonly deps: { config: AppConfig; logger: Logger; redactor: Redactor; queryFn?: QueryFn },
  ) {}

  private get authMode(): 'api_key' | 'claude_login' {
    return this.deps.config.env.CLAUDE_AUTH_MODE;
  }

  /** Environment for the Claude Code process: isolated HOME, and the API key only in api_key mode. */
  childEnv(): Record<string, string> {
    const { config } = this.deps;
    return buildChildEnv({
      home: agentHome(config.dataDir, 'claude'),
      extra: {
        ...(this.authMode === 'api_key' ? { ANTHROPIC_API_KEY: config.env.ANTHROPIC_API_KEY } : {}),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
    });
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const { config, redactor } = this.deps;
    if (this.authMode === 'api_key' && !config.env.ANTHROPIC_API_KEY) {
      return failure(makeError('auth', 'ANTHROPIC_API_KEY is not configured (CLAUDE_AUTH_MODE=api_key)', 'internal'));
    }
    const acc = new ClaudeStreamAccumulator((e) => req.onEvent(e));
    const abortController = new AbortController();
    let abortReason: 'timeout' | 'cancelled' | null = null;
    const onAbort = () => {
      abortReason = abortReason ?? 'cancelled';
      abortController.abort();
    };
    req.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      abortReason = 'timeout';
      abortController.abort();
    }, req.limits.timeoutMs);

    let stderrTail = '';
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));

    // Streaming input keeps stdin open so in-process hooks and MCP tools can answer control requests.
    async function* input(): AsyncGenerator<SDKUserMessage> {
      yield { type: 'user', message: { role: 'user', content: req.prompt }, parent_tool_use_id: null } as SDKUserMessage;
      await done;
    }

    const policyHook: HookCallback = async (hookInput) => {
      if (hookInput.hook_event_name !== 'PreToolUse') return { continue: true };
      const toolInput = (hookInput.tool_input ?? {}) as Record<string, unknown>;
      try {
        const decision = await req.policy.evaluateToolCall(hookInput.tool_name, toolInput);
        if (decision.decision === 'allow') {
          return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: decision.reason } };
        }
        req.onEvent({ type: 'policy_denied', tool: hookInput.tool_name, reason: decision.reason, approvalId: decision.approvalId ?? null });
        const reason =
          decision.decision === 'require_approval'
            ? `Esta ação requer aprovação humana (pedido ${decision.approvalId ?? 'registrado'}): ${decision.reason}. Não tente contornar. Continue com o restante ou conclua com status "blocked" se a ação for indispensável.`
            : `Negado pela política de segurança: ${decision.reason}.`;
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
      } catch (err) {
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Erro na avaliação da política: ${redactor.redactString(String(err))}` } };
      }
    };

    const mcp = req.tools.length
      ? {
          aicc: createSdkMcpServer({
            name: 'aicc',
            version: '1.0.0',
            tools: req.tools.map((t) =>
              sdkTool(t.name, t.description, t.schema.shape, async (args: Record<string, unknown>) => {
                try {
                  return { content: [{ type: 'text' as const, text: await t.handler(args) }] };
                } catch (err) {
                  return { content: [{ type: 'text' as const, text: `erro: ${redactor.redactString(String(err))}` }], isError: true };
                }
              }),
            ),
          }),
        }
      : undefined;

    const network = req.agent.permissions.network || req.agent.permissions.webSearch;
    const options: Options = {
      cwd: req.workspaceDir,
      env: this.childEnv(),
      ...(req.model ? { model: req.model } : config.env.CLAUDE_MODEL ? { model: config.env.CLAUDE_MODEL } : {}),
      maxTurns: req.limits.maxTurns,
      ...(req.limits.maxCostUsd ? { maxBudgetUsd: req.limits.maxCostUsd } : {}),
      // 'default' keeps every non-pre-approved call flowing through our hook/canUseTool; never bypassPermissions.
      permissionMode: 'default',
      settingSources: [],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: req.systemPrompt },
      disallowedTools: [
        ...(network ? [] : NETWORK_TOOLS),
        ...(req.agent.permissions.shell === 'none' ? ['Bash'] : []),
        ...(req.mode === 'read_only' ? ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'] : []),
      ],
      hooks: { PreToolUse: [{ hooks: [policyHook] }] },
      canUseTool: async (toolName, toolInput) => {
        const d = await req.policy.evaluateToolCall(toolName, toolInput);
        return d.decision === 'allow' ? { behavior: 'allow', updatedInput: toolInput } : { behavior: 'deny', message: d.reason };
      },
      ...(mcp ? { mcpServers: mcp } : {}),
      outputFormat: { type: 'json_schema', schema: req.outputSchema },
      ...(req.resumeSessionId ? { resume: req.resumeSessionId } : {}),
      abortController,
      ...(config.env.CLAUDE_CODE_EXECUTABLE ? { pathToClaudeCodeExecutable: config.env.CLAUDE_CODE_EXECUTABLE } : {}),
      stderr: (data: string) => {
        stderrTail = (stderrTail + data).slice(-4000);
      },
    };

    const queryFn = this.deps.queryFn ?? sdkQuery;
    try {
      const stream = queryFn({ prompt: input(), options });
      for await (const msg of stream) {
        acc.handle(msg);
        if ((msg as { type?: string }).type === 'result') {
          resolveDone();
          break;
        }
      }
    } catch (err) {
      if (!abortReason) {
        const classified = classifySystemError(err) ?? acc.classifyFailure(`${String((err as Error)?.message ?? err)}\n${stderrTail}`, null);
        if (!acc.result) {
          resolveDone();
          clearTimeout(timer);
          req.signal.removeEventListener('abort', onAbort);
          return {
            ...failure(classified ?? makeError('unknown', redactor.redactString(String((err as Error)?.message ?? err)), 'internal')),
            sessionId: acc.sessionId,
            rawText: acc.texts.join('\n'),
            rateLimit: acc.lastRateLimit,
          };
        }
      }
    } finally {
      resolveDone();
      clearTimeout(timer);
      req.signal.removeEventListener('abort', onAbort);
    }
    const result = acc.finish({
      costSource: this.authMode === 'claude_login' ? 'subscription_included' : 'provider_reported',
      stderrTail: redactor.redactString(stderrTail),
      abortReason,
    });
    if (result.error) result.error.message = redactor.redactString(result.error.message);
    return result;
  }

  /** No-cost health check: credential presence (api_key) or `claude auth status --json` (login mode). */
  async checkHealth(_provider: Provider): Promise<HealthCheckResult> {
    const checkedAt = new Date();
    const exe = this.deps.config.env.CLAUDE_CODE_EXECUTABLE ?? resolveBundledClaude();
    const binaryAvailable = !!exe && fs.existsSync(exe);
    if (this.authMode === 'api_key') {
      const configured = !!this.deps.config.env.ANTHROPIC_API_KEY;
      return {
        healthy: configured && binaryAvailable,
        authStatus: configured ? 'configured' : 'missing',
        detail: configured ? 'ANTHROPIC_API_KEY configurada (validada na primeira execução)' : 'ANTHROPIC_API_KEY ausente',
        binaryAvailable,
        checkedAt,
      };
    }
    if (!exe || !binaryAvailable) return { healthy: false, authStatus: 'unknown', detail: 'executável do Claude Code não encontrado', binaryAvailable: false, checkedAt };
    const out = await runCapture(exe, ['auth', 'status', '--json'], this.childEnv(), 20_000);
    try {
      const status = JSON.parse(out.stdout) as { loggedIn?: boolean; authMethod?: string };
      return {
        healthy: status.loggedIn === true,
        authStatus: status.loggedIn ? 'logged_in' : 'not_logged_in',
        detail: status.loggedIn ? `login do Claude Code ativo (${status.authMethod ?? 'método não informado'})` : 'não logado: execute o login do Claude Code com o HOME do agente',
        binaryAvailable,
        checkedAt,
      };
    } catch {
      return { healthy: false, authStatus: 'unknown', detail: `não foi possível ler o status: ${this.deps.redactor.redactString(out.stderr.slice(0, 300))}`, binaryAvailable, checkedAt };
    }
  }
}

function failure(error: ReturnType<typeof makeError>): AgentRunResult {
  return { ok: false, output: null, outputValid: false, rawText: '', sessionId: null, usage: { ...EMPTY_USAGE }, rateLimit: null, error, numTurns: null, verifiedSources: [], isSimulated: false };
}

export function resolveBundledClaude(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
    const candidate = path.join(path.dirname(pkg), process.platform === 'win32' ? 'claude.exe' : 'claude');
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function runCapture(cmd: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: String(err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
