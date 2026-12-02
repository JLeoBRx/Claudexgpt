import type { Task } from '../repositories/index.js';
import type { ClassifiedError } from '../providers/types.js';
import { computeBackoffMs } from '../lib/util.js';

export type FallbackDecision =
  | { action: 'retry_same'; delayMs: number; reason: string }
  | { action: 'fallback'; reason: string }
  | { action: 'pause'; reason: string }
  | { action: 'fail'; reason: string };

export interface FallbackInput {
  task: Task;
  agentId: string;
  error: ClassifiedError;
  /** Failed attempts of this agent on this task (including the current one). */
  attemptsOnAgent: number;
  /** Failed attempts of the task across all agents (including the current one). */
  failedAttempts: number;
  maxRetriesPerProvider: number;
  maxInlineWaitMs: number;
  now: Date;
  random?: () => number;
}

/**
 * Pure decision (ADR-0007): retry on the same provider only when the error is transient AND the
 * wait is short; hand off when the provider is unavailable for long or needs a human; pause when
 * our own budget is exceeded; never confuse auth/quota with rate limits.
 */
export function decideFallback(input: FallbackInput): FallbackDecision {
  const { task, error } = input;
  if (input.failedAttempts >= task.maxAttempts) {
    return { action: 'fail', reason: `tentativas com falha esgotadas (${input.failedAttempts}/${task.maxAttempts}); último erro: ${error.category}` };
  }
  if (error.category === 'budget_exceeded') return { action: 'pause', reason: 'orçamento da tarefa atingido — requer decisão humana' };
  if (error.category === 'policy_denied' || error.category === 'task_failure') return { action: 'fail', reason: error.message };
  if (error.category === 'cancelled') return { action: 'pause', reason: 'execução cancelada' };

  const hinted = Math.max(error.retryAfterMs ?? 0, error.resetsAt ? error.resetsAt.getTime() - input.now.getTime() : 0);
  const delayMs = computeBackoffMs(input.attemptsOnAgent - 1, { baseMs: 2_000, maxMs: 120_000, minMs: hinted > 0 ? hinted : undefined, random: input.random });
  if (error.retryable && input.attemptsOnAgent <= input.maxRetriesPerProvider && delayMs <= input.maxInlineWaitMs) {
    return { action: 'retry_same', delayMs, reason: `${error.category} transitório: nova tentativa no mesmo agente em ${Math.round(delayMs / 1000)}s` };
  }
  if (error.fallback) {
    const why = error.needsHuman
      ? `${error.category} requer ação humana no provedor`
      : error.retryable
        ? `${error.category}: espera longa (${Math.round(delayMs / 1000)}s) ou tentativas esgotadas no agente`
        : `${error.category}: provedor indisponível`;
    return { action: 'fallback', reason: why };
  }
  return { action: 'fail', reason: `${error.category}: ${error.message.slice(0, 300)}` };
}
