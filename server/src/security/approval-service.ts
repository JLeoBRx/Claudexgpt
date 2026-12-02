import type { App } from '../app.js';
import type { Approval } from '../repositories/index.js';
import { conflict, notFound } from '../lib/util.js';

/**
 * Human confirmation for destructive actions. Approving creates a one-time grant bound to the exact
 * action (consumed by PolicyEngine on retry); the waiting task is re-queued either way so the agent
 * can proceed or choose an alternative.
 */
export class ApprovalService {
  constructor(private readonly app: App) {}

  async decide(id: string, decision: 'approved' | 'rejected', by: string, reason: string | null): Promise<Approval> {
    const existing = await this.app.repos.approvals.get(id);
    if (!existing) throw notFound('approval');
    const updated = await this.app.repos.approvals.decide(id, decision, by, reason);
    if (!updated) throw conflict(`approval already ${existing.status}`);
    await this.app.repos.audit.log({ actorType: 'user', actorId: by, action: `approval.${decision}`, entityType: 'approval', entityId: id, details: { taskId: updated.taskId, actionType: updated.actionType, summary: updated.summary, reason } });
    this.app.bus.publish('approval.decided', { approvalId: id, decision, taskId: updated.taskId });

    if (updated.taskId) {
      const task = await this.app.repos.tasks.get(updated.taskId);
      if (task?.conversationId) {
        await this.app.repos.conversations.addMessage({
          conversationId: task.conversationId,
          taskId: task.id,
          fromAgentId: 'user',
          toAgentId: updated.agentId,
          kind: 'system',
          content: decision === 'approved'
            ? `Aprovado por ${by}: "${updated.summary}". Você pode executar exatamente esta ação uma vez.`
            : `Rejeitado por ${by}: "${updated.summary}"${reason ? ` — motivo: ${reason}` : ''}. Não execute esta ação; siga uma alternativa ou conclua.`,
        });
      }
      if (task && (task.status === 'waiting_approval' || task.status === 'paused')) {
        const stillPending = (await this.app.repos.approvals.list('pending', 500)).some((a) => a.taskId === task.id);
        if (!stillPending) {
          const u = await this.app.repos.tasks.transition(task.id, ['waiting_approval', 'paused'], 'queued', { waitingOn: [], iteration: task.iteration + 1, availableAt: this.app.clock.now(), errorCategory: null, errorMessage: null });
          if (u) this.app.bus.publish('task.queued', { taskId: task.id });
        }
      }
    }
    return updated;
  }
}
