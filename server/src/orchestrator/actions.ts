import type { App } from '../app.js';
import type { AgentTurnOutput } from '../domain/agent-output.js';
import type { Agent, Project, ResearchSource, Task, WaitingRef } from '../repositories/index.js';
import type { ConversationService } from '../messaging/conversation-service.js';
import type { MemoryService } from '../memory/memory-service.js';
import type { ResearchService } from '../research/research-service.js';
import { truncate } from '../lib/util.js';

export interface ApplyContext {
  task: Task;
  agent: Agent;
  project: Project;
  output: AgentTurnOutput;
  verifiedSources: ResearchSource[];
  isSimulated: boolean;
}

export interface ApplyResult {
  waitingOn: WaitingRef[];
  createdTasks: Task[];
  notes: string[];
}

const AGENT_ALIASES: Record<string, string> = { gpt: 'chatgpt', openai: 'chatgpt', 'chat-gpt': 'chatgpt', anthropic: 'claude', 'claude-code': 'claude', 'chatgpt-code': 'codex' };

/**
 * The orchestrator — not the agents — materializes agent actions (ADR-0006), so limits,
 * permissions and auditing apply in one place.
 */
export class ActionApplier {
  constructor(
    private readonly app: App,
    private readonly conversations: ConversationService,
    private readonly memory: MemoryService,
    private readonly research: ResearchService,
  ) {}

  async resolveAgentId(raw: string): Promise<string | null> {
    const id = raw.trim().toLowerCase();
    if (id === 'user' || id === 'usuario' || id === 'usuário') return 'user';
    const resolved = AGENT_ALIASES[id] ?? id;
    return (await this.app.repos.agents.get(resolved)) ? resolved : null;
  }

  async apply(ctx: ApplyContext): Promise<ApplyResult> {
    const { task, agent, project, output } = ctx;
    const settings = await this.app.settings();
    const conversation = await this.conversations.conversationFor(task);
    const waitingOn: WaitingRef[] = [];
    const createdTasks: Task[] = [];
    const notes: string[] = [];

    // 1. Messages to other agents
    for (const m of output.messages.slice(0, 10)) {
      if (!agent.permissions.canMessage) {
        notes.push('mensagens ignoradas: agente sem permissão de mensagens');
        break;
      }
      const to = await this.resolveAgentId(m.to);
      if (!to) {
        notes.push(`destinatário desconhecido: ${m.to}`);
        continue;
      }
      if (to === agent.id) continue;
      const r = await this.conversations.post({
        conversation,
        task,
        fromAgentId: agent.id,
        toAgentId: to,
        kind: m.kind,
        content: m.content,
        expectsReply: m.expects_reply && to !== 'user',
        isSimulated: ctx.isSimulated,
      });
      if (r.limited) notes.push(r.limited);
      if (r.replyTask) {
        createdTasks.push(r.replyTask);
        waitingOn.push({ kind: 'task', id: r.replyTask.id });
      }
    }

    // 2. Delegations (subtasks with dependencies)
    if (output.delegations.length > 0) {
      if (!agent.permissions.canDelegate) {
        notes.push('delegações ignoradas: agente sem permissão de delegar');
      } else if (task.depth + 1 > settings.limits.maxDelegationDepth) {
        notes.push(`delegações ignoradas: profundidade máxima (${settings.limits.maxDelegationDepth})`);
      } else {
        const existingChildren = (await this.app.repos.tasks.children(task.id)).filter((c) => c.kind !== 'reply' && c.kind !== 'review').length;
        const rootCount = (await this.app.repos.tasks.list({ rootId: task.rootId ?? task.id, limit: 500 })).length;
        const room = Math.max(0, Math.min(settings.limits.maxSubtasksPerTask - existingChildren, settings.limits.maxTasksPerRoot - rootCount));
        const accepted = output.delegations.slice(0, room);
        if (accepted.length < output.delegations.length) notes.push(`${output.delegations.length - accepted.length} delegação(ões) descartada(s) por limite`);
        const created: Task[] = [];
        for (const d of accepted) {
          const to = d.to === 'auto' ? null : await this.resolveAgentId(d.to);
          const hasDeps = d.depends_on.some((j) => j >= 0 && j < accepted.length);
          const sub = await this.app.repos.tasks.create({
            projectId: task.projectId,
            parentId: task.id,
            rootId: task.rootId ?? task.id,
            conversationId: conversation.id,
            title: truncate(d.title, 280),
            description: d.description,
            type: d.task_type,
            kind: 'work',
            status: hasDeps ? 'pending' : 'queued',
            priority: task.priority,
            origin: 'agent',
            originAgentId: agent.id,
            preferredAgentId: to && to !== 'user' ? to : null,
            acceptanceCriteria: d.acceptance_criteria,
            depth: task.depth + 1,
            requiresReview: settings.autoReview[d.task_type] ?? false,
            maxIterations: settings.limits.maxIterationsPerTask,
          });
          created.push(sub);
          await this.conversations.post({
            conversation,
            task,
            fromAgentId: agent.id,
            toAgentId: to && to !== 'user' ? to : null,
            kind: 'delegation',
            content: `Delegação: ${d.title}\n${truncate(d.description, 2000)}`,
            payload: { subtaskId: sub.id, taskType: d.task_type },
            isSimulated: ctx.isSimulated,
          });
          this.app.bus.publish('task.created', { taskId: sub.id, status: sub.status, type: sub.type, parentId: task.id });
          if (sub.status === 'queued') this.app.bus.publish('task.queued', { taskId: sub.id });
        }
        for (let i = 0; i < accepted.length; i++) {
          for (const j of accepted[i]!.depends_on) {
            if (j >= 0 && j < created.length && j !== i) await this.app.repos.tasks.addDependency(created[i]!.id, created[j]!.id);
          }
        }
        for (let i = 0; i < accepted.length; i++) if (accepted[i]!.wait_for_result) waitingOn.push({ kind: 'task', id: created[i]!.id });
        createdTasks.push(...created);
      }
    }

    // 3. Research findings → shared research memory (with verified provenance)
    for (const f of output.findings.slice(0, 20)) {
      await this.research.recordFinding({
        projectId: project.id,
        question: f.question,
        answer: f.answer,
        summary: f.summary,
        sources: f.sources.map((s) => ({ url: s.url, title: s.title })),
        confidence: f.confidence,
        agentId: agent.id,
        taskId: task.id,
        verifiedSources: ctx.verifiedSources,
        isSimulated: ctx.isSimulated,
      });
    }

    // 4. Project memory: decisions, issues, next steps
    for (const d of output.decisions.slice(0, 20)) {
      await this.memory.add({ projectId: project.id, kind: 'decision', title: truncate(d.title, 200), content: `${d.decision}${d.rationale ? `\n\nJustificativa: ${d.rationale}` : ''}`, sourceAgentId: agent.id, taskId: task.id, importance: 4 }, { type: 'agent', id: agent.id });
    }
    for (const i of output.issues.slice(0, 20)) {
      await this.memory.add({ projectId: project.id, kind: 'issue', title: truncate(i.title, 200), content: i.description, sourceAgentId: agent.id, taskId: task.id, importance: i.severity === 'high' ? 5 : i.severity === 'medium' ? 3 : 2, metadata: { severity: i.severity } }, { type: 'agent', id: agent.id });
    }
    if (output.next_steps.length > 0 && (task.parentId === null || task.kind === 'plan' || task.type === 'planning')) {
      await this.memory.replaceNextSteps(project.id, output.next_steps, agent.id, task.id);
    }
    if (notes.length > 0) {
      await this.app.repos.conversations.addMessage({ conversationId: conversation.id, taskId: task.id, fromAgentId: 'orchestrator', toAgentId: agent.id, kind: 'system', content: `Observações do orquestrador: ${notes.join('; ')}` });
    }
    return { waitingOn, createdTasks, notes };
  }
}
