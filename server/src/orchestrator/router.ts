import type { App } from '../app.js';
import type { TaskType } from '../domain/types.js';
import type { Agent, Project, Provider, Task } from '../repositories/index.js';
import type { OrchestrationSettings } from '../domain/defaults.js';
import type { HealthMonitor } from './health.js';

export interface CandidateScore {
  agentId: string;
  eligible: boolean;
  reasons: string[];
  score: number;
  breakdown: Record<string, number>;
}

export interface RoutingDecision {
  agent: Agent | null;
  provider: Provider | null;
  candidates: CandidateScore[];
  reason: string;
  /** Earliest moment a currently rate/usage-limited provider becomes available (for scheduling). */
  nextAvailableAt: Date | null;
}

const WRITE_TYPES: ReadonlySet<TaskType> = new Set(['implementation', 'bugfix', 'testing']);
const COORDINATION_KINDS = new Set(['plan']);
const COORDINATION_TYPES: ReadonlySet<TaskType> = new Set(['planning', 'architecture']);

/**
 * Chooses the agent for a task: hard filters (availability, permissions, limits, budget, exclusions,
 * reviewer ≠ author) then a transparent score (affinity, manual priority, history, cost, load,
 * health), with user pinning and the project coordinator taken into account.
 */
export class Router {
  constructor(
    private readonly app: App,
    private readonly health: HealthMonitor,
  ) {}

  async select(task: Task, project: Project | null, opts: { handoffFrom?: string | null } = {}): Promise<RoutingDecision> {
    const now = this.app.clock.now();
    const [agents, providers, settings, running, spend, stats] = await Promise.all([
      this.app.repos.agents.list(),
      this.app.repos.providers.list(),
      this.app.settings(),
      this.app.repos.tasks.runningCountByAgent(),
      this.app.repos.providers.spendToday(),
      this.app.repos.tasks.performanceStats(30),
    ]);
    const providerById = new Map(providers.map((p) => [p.id, p]));
    const reviewedAuthor = task.reviewOfTaskId ? (await this.app.repos.tasks.get(task.reviewOfTaskId))?.assignedAgentId ?? null : null;
    const globalSpend = Object.values(spend.byProvider).reduce((a, b) => a + b, 0);

    let nextAvailableAt: Date | null = null;
    const candidates: CandidateScore[] = [];
    for (const agent of agents) {
      const reasons: string[] = [];
      const provider = providerById.get(agent.providerId) ?? null;
      let eligible = true;
      const block = (r: string) => {
        eligible = false;
        reasons.push(r);
      };
      if (!agent.enabled) block('agente desativado');
      if (!provider) block('provedor inexistente');
      else {
        const av = this.health.availability(provider, now);
        if (!av.available) {
          block(`provedor indisponível (${av.state}${av.reason ? `: ${av.reason.slice(0, 120)}` : ''})`);
          if (av.availableAt && (!nextAvailableAt || av.availableAt < nextAvailableAt)) nextAvailableAt = av.availableAt;
        }
      }
      if (task.excludedAgents.includes(agent.id)) block('excluído desta tarefa (falhou anteriormente)');
      if (agent.permissions.allowedTaskTypes.length > 0 && !agent.permissions.allowedTaskTypes.includes(task.type)) block(`tipo ${task.type} não permitido ao agente`);
      if (WRITE_TYPES.has(task.type) && !agent.permissions.fsWrite) block('tarefa exige escrita em arquivos');
      if (task.kind === 'review' && reviewedAuthor && reviewedAuthor === agent.id) block('revisor não pode ser o autor');
      if ((running[agent.id] ?? 0) >= agent.limits.maxConcurrent) block(`limite de concorrência (${agent.limits.maxConcurrent})`);
      if (agent.limits.dailyBudgetUsd !== null && (spend.byAgent[agent.id] ?? 0) >= agent.limits.dailyBudgetUsd) block('orçamento diário do agente esgotado');
      if (settings.globalDailyBudgetUsd !== null && globalSpend >= settings.globalDailyBudgetUsd) block('orçamento diário global esgotado');

      const breakdown = this.score(agent, provider, task, project, settings, running[agent.id] ?? 0, stats, opts.handoffFrom ?? null);
      const score = Object.values(breakdown).reduce((a, b) => a + b, 0);
      candidates.push({ agentId: agent.id, eligible, reasons, score: Math.round(score * 1000) / 1000, breakdown });
    }

    const eligible = candidates.filter((c) => c.eligible).sort((a, b) => b.score - a.score);
    const pinned = task.preferredAgentId ? candidates.find((c) => c.agentId === task.preferredAgentId) : undefined;
    let chosen: CandidateScore | undefined;
    let reason: string;
    if (pinned?.eligible) {
      chosen = pinned;
      reason = `agente fixado na tarefa (${pinned.agentId})`;
    } else {
      chosen = eligible[0];
      reason = chosen
        ? `maior pontuação (${chosen.score})${pinned ? `; agente preferido ${pinned.agentId} indisponível: ${pinned.reasons.join('; ')}` : ''}`
        : 'nenhum agente elegível';
    }
    const agent = chosen ? (agents.find((a) => a.id === chosen.agentId) ?? null) : null;
    return { agent, provider: agent ? (providerById.get(agent.providerId) ?? null) : null, candidates, reason, nextAvailableAt };
  }

  private score(
    agent: Agent,
    provider: Provider | null,
    task: Task,
    project: Project | null,
    settings: OrchestrationSettings,
    runningCount: number,
    stats: Array<{ agentId: string; type: string; succeeded: number; failed: number }>,
    handoffFrom: string | null,
  ): Record<string, number> {
    const affinity = agent.affinity[task.type] ?? agent.affinity.general ?? 0.5;
    const manual = (agent.typePriorities[task.type] ?? agent.priority) / 100;
    const s = stats.find((x) => x.agentId === agent.id && x.type === task.type);
    const successRate = s ? (s.succeeded + 1) / (s.succeeded + s.failed + 2) : 0.5; // Laplace smoothing
    const pref = settings.typePreferences[task.type] ?? [];
    const prefIndex = pref.indexOf(agent.id);
    const typePreference = prefIndex === 0 ? 0.15 : prefIndex === 1 ? 0.08 : prefIndex > 1 ? 0.03 : 0;
    const isCoordination = COORDINATION_KINDS.has(task.kind) || COORDINATION_TYPES.has(task.type);
    const coordinator = isCoordination && project?.coordinatorAgentId === agent.id ? 0.3 : 0;
    const healthPenalty = provider?.healthState === 'degraded' ? -0.15 : 0;
    const limitWarning = (provider?.limits as { status?: string } | undefined)?.status === 'allowed_warning' ? -0.1 : 0;
    const load = agent.limits.maxConcurrent > 0 ? runningCount / agent.limits.maxConcurrent : 0;
    const research = task.type === 'research' && !(agent.permissions.network && agent.permissions.webSearch) ? -0.1 : 0;
    // User-configurable fallback chain (Settings → fallback): who takes over from whom.
    const chain = handoffFrom ? (settings.fallbackChains[handoffFrom] ?? []) : [];
    const chainIndex = chain.indexOf(agent.id);
    const fallbackChain = chainIndex === 0 ? 0.5 : chainIndex === 1 ? 0.25 : chainIndex > 1 ? 0.1 : 0;
    // Continuity: the agent that already worked on the task keeps context (provider session).
    const continuity = !handoffFrom && task.assignedAgentId === agent.id ? 0.1 : 0;
    return {
      affinity: 0.4 * affinity,
      manualPriority: 0.2 * manual,
      history: 0.2 * successRate,
      cost: -0.1 * (agent.costTier / 5),
      load: -0.1 * load,
      typePreference,
      coordinator,
      health: healthPenalty + limitWarning,
      researchCapability: research,
      fallbackChain,
      continuity,
    };
  }
}
