import type { z } from 'zod';
import type { AgentTurnOutput } from '../domain/agent-output.js';
import type { ErrorCategory, HealthState, ProviderKind } from '../domain/types.js';
import type { Agent, Provider, ResearchSource, TodoItem } from '../repositories/index.js';

/** Provider-independent event stream (persisted as task_events and streamed to the UI). */
export type NormalizedEvent =
  | { type: 'session'; sessionId: string; model?: string | null }
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_use'; tool: string; input: unknown; id?: string }
  | { type: 'tool_result'; tool?: string; id?: string; ok: boolean; summary: string }
  | { type: 'command'; command: string; status: 'started' | 'completed' | 'failed'; exitCode?: number | null; output?: string }
  | { type: 'file_change'; changes: Array<{ path: string; kind: 'add' | 'update' | 'delete' }> }
  | { type: 'todo'; items: TodoItem[] }
  | { type: 'web_search'; query: string; sources?: ResearchSource[] }
  | { type: 'rate_limit'; info: RateLimitInfo }
  | { type: 'retry'; attempt: number; maxRetries?: number | null; delayMs?: number | null; errorStatus?: number | null; error?: string }
  | { type: 'policy_denied'; tool: string; reason: string; approvalId?: string | null }
  | { type: 'error'; message: string; category?: ErrorCategory };

export interface RateLimitInfo {
  status: 'allowed' | 'allowed_warning' | 'rejected';
  limitType?: string | null;
  resetsAt?: string | null;
  utilization?: number | null;
  remaining?: Record<string, number | string>;
  windows?: Record<string, unknown>;
  source: string;
}

export interface ClassifiedError {
  category: ErrorCategory;
  message: string;
  /** Retrying on the same provider can succeed (possibly after waiting). */
  retryable: boolean;
  /** Another agent should take over (provider-side problem). */
  fallback: boolean;
  /** Requires human action (credentials, billing, configuration). */
  needsHuman: boolean;
  providerState: HealthState | null;
  httpStatus?: number | null;
  code?: string | null;
  retryAfterMs?: number | null;
  resetsAt?: Date | null;
  source: 'structured' | 'http' | 'system' | 'text' | 'internal';
}

export type CostSourceKind = 'provider_reported' | 'estimated' | 'subscription_included' | 'unknown' | 'simulated';

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  costSource: CostSourceKind;
}

/** Tool exposed to agents for coordination (memory, research, files). Implemented by the orchestrator. */
export interface AgentTool {
  name: string;
  description: string;
  /** zod object schema; adapters convert it to MCP (Claude) or JSON Schema (OpenAI). */
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (args: Record<string, unknown>) => Promise<string>;
}

/** Policy decision for a concrete agent action (tool call, command, file write). */
export interface PolicyDecision {
  decision: 'allow' | 'deny' | 'require_approval';
  reason: string;
  approvalId?: string | null;
}

export interface PolicyGate {
  evaluateToolCall(toolName: string, input: Record<string, unknown>): Promise<PolicyDecision>;
}

export interface AgentRunRequest {
  taskId: string;
  attemptId: string;
  agent: Agent;
  provider: Provider;
  model: string | null;
  systemPrompt: string;
  prompt: string;
  workspaceDir: string;
  outputSchema: Record<string, unknown>;
  /** read_only for reviews/research; workspace_write for implementation. */
  mode: 'read_only' | 'workspace_write';
  limits: { maxTurns: number; maxCostUsd: number | null; timeoutMs: number };
  resumeSessionId: string | null;
  tools: AgentTool[];
  policy: PolicyGate;
  signal: AbortSignal;
  onEvent: (e: NormalizedEvent) => void;
}

export interface AgentRunResult {
  ok: boolean;
  output: AgentTurnOutput | null;
  outputValid: boolean;
  rawText: string;
  sessionId: string | null;
  usage: RunUsage;
  rateLimit: RateLimitInfo | null;
  error: ClassifiedError | null;
  numTurns: number | null;
  /** Web sources actually consulted by provider tools (verified provenance, not model-claimed). */
  verifiedSources: ResearchSource[];
  isSimulated: boolean;
}

export interface ProviderCapabilities {
  fileSystem: boolean;
  shell: boolean;
  webSearch: boolean;
  structuredOutput: boolean;
  resumableSessions: boolean;
  reportsCost: boolean;
  reportsRateLimits: boolean;
}

export interface HealthCheckResult {
  healthy: boolean;
  authStatus: 'configured' | 'missing' | 'logged_in' | 'not_logged_in' | 'invalid' | 'unknown' | 'not_required';
  detail: string;
  binaryAvailable?: boolean;
  checkedAt: Date;
}

export interface ProviderAdapter {
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;
  run(req: AgentRunRequest): Promise<AgentRunResult>;
  checkHealth(provider: Provider): Promise<HealthCheckResult>;
}

export const EMPTY_USAGE: RunUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, costSource: 'unknown' };
