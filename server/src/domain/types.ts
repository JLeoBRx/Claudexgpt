/**
 * Core domain vocabulary shared by every layer (repositories, orchestrator, adapters, API).
 */

export const TASK_TYPES = [
  'planning',
  'architecture',
  'implementation',
  'bugfix',
  'code_review',
  'testing',
  'research',
  'analysis',
  'documentation',
  'report',
  'verification',
  'general',
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_STATUSES = [
  'pending', // waiting for dependencies
  'queued',
  'running',
  'waiting', // waiting for subtasks / replies
  'waiting_approval',
  'interrupted', // provider failure / crash; checkpoint saved, waiting for an available agent
  'paused', // budget exceeded or blocked: needs a human decision
  'completed',
  'failed',
  'cancelled',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TERMINAL_STATUSES: readonly TaskStatus[] = ['completed', 'failed', 'cancelled'];

export const TASK_KINDS = ['work', 'reply', 'review', 'plan', 'fix'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const PROVIDER_KINDS = ['claude_code', 'openai_api', 'codex_cli', 'simulated'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const HEALTH_STATES = [
  'unknown',
  'available',
  'degraded',
  'rate_limited',
  'usage_limited',
  'quota_exhausted',
  'auth_error',
  'unavailable',
  'disabled',
] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

/** Error taxonomy — see ADR-0007. */
export const ERROR_CATEGORIES = [
  'rate_limit',
  'usage_limit',
  'quota_exhausted',
  'overloaded',
  'server_error',
  'network',
  'auth',
  'invalid_request',
  'timeout',
  'budget_exceeded',
  'policy_denied',
  'task_failure',
  'cancelled',
  'unknown',
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export const MESSAGE_KINDS = [
  'message',
  'request_analysis',
  'question',
  'challenge',
  'second_opinion',
  'review_request',
  'review',
  'delegation',
  'result',
  'answer',
  'error_report',
  'handoff',
  'handback',
  'conclusion',
  'user_request',
  'system',
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const MEMORY_KINDS = [
  'objective',
  'architecture',
  'technology',
  'decision',
  'issue',
  'next_step',
  'note',
  'summary',
] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export type ShellLevel = 'none' | 'restricted' | 'standard';

export interface PermissionProfile {
  /** Read files inside the project workspace. */
  fsRead: boolean;
  /** Write/create files inside the project workspace. */
  fsWrite: boolean;
  /** Delete files (always also requires human approval). */
  fsDelete: boolean;
  shell: ShellLevel;
  network: boolean;
  webSearch: boolean;
  canDelegate: boolean;
  canMessage: boolean;
  /** Task types this agent may execute (empty = all). */
  allowedTaskTypes: TaskType[];
}

export interface AgentLimits {
  maxConcurrent: number;
  maxTurns: number;
  timeoutMs: number;
  maxCostPerTaskUsd: number | null;
  dailyBudgetUsd: number | null;
}

export interface CostSource {
  kind: 'provider_reported' | 'estimated' | 'subscription_included' | 'unknown' | 'simulated';
}

export type ActorType = 'user' | 'agent' | 'system';

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}
