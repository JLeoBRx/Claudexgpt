import type { App } from '../app.js';
import type { Project } from '../repositories/index.js';
import type { HealthMonitor } from './health.js';

/**
 * Coordinator role per project (ADR-0006 / §5 step 12): the preferred coordinator (Claude by
 * default) is replaced by the next available agent when its provider becomes unavailable and gets
 * the role back — with a handback message — once it recovers. No agent is irreplaceable.
 */
export class CoordinatorService {
  constructor(
    private readonly app: App,
    private readonly health: HealthMonitor,
  ) {}

  private async isAvailable(agentId: string | null): Promise<boolean> {
    if (!agentId) return false;
    const agent = await this.app.repos.agents.get(agentId);
    if (!agent?.enabled) return false;
    const provider = await this.app.repos.providers.get(agent.providerId);
    return !!provider && this.health.availability(provider).available;
  }

  /** Moves the coordinator role away from unavailable agents. */
  async ensureCoordinators(): Promise<void> {
    const settings = await this.app.settings();
    for (const project of await this.app.repos.projects.list()) {
      if (project.status !== 'active') continue;
      if (await this.isAvailable(project.coordinatorAgentId)) continue;
      for (const candidate of settings.coordinatorPreference) {
        if (candidate === project.coordinatorAgentId) continue;
        if (await this.isAvailable(candidate)) {
          await this.switchCoordinator(project, candidate, 'transfer');
          break;
        }
      }
    }
  }

  /** Gives the role back to the preferred coordinator once it is available again. */
  async restorePreferred(): Promise<void> {
    for (const project of await this.app.repos.projects.list()) {
      const preferred = project.preferredCoordinatorId;
      if (!preferred || preferred === project.coordinatorAgentId || project.status !== 'active') continue;
      if (await this.isAvailable(preferred)) await this.switchCoordinator(project, preferred, 'restore');
    }
  }

  private async switchCoordinator(project: Project, toAgentId: string, kind: 'transfer' | 'restore'): Promise<void> {
    const from = project.coordinatorAgentId;
    await this.app.repos.projects.update(project.id, { coordinatorAgentId: toAgentId });
    const conversation = await this.coordinationConversation(project);
    const content =
      kind === 'transfer'
        ? `Coordenação do projeto "${project.name}" transferida de ${from ?? '—'} para ${toAgentId}: o coordenador anterior está indisponível.`
        : `${toAgentId} está disponível novamente e reassume a coordenação do projeto "${project.name}" (substituto: ${from ?? '—'}). Trabalho feito no período permanece registrado no histórico e nos checkpoints.`;
    await this.app.repos.conversations.addMessage({
      conversationId: conversation.id,
      fromAgentId: 'orchestrator',
      toAgentId: toAgentId,
      kind: kind === 'transfer' ? 'handoff' : 'handback',
      content,
      payload: { projectId: project.id, from, to: toAgentId },
    });
    await this.app.repos.audit.log({ actorType: 'system', actorId: 'coordinator-service', action: kind === 'transfer' ? 'coordinator.transferred' : 'coordinator.restored', entityType: 'project', entityId: project.id, details: { from, to: toAgentId } });
    this.app.bus.publish(kind === 'transfer' ? 'coordinator.changed' : 'coordinator.restored', { projectId: project.id, from, to: toAgentId });
  }

  private async coordinationConversation(project: Project) {
    const topic = `Coordenação: ${project.name}`;
    const existing = (await this.app.repos.conversations.list({ projectId: project.id, limit: 200 })).find((c) => c.topic === topic);
    return existing ?? this.app.repos.conversations.create({ projectId: project.id, topic, maxMessages: 10_000 });
  }
}
