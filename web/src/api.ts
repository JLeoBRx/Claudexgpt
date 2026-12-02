// Thin client for the AI Command Center REST API (cookie session + CSRF header).

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly issues?: Array<{ path: string; message: string }>) {
    super(message);
  }
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? 'GET',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-aicc-csrf': '1' },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('aicc:unauthenticated'));
    throw new ApiError('Sessão expirada', 401);
  }
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : null;
  if (!res.ok) {
    const d = (data ?? {}) as { message?: string; issues?: Array<{ path: string; message: string }> };
    throw new ApiError(d.message ?? `HTTP ${res.status}`, res.status, d.issues);
  }
  return data as T;
}

export const post = <T>(path: string, body: unknown = {}) => api<T>(path, { method: 'POST', body });
export const patch = <T>(path: string, body: unknown) => api<T>(path, { method: 'PATCH', body });
export const put = <T>(path: string, body: unknown) => api<T>(path, { method: 'PUT', body });

// ---------------------------------------------------------------- types (JSON shapes)
export type TaskStatus = 'pending' | 'queued' | 'running' | 'waiting' | 'waiting_approval' | 'interrupted' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type HealthState = 'unknown' | 'available' | 'degraded' | 'rate_limited' | 'usage_limited' | 'quota_exhausted' | 'auth_error' | 'unavailable' | 'disabled';
export const TASK_TYPES = ['planning', 'architecture', 'implementation', 'bugfix', 'code_review', 'testing', 'research', 'analysis', 'documentation', 'report', 'verification', 'general'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export interface Task {
  id: string; projectId: string | null; parentId: string | null; rootId: string | null; conversationId: string | null;
  title: string; description: string; type: TaskType; kind: string; status: TaskStatus; priority: number;
  origin: string; originAgentId: string | null; preferredAgentId: string | null; assignedAgentId: string | null; excludedAgents: string[];
  acceptanceCriteria: string[]; requiresReview: boolean; reviewOfTaskId: string | null; reviewCycle: number; decompose: boolean; depth: number;
  attempts: number; iteration: number; maxAttempts: number; maxIterations: number; maxCostUsd: number | null; costUsd: number;
  availableAt: string; waitingOn: Array<{ kind: string; id: string }>; result: string | null; resultData: unknown;
  errorCategory: string | null; errorMessage: string | null; createdAt: string; updatedAt: string; startedAt: string | null; completedAt: string | null;
}
export interface Attempt { id: string; attemptNo: number; agentId: string; providerId: string; status: string; outcome: string | null; errorCategory: string | null; errorMessage: string | null; retryable: boolean | null; startedAt: string; finishedAt: string | null; durationMs: number | null; inputTokens: number; outputTokens: number; costUsd: number; costSource: string; isSimulated: boolean }
export interface TaskEvent { id: number; type: string; summary: string; agentId: string | null; createdAt: string; data: Record<string, unknown> }
export interface Checkpoint { id: string; seq: number; agentId: string | null; reason: string; summary: string; completedSteps: string[]; remainingSteps: string[]; todo: Array<{ text: string; status: string }>; filesChanged: string[]; createdAt: string; providerSession: { providerId: string; sessionId: string } | null }
export interface Handoff { id: string; taskId: string; fromAgentId: string | null; toAgentId: string | null; reasonCategory: string; reason: string; contextSummary: string; createdAt: string; acceptedAt: string | null }
export interface Message { id: string; conversationId: string; taskId: string | null; fromAgentId: string; toAgentId: string | null; kind: string; content: string; payload: Record<string, unknown>; inReplyTo: string | null; expectsReply: boolean; replyTaskId: string | null; isSimulated: boolean; createdAt: string }
export interface Conversation { id: string; projectId: string | null; rootTaskId: string | null; topic: string; status: 'open' | 'closed'; maxMessages: number; messageCount: number; costUsd: number; closedReason: string | null; createdAt: string; updatedAt: string; lastMessageAt?: string | null; participants?: string[] }
export interface RoutingCandidate { agentId: string; eligible: boolean; reasons: string[]; score: number; breakdown: Record<string, number> }
export interface TaskDetail { task: Task; attempts: Attempt[]; checkpoints: Checkpoint[]; handoffs: Handoff[]; routing: Array<{ attemptNo: number; chosenAgentId: string | null; candidates: RoutingCandidate[]; reason: string; createdAt: string }>; children: Task[]; messages: Message[]; events: TaskEvent[] }
export interface PermissionProfile { fsRead: boolean; fsWrite: boolean; fsDelete: boolean; shell: 'none' | 'restricted' | 'standard'; network: boolean; webSearch: boolean; canDelegate: boolean; canMessage: boolean; allowedTaskTypes: string[] }
export interface AgentLimits { maxConcurrent: number; maxTurns: number; timeoutMs: number; maxCostPerTaskUsd: number | null; dailyBudgetUsd: number | null }
export interface Agent { id: string; name: string; role: string; description: string; providerId: string; model: string | null; enabled: boolean; affinity: Record<string, number>; priority: number; typePriorities: Record<string, number>; permissions: PermissionProfile; limits: AgentLimits; costTier: number }
export interface Provider { id: string; kind: string; displayName: string; enabled: boolean; isSimulated: boolean; config: Record<string, unknown>; credentialRef: string | null; credentialStatus: string; authMode: string; healthState: HealthState; healthReason: string | null; availableAt: string | null; consecutiveFailures: number; lastSuccessAt: string | null; lastErrorAt: string | null; lastErrorCategory: string | null; authStatus: string; authDetail: string | null; lastHealthCheckAt: string | null; limits: Record<string, unknown> }
export interface Project { id: string; name: string; slug: string; description: string; status: string; coordinatorAgentId: string | null; preferredCoordinatorId: string | null; workspacePath: string; createdAt: string }
export interface MemoryEntry { id: string; projectId: string | null; kind: string; title: string; content: string; status: string; importance: number; sourceAgentId: string | null; taskId: string | null; createdAt: string; updatedAt: string }
export interface ResearchEntry { id: string; question: string; result: string; summary: string; sources: Array<{ url: string; title: string; accessedAt?: string; domain?: string }>; retrievedAt: string; reliability: number; reliabilityNotes: string; agentId: string | null; taskId: string | null; searchProvider: string; status: string; flags: string[]; hitCount: number; isSimulated: boolean; createdAt: string; expiresAt: string | null }
export interface Approval { id: string; taskId: string | null; agentId: string | null; actionType: string; summary: string; details: Record<string, unknown>; risk: string; status: string; reason: string | null; requestedAt: string; decidedAt: string | null; decidedBy: string | null }
export interface AuditEntry { id: number; actorType: string; actorId: string; action: string; entityType: string | null; entityId: string | null; details: Record<string, unknown>; createdAt: string }
export interface ProviderError { id: number; category: string; message: string; httpStatus: number | null; code: string | null; resetsAt: string | null; isSimulated: boolean; createdAt: string; taskId: string | null }
export interface UsageDay { providerId: string; day: string; inputTokens: number; outputTokens: number; costUsd: number; costSources: string[]; attempts: number }
export interface Dashboard {
  counts: Record<string, number>;
  agents: Array<{ id: string; name: string; role: string; enabled: boolean; providerId: string; isSimulated: boolean; healthState: HealthState; availableAt: string | null; authStatus: string; working: Array<{ id: string; title: string }> }>;
  running: Task[]; recent: Task[]; approvalsPending: number; recentHandoffs: Handoff[];
}
export interface Settings {
  coordinatorPreference: string[]; fallbackChains: Record<string, string[]>; typePreferences: Record<string, string[]>;
  limits: Record<string, number>; circuitBreaker: { failureThreshold: number; cooldownMs: number }; autoReview: Record<string, boolean>; globalDailyBudgetUsd: number | null;
}
