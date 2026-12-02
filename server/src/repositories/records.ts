import type {
  AgentLimits,
  ErrorCategory,
  HealthState,
  MemoryKind,
  MessageKind,
  PermissionProfile,
  ProviderKind,
  TaskKind,
  TaskStatus,
  TaskType,
} from '../domain/types.js';

/** Converts a snake_case DB row to a camelCase record (top-level keys only; jsonb values untouched). */
export function camelize<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'search') continue; // tsvector columns are internal
    out[k.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase())] = v;
  }
  return out as T;
}

export interface ProviderSessionRef {
  providerId: string;
  agentId: string;
  sessionId: string;
}

export interface WaitingRef {
  kind: 'task' | 'approval';
  id: string;
}

export interface Task {
  id: string;
  projectId: string | null;
  parentId: string | null;
  rootId: string | null;
  conversationId: string | null;
  title: string;
  description: string;
  type: TaskType;
  kind: TaskKind;
  status: TaskStatus;
  priority: number;
  origin: 'user' | 'agent' | 'system';
  originAgentId: string | null;
  originMessageId: string | null;
  preferredAgentId: string | null;
  assignedAgentId: string | null;
  excludedAgents: string[];
  acceptanceCriteria: string[];
  requiresReview: boolean;
  reviewOfTaskId: string | null;
  reviewCycle: number;
  decompose: boolean;
  depth: number;
  attempts: number;
  iteration: number;
  maxAttempts: number;
  maxIterations: number;
  maxCostUsd: number | null;
  costUsd: number;
  availableAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  waitingOn: WaitingRef[];
  providerSession: ProviderSessionRef | null;
  result: string | null;
  resultData: unknown;
  errorCategory: ErrorCategory | null;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
}

export interface Provider {
  id: string;
  kind: ProviderKind;
  displayName: string;
  enabled: boolean;
  isSimulated: boolean;
  config: Record<string, unknown>;
  credentialRef: string | null;
  healthState: HealthState;
  healthReason: string | null;
  availableAt: Date | null;
  consecutiveFailures: number;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastErrorCategory: ErrorCategory | null;
  authStatus: string;
  authDetail: string | null;
  lastHealthCheckAt: Date | null;
  limits: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface Agent {
  id: string;
  name: string;
  role: string;
  description: string;
  providerId: string;
  model: string | null;
  enabled: boolean;
  affinity: Partial<Record<TaskType, number>>;
  priority: number;
  typePriorities: Partial<Record<TaskType, number>>;
  permissions: PermissionProfile;
  limits: AgentLimits;
  costTier: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface Project {
  id: string;
  name: string;
  slug: string;
  description: string;
  status: 'active' | 'paused' | 'archived';
  coordinatorAgentId: string | null;
  preferredCoordinatorId: string | null;
  workspacePath: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface MemoryEntry {
  id: string;
  projectId: string | null;
  kind: MemoryKind;
  title: string;
  content: string;
  status: string;
  tags: string[];
  importance: number;
  sourceAgentId: string | null;
  taskId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface Conversation {
  id: string;
  projectId: string | null;
  rootTaskId: string | null;
  topic: string;
  status: 'open' | 'closed';
  maxMessages: number;
  messageCount: number;
  maxCostUsd: number | null;
  costUsd: number;
  closedReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Message {
  id: string;
  conversationId: string;
  taskId: string | null;
  fromAgentId: string;
  toAgentId: string | null;
  kind: MessageKind;
  content: string;
  payload: Record<string, unknown>;
  inReplyTo: string | null;
  expectsReply: boolean;
  replyTaskId: string | null;
  isSimulated: boolean;
  createdAt: Date;
}

export interface TaskAttempt {
  id: string;
  taskId: string;
  attemptNo: number;
  agentId: string;
  providerId: string;
  model: string | null;
  workerId: string | null;
  status: 'running' | 'succeeded' | 'failed' | 'interrupted';
  outcome: string | null;
  errorCategory: ErrorCategory | null;
  errorMessage: string | null;
  retryable: boolean | null;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costSource: string;
  providerSessionId: string | null;
  isSimulated: boolean;
  routing: unknown;
}

export interface TaskEvent {
  id: number;
  taskId: string;
  attemptId: string | null;
  agentId: string | null;
  type: string;
  summary: string;
  data: Record<string, unknown>;
  createdAt: Date;
}

export interface TodoItem {
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface Checkpoint {
  id: string;
  taskId: string;
  seq: number;
  agentId: string | null;
  attemptId: string | null;
  reason: 'progress' | 'turn_end' | 'interruption' | 'handoff' | 'completion' | 'shutdown' | 'manual' | 'recovery';
  summary: string;
  completedSteps: string[];
  remainingSteps: string[];
  todo: TodoItem[];
  filesChanged: string[];
  workspaceManifest: Record<string, string>;
  providerSession: ProviderSessionRef | null;
  partialOutput: string;
  createdAt: Date;
}

export interface Handoff {
  id: string;
  taskId: string;
  fromAgentId: string | null;
  toAgentId: string | null;
  reasonCategory: string;
  reason: string;
  checkpointId: string | null;
  contextSummary: string;
  createdAt: Date;
  acceptedAt: Date | null;
}

export interface ResearchSource {
  url: string;
  title: string;
  accessedAt?: string;
  domain?: string;
}

export interface ResearchEntry {
  id: string;
  projectId: string | null;
  question: string;
  normalizedQuestion: string;
  result: string;
  summary: string;
  sources: ResearchSource[];
  retrievedAt: Date;
  reliability: number;
  reliabilityNotes: string;
  agentId: string | null;
  taskId: string | null;
  searchProvider: string;
  tags: string[];
  expiresAt: Date | null;
  status: 'valid' | 'stale' | 'disputed' | 'quarantined';
  flags: string[];
  hitCount: number;
  isSimulated: boolean;
  createdAt: Date;
}

export interface Artifact {
  id: string;
  projectId: string;
  path: string;
  version: number;
  sha256: string;
  sizeBytes: number;
  createdByAgentId: string | null;
  taskId: string | null;
  description: string;
  deleted: boolean;
  createdAt: Date;
}

export interface Approval {
  id: string;
  taskId: string | null;
  agentId: string | null;
  actionType: string;
  actionKey: string;
  summary: string;
  details: Record<string, unknown>;
  risk: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';
  reason: string | null;
  requestedAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
  consumedAt: Date | null;
}

export interface AuditEntry {
  id: number;
  actorType: 'user' | 'agent' | 'system';
  actorId: string;
  action: string;
  entityType: string | null;
  entityId: string | null;
  details: Record<string, unknown>;
  createdAt: Date;
}
