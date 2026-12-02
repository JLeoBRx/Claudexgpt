import type { AgentLimits, PermissionProfile, ProviderKind, TaskType } from './types.js';

export interface ProviderSeed {
  id: string;
  kind: ProviderKind;
  displayName: string;
  credentialRef: string | null;
  isSimulated: boolean;
  config: Record<string, unknown>;
}

export interface AgentSeed {
  id: string;
  name: string;
  role: string;
  description: string;
  providerId: string;
  model: string | null;
  affinity: Partial<Record<TaskType, number>>;
  priority: number;
  permissions: PermissionProfile;
  limits: AgentLimits;
  costTier: number;
}

export const PROVIDER_SEEDS: ProviderSeed[] = [
  {
    id: 'claude_code',
    kind: 'claude_code',
    displayName: 'Claude Code (Agent SDK)',
    credentialRef: 'ANTHROPIC_API_KEY',
    isSimulated: false,
    config: { note: 'auth mode from CLAUDE_AUTH_MODE (api_key | claude_login)' },
  },
  {
    id: 'openai_api',
    kind: 'openai_api',
    displayName: 'OpenAI API (Responses)',
    credentialRef: 'OPENAI_API_KEY',
    isSimulated: false,
    config: {},
  },
  {
    id: 'codex_cli',
    kind: 'codex_cli',
    displayName: 'Codex CLI (Codex SDK)',
    credentialRef: 'CODEX_API_KEY',
    isSimulated: false,
    config: { note: 'auth mode from CODEX_AUTH_MODE (api_key | chatgpt_login)' },
  },
];

const DEFAULT_LIMITS: AgentLimits = {
  maxConcurrent: 2,
  maxTurns: 40,
  timeoutMs: 30 * 60 * 1000,
  maxCostPerTaskUsd: 5,
  dailyBudgetUsd: 50,
};

export const AGENT_SEEDS: AgentSeed[] = [
  {
    id: 'claude',
    name: 'Claude',
    role: 'Agente principal: planejamento, arquitetura, implementação, coordenação e revisão',
    description: 'Claude Code via Agent SDK. Coordenador preferencial (não insubstituível).',
    providerId: 'claude_code',
    model: null,
    affinity: {
      planning: 1.0, architecture: 1.0, implementation: 0.95, bugfix: 0.9, code_review: 0.85, testing: 0.8,
      research: 0.6, analysis: 0.95, documentation: 0.85, report: 0.8, verification: 0.8, general: 0.9,
    },
    priority: 70,
    permissions: {
      fsRead: true, fsWrite: true, fsDelete: false, shell: 'standard', network: false, webSearch: false,
      canDelegate: true, canMessage: true, allowedTaskTypes: [],
    },
    limits: { ...DEFAULT_LIMITS, maxTurns: 40 },
    costTier: 4,
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    role: 'Pesquisa, investigação técnica, documentação, relatórios, verificação e continuidade',
    description: 'OpenAI Responses API com web_search e ferramentas de workspace (sem shell).',
    providerId: 'openai_api',
    model: null,
    affinity: {
      research: 1.0, analysis: 0.9, report: 0.95, verification: 0.9, documentation: 0.85, planning: 0.75,
      architecture: 0.75, implementation: 0.65, bugfix: 0.6, code_review: 0.8, testing: 0.4, general: 0.85,
    },
    priority: 60,
    permissions: {
      fsRead: true, fsWrite: true, fsDelete: false, shell: 'none', network: true, webSearch: true,
      canDelegate: true, canMessage: true, allowedTaskTypes: [],
    },
    limits: { ...DEFAULT_LIMITS, maxTurns: 12 },
    costTier: 3,
  },
  {
    id: 'codex',
    name: 'Codex',
    role: 'Programação, análise de repositórios, revisão de código, correção de erros e testes',
    description: 'Codex CLI via Codex SDK, sandbox read-only (revisão) ou workspace-write sem rede (implementação).',
    providerId: 'codex_cli',
    model: null,
    affinity: {
      implementation: 0.9, bugfix: 0.95, code_review: 1.0, testing: 0.95, analysis: 0.75, documentation: 0.6,
      research: 0.3, planning: 0.5, architecture: 0.6, report: 0.5, verification: 0.85, general: 0.6,
    },
    priority: 55,
    permissions: {
      fsRead: true, fsWrite: true, fsDelete: false, shell: 'standard', network: false, webSearch: false,
      canDelegate: false, canMessage: true, allowedTaskTypes: [],
    },
    limits: { ...DEFAULT_LIMITS, maxTurns: 30 },
    costTier: 3,
  },
];

/** Global orchestration settings (editable in the UI, stored in `settings`). */
export interface OrchestrationSettings {
  coordinatorPreference: string[];
  fallbackChains: Record<string, string[]>;
  typePreferences: Partial<Record<TaskType, string[]>>;
  limits: {
    maxMessagesPerConversation: number;
    maxPairExchanges: number;
    maxDelegationDepth: number;
    maxSubtasksPerTask: number;
    maxIterationsPerTask: number;
    maxReviewCycles: number;
    maxRetriesPerProvider: number;
    maxTasksPerRoot: number;
  };
  circuitBreaker: { failureThreshold: number; cooldownMs: number };
  autoReview: Partial<Record<TaskType, boolean>>;
  globalDailyBudgetUsd: number | null;
}

export const DEFAULT_SETTINGS: OrchestrationSettings = {
  coordinatorPreference: ['claude', 'chatgpt', 'codex'],
  fallbackChains: {
    claude: ['chatgpt', 'codex'],
    chatgpt: ['claude', 'codex'],
    codex: ['claude', 'chatgpt'],
  },
  typePreferences: {
    research: ['chatgpt', 'claude'],
    code_review: ['codex', 'chatgpt', 'claude'],
    implementation: ['claude', 'codex', 'chatgpt'],
    architecture: ['claude', 'chatgpt'],
    planning: ['claude', 'chatgpt'],
  },
  limits: {
    maxMessagesPerConversation: 30,
    maxPairExchanges: 6,
    maxDelegationDepth: 3,
    maxSubtasksPerTask: 10,
    maxIterationsPerTask: 8,
    maxReviewCycles: 2,
    maxRetriesPerProvider: 3,
    maxTasksPerRoot: 50,
  },
  circuitBreaker: { failureThreshold: 3, cooldownMs: 5 * 60 * 1000 },
  autoReview: { implementation: false, bugfix: false },
  globalDailyBudgetUsd: null,
};

export const SETTINGS_KEY = 'orchestration';
