import { z } from 'zod';
import { TASK_TYPES, type TaskType } from '../domain/types.js';
import type { App } from '../app.js';
import type { Project, Task } from '../repositories/index.js';
import { badRequest, conflict, notFound, slugify } from '../lib/util.js';

export const CreateTaskInput = z.object({
  title: z.string().trim().min(3).max(300),
  description: z.string().trim().min(1).max(50_000),
  type: z.enum([...TASK_TYPES, 'auto']).default('auto'),
  projectId: z.string().uuid().optional(),
  priority: z.number().int().min(0).max(100).default(50),
  preferredAgentId: z.string().min(1).max(64).optional(),
  requiresReview: z.boolean().default(false),
  decompose: z.boolean().default(false),
  acceptanceCriteria: z.array(z.string().max(1000)).max(30).default([]),
  maxCostUsd: z.number().positive().max(10_000).optional(),
});
export type CreateTaskInput = z.input<typeof CreateTaskInput>;

const TYPE_KEYWORDS: Array<[TaskType, RegExp]> = [
  ['code_review', /\b(revis(ar|e|ão)|review|auditar|audit)\b/i],
  ['research', /\b(pesquis\w*|research|investig\w*|compar(ar|e)|alternativ\w*|benchmark)\b/i],
  ['bugfix', /\b(bug|corrig\w*|fix|erro|falha|crash)\b/i],
  ['testing', /\b(test(e|es|ar|s)?|cobertura|coverage)\b/i],
  ['architecture', /\b(arquitetura|architecture|design de sistema)\b/i],
  ['planning', /\b(planej\w*|plan(o|ejamento)?|roadmap|dividir em)\b/i],
  ['documentation', /\b(document\w*|readme|docs?)\b/i],
  ['report', /\b(relat[óo]rio|report|resumo executivo)\b/i],
  ['analysis', /\b(anális\w*|analis\w*|analy[sz]\w*|avaliar)\b/i],
  ['implementation', /\b(implement\w*|desenvolv\w*|criar|construir|build|cod(ar|ificar))\b/i],
];

export function inferTaskType(title: string, description: string): TaskType {
  const text = `${title}\n${description}`;
  for (const [type, re] of TYPE_KEYWORDS) if (re.test(text)) return type;
  return 'general';
}

/** User-facing task lifecycle operations (creation, cancel, retry, transfer, resume). */
export class TaskService {
  constructor(private readonly app: App) {}

  async defaultProject(): Promise<Project> {
    const existing = await this.app.repos.projects.bySlug('geral');
    if (existing) return existing;
    return this.createProject({ name: 'Geral', description: 'Projeto padrão para tarefas sem projeto definido.' });
  }

  async createProject(input: { name: string; description?: string }, actor = 'system'): Promise<Project> {
    let slug = slugify(input.name);
    if (await this.app.repos.projects.bySlug(slug)) slug = `${slug}-${Date.now().toString(36)}`;
    const workspacePath = await this.app.workspace.ensureDir(slug);
    const settings = await this.app.settings();
    const preferred = settings.coordinatorPreference[0] ?? null;
    const project = await this.app.repos.projects.create({
      name: input.name,
      slug,
      description: input.description ?? '',
      workspacePath,
      coordinatorAgentId: preferred,
      preferredCoordinatorId: preferred,
    });
    await this.app.repos.audit.log({ actorType: actor === 'system' ? 'system' : 'user', actorId: actor, action: 'project.create', entityType: 'project', entityId: project.id, details: { name: project.name } });
    this.app.bus.publish('project.created', { projectId: project.id });
    return project;
  }

  async create(rawInput: CreateTaskInput, actor = 'user'): Promise<Task> {
    const input = CreateTaskInput.parse(rawInput);
    const project = input.projectId ? await this.app.repos.projects.get(input.projectId) : await this.defaultProject();
    if (!project) throw notFound('project');
    if (input.preferredAgentId && !(await this.app.repos.agents.get(input.preferredAgentId))) throw badRequest(`unknown agent ${input.preferredAgentId}`);

    const type: TaskType = input.type === 'auto' ? inferTaskType(input.title, input.description) : input.type;
    const conversation = await this.app.repos.conversations.create({
      projectId: project.id,
      topic: input.title,
      maxMessages: (await this.app.settings()).limits.maxMessagesPerConversation,
    });
    const task = await this.app.repos.tasks.create({
      projectId: project.id,
      conversationId: conversation.id,
      title: input.title,
      description: input.description,
      type: input.decompose ? 'planning' : type,
      kind: input.decompose ? 'plan' : 'work',
      priority: input.priority,
      origin: actor === 'system' ? 'system' : 'user',
      preferredAgentId: input.preferredAgentId ?? null,
      requiresReview: input.requiresReview,
      decompose: input.decompose,
      acceptanceCriteria: input.acceptanceCriteria,
      maxCostUsd: input.maxCostUsd ?? null,
      maxIterations: (await this.app.settings()).limits.maxIterationsPerTask,
    });
    await this.app.repos.conversations.addMessage({
      conversationId: conversation.id,
      taskId: task.id,
      fromAgentId: 'user',
      kind: 'user_request',
      content: `${input.title}\n\n${input.description}`,
      payload: { type: task.type, decompose: input.decompose, requiresReview: input.requiresReview, originalType: type },
    });
    await this.app.repos.audit.log({ actorType: 'user', actorId: actor, action: 'task.create', entityType: 'task', entityId: task.id, details: { title: task.title, type: task.type, preferredAgentId: task.preferredAgentId } });
    this.app.bus.publish('task.created', { taskId: task.id, status: task.status, type: task.type });
    this.app.bus.publish('task.queued', { taskId: task.id });
    return task;
  }

  async cancel(taskId: string, actor = 'user', reason = 'cancelled by user'): Promise<Task> {
    const task = await this.app.repos.tasks.get(taskId);
    if (!task) throw notFound('task');
    if (['completed', 'failed', 'cancelled'].includes(task.status)) throw conflict(`task already ${task.status}`);
    // Running tasks are aborted by the worker that holds the lease (it listens for this event).
    this.app.bus.publish('task.cancel_requested', { taskId, reason });
    const updated = await this.app.repos.tasks.update(taskId, { status: 'cancelled', completedAt: this.app.clock.now(), errorCategory: 'cancelled', errorMessage: reason, leaseOwner: null, leaseExpiresAt: null });
    for (const child of await this.app.repos.tasks.children(taskId)) {
      if (!['completed', 'failed', 'cancelled'].includes(child.status)) await this.cancel(child.id, actor, `parent ${taskId} cancelled`);
    }
    await this.app.repos.audit.log({ actorType: 'user', actorId: actor, action: 'task.cancel', entityType: 'task', entityId: taskId, details: { reason } });
    this.app.bus.publish('task.updated', { taskId, status: 'cancelled' });
    return updated;
  }

  /** Re-queues a failed/paused/interrupted task (optionally raising its budget). */
  async retry(taskId: string, actor = 'user', opts: { maxCostUsd?: number; resetAttempts?: boolean } = {}): Promise<Task> {
    const task = await this.app.repos.tasks.get(taskId);
    if (!task) throw notFound('task');
    if (!['failed', 'paused', 'interrupted', 'cancelled'].includes(task.status)) throw conflict(`cannot retry a task in status ${task.status}`);
    const updated = await this.app.repos.tasks.update(taskId, {
      status: 'queued',
      availableAt: this.app.clock.now(),
      errorCategory: null,
      errorMessage: null,
      completedAt: null,
      excludedAgents: [],
      ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
      ...(opts.resetAttempts ? { attempts: 0, iteration: 0 } : {}),
    });
    await this.app.repos.audit.log({ actorType: 'user', actorId: actor, action: 'task.retry', entityType: 'task', entityId: taskId, details: opts });
    this.app.bus.publish('task.updated', { taskId, status: 'queued' });
    this.app.bus.publish('task.queued', { taskId });
    return updated;
  }

  /** Manually transfers a task to another agent (UI "Transferir"). */
  async transfer(taskId: string, toAgentId: string, actor = 'user'): Promise<Task> {
    const task = await this.app.repos.tasks.get(taskId);
    if (!task) throw notFound('task');
    const agent = await this.app.repos.agents.get(toAgentId);
    if (!agent) throw badRequest(`unknown agent ${toAgentId}`);
    if (['completed', 'cancelled'].includes(task.status)) throw conflict(`task already ${task.status}`);
    if (task.status === 'running') {
      // The worker aborts the run, saves a checkpoint and re-queues; the preference makes the router pick the new agent.
      this.app.bus.publish('task.transfer_requested', { taskId, toAgentId });
    }
    const updated = await this.app.repos.tasks.update(taskId, {
      preferredAgentId: toAgentId,
      excludedAgents: task.excludedAgents.filter((a) => a !== toAgentId),
      ...(task.status !== 'running' ? { status: 'queued' as const, availableAt: this.app.clock.now() } : {}),
    });
    await this.app.repos.audit.log({ actorType: 'user', actorId: actor, action: 'task.transfer', entityType: 'task', entityId: taskId, details: { from: task.assignedAgentId, to: toAgentId } });
    this.app.bus.publish('task.updated', { taskId, status: updated.status, preferredAgentId: toAgentId });
    if (updated.status === 'queued') this.app.bus.publish('task.queued', { taskId });
    return updated;
  }
}
