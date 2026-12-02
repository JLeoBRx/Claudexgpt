import type { App } from '../app.js';
import type { AgentTurnOutput } from '../domain/agent-output.js';
import { AGENT_OUTPUT_JSON_SCHEMA } from '../domain/agent-output.js';
import type { TaskType } from '../domain/types.js';
import type { Agent, Project, Provider, Task, WaitingRef } from '../repositories/index.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AgentRunResult, ClassifiedError, NormalizedEvent } from '../providers/types.js';
import type { ExecutionContext, TaskExecutor, AbortReason } from '../queue/worker.js';
import type { PolicyEngine } from '../security/policy-engine.js';
import type { ConversationService } from '../messaging/conversation-service.js';
import type { MemoryService } from '../memory/memory-service.js';
import type { ResearchService } from '../research/research-service.js';
import { WorkspaceService } from '../workspace/workspace-service.js';
import { ActionApplier } from './actions.js';
import { CheckpointService, RunTracker } from './checkpoints.js';
import { ContextBuilder } from './context-builder.js';
import type { CoordinatorService } from './coordinator.js';
import { decideFallback } from './fallback.js';
import type { HealthMonitor } from './health.js';
import type { Router } from './router.js';
import { buildToolkit } from './tools.js';
import { errorMessage, truncate } from '../lib/util.js';

const READ_ONLY_TYPES: ReadonlySet<TaskType> = new Set(['code_review', 'research', 'analysis', 'report', 'verification', 'planning', 'architecture']);
const TERMINAL = ['completed', 'failed', 'cancelled'];

export interface EngineDeps {
  registry: ProviderRegistry;
  health: HealthMonitor;
  router: Router;
  coordinator: CoordinatorService;
  policy: PolicyEngine;
  conversations: ConversationService;
  memory: MemoryService;
  research: ResearchService;
}

/**
 * Orchestration engine (TaskExecutor): routes, builds context, runs the provider adapter with
 * streaming events, saves checkpoints, applies agent actions and handles failures with
 * retry / fallback / pause — the full continuity loop of §5.
 */
export class Engine implements TaskExecutor {
  readonly checkpoints: CheckpointService;
  readonly context: ContextBuilder;
  readonly actions: ActionApplier;
  private lastHealthCheck = 0;

  constructor(
    private readonly app: App,
    private readonly deps: EngineDeps,
  ) {
    this.checkpoints = new CheckpointService(app);
    this.context = new ContextBuilder(app, deps.memory, deps.research);
    this.actions = new ActionApplier(app, deps.conversations, deps.memory, deps.research);
  }

  // ------------------------------------------------------------------ recovery & housekeeping
  async recoverOnStartup(workerId: string): Promise<void> {
    for (const t of await this.app.repos.tasks.runningOwnedBy(workerId)) await this.recoverInterrupted(t, 'reinício do worker');
    for (const t of await this.app.repos.tasks.expiredLeases()) await this.recoverInterrupted(t, 'lease expirado (worker interrompido)');
    await this.deps.health.checkAll().catch((err) => this.app.logger.warn({ err }, 'startup health check failed'));
    this.lastHealthCheck = Date.now();
  }

  async recoverInterrupted(task: Task, reason: string): Promise<void> {
    await this.app.repos.tasks.interruptRunningAttempts(task.id, reason);
    const project = task.projectId ? await this.app.repos.projects.get(task.projectId) : null;
    let seq: number | null = null;
    if (project) {
      const cp = await this.checkpoints.capture({ task, project, agentId: task.assignedAgentId ?? 'unknown', providerId: task.providerSession?.providerId ?? 'unknown', attemptId: null, reason: 'recovery', tracker: new RunTracker(), manifestBefore: null, summary: `Recuperação após interrupção: ${reason}` });
      seq = cp.seq;
    }
    const updated = await this.app.repos.tasks.transition(task.id, ['running'], 'queued', {
      leaseOwner: null,
      leaseExpiresAt: null,
      availableAt: this.app.clock.now(),
      errorCategory: 'cancelled',
      errorMessage: `interrompida: ${reason}`,
    });
    if (!updated) return;
    await this.app.repos.audit.log({ actorType: 'system', actorId: 'engine', action: 'task.recovered', entityType: 'task', entityId: task.id, details: { reason, checkpointSeq: seq } });
    if (task.conversationId) {
      await this.app.repos.conversations.addMessage({ conversationId: task.conversationId, taskId: task.id, fromAgentId: 'orchestrator', kind: 'system', content: `Tarefa recuperada após interrupção (${reason}). Continuará a partir do checkpoint #${seq ?? '—'}.` });
    }
    this.app.bus.publish('task.updated', { taskId: task.id, status: 'queued', recovered: true });
    this.app.bus.publish('task.queued', { taskId: task.id });
  }

  async maintenance(): Promise<void> {
    const now = this.app.clock.now();
    for (const t of await this.app.repos.tasks.expiredLeases()) await this.recoverInterrupted(t, 'lease expirado (worker interrompido)');
    const recovered = await this.deps.health.recover(now);
    if (recovered.length > 0) await this.deps.coordinator.restorePreferred();
    await this.wakeInterrupted();
    await this.promoteDependencies();
    await this.wakeWaitersSafetyNet();
    await this.deps.coordinator.ensureCoordinators();
    await this.app.repos.research.markExpiredStale();
    await this.app.repos.approvals.expireOlderThan(48);
    if (Date.now() - this.lastHealthCheck > 10 * 60_000) {
      this.lastHealthCheck = Date.now();
      await this.deps.health.checkAll().catch(() => {});
    }
  }

  /** Interrupted tasks (no agent was available) go back to the queue once their wait is over. */
  private async wakeInterrupted(): Promise<void> {
    const now = this.app.clock.now();
    for (const t of await this.app.repos.tasks.list({ status: 'interrupted', limit: 200 })) {
      if (t.availableAt.getTime() <= now.getTime()) {
        const u = await this.app.repos.tasks.transition(t.id, ['interrupted'], 'queued', { availableAt: now, excludedAgents: [] });
        if (u) this.app.bus.publish('task.queued', { taskId: t.id });
      }
    }
  }

  private async promoteDependencies(): Promise<void> {
    for (const t of await this.app.repos.tasks.readyPending()) {
      const u = await this.app.repos.tasks.transition(t.id, ['pending'], 'queued', { availableAt: this.app.clock.now() });
      if (u) this.app.bus.publish('task.queued', { taskId: t.id });
    }
    for (const t of await this.app.repos.tasks.blockedByFailure()) {
      const u = await this.app.repos.tasks.transition(t.id, ['pending'], 'failed', { errorCategory: 'task_failure', errorMessage: 'uma dependência falhou ou foi cancelada', completedAt: this.app.clock.now() });
      if (u) await this.onTerminal(u);
    }
  }

  private async wakeWaitersSafetyNet(): Promise<void> {
    for (const w of await this.app.repos.tasks.list({ status: 'waiting', limit: 200 })) await this.maybeWake(w);
  }

  private async maybeWake(waiter: Task): Promise<void> {
    if (waiter.status !== 'waiting' || waiter.waitingOn.length === 0) return;
    for (const ref of waiter.waitingOn) {
      if (ref.kind === 'task') {
        const t = await this.app.repos.tasks.get(ref.id);
        if (t && !TERMINAL.includes(t.status)) return;
        // A finished review of this task is resolved by its verdict, never by a plain wake-up
        // (the maintenance sweep and onTerminal may race; transitions are conditional, so the first wins).
        if (t && t.kind === 'review' && t.reviewOfTaskId === waiter.id) {
          await this.applyReviewVerdict(t);
          return;
        }
      }
    }
    const u = await this.app.repos.tasks.transition(waiter.id, ['waiting'], 'queued', { waitingOn: [], iteration: waiter.iteration + 1, availableAt: this.app.clock.now() });
    if (u) {
      this.app.bus.publish('task.updated', { taskId: u.id, status: 'queued', woke: true });
      this.app.bus.publish('task.queued', { taskId: u.id });
    }
  }

  /** Propagates a terminal task: review verdicts, dependents, waiters, conversation closing. */
  async onTerminal(task: Task): Promise<void> {
    if (task.kind === 'review' && task.reviewOfTaskId) await this.applyReviewVerdict(task);
    await this.promoteDependencies();
    const waiters = await this.app.pool.query<{ id: string }>(`SELECT id FROM tasks WHERE status = 'waiting' AND waiting_on @> $1::jsonb`, [JSON.stringify([{ id: task.id }])]);
    for (const row of waiters.rows) {
      const w = await this.app.repos.tasks.get(row.id);
      if (w) await this.maybeWake(w);
    }
    if (task.parentId === null && task.conversationId && task.status === 'completed') {
      await this.app.repos.conversations.close(task.conversationId, 'tarefa principal concluída');
    }
    this.app.bus.publish('task.updated', { taskId: task.id, status: task.status });
  }

  private async applyReviewVerdict(review: Task): Promise<void> {
    const reviewed = review.reviewOfTaskId ? await this.app.repos.tasks.get(review.reviewOfTaskId) : null;
    if (!reviewed || reviewed.status !== 'waiting') return;
    const settings = await this.app.settings();
    const verdict = (review.resultData as AgentTurnOutput | null)?.review ?? null;
    const now = this.app.clock.now();
    if (review.status !== 'completed' || !verdict) {
      await this.app.repos.tasks.transition(reviewed.id, ['waiting'], 'paused', { waitingOn: [], errorCategory: 'task_failure', errorMessage: 'revisão não concluída — decisão humana necessária' });
      return;
    }
    if (verdict.verdict === 'approved') {
      const u = await this.app.repos.tasks.transition(reviewed.id, ['waiting'], 'completed', { waitingOn: [], completedAt: now });
      if (u) await this.onTerminal(u);
      return;
    }
    if (reviewed.reviewCycle + 1 > settings.limits.maxReviewCycles) {
      await this.app.repos.tasks.transition(reviewed.id, ['waiting'], 'paused', { waitingOn: [], errorCategory: 'task_failure', errorMessage: `ciclos de revisão esgotados (${settings.limits.maxReviewCycles}); último veredito: ${verdict.verdict}` });
      return;
    }
    const u = await this.app.repos.tasks.transition(reviewed.id, ['waiting'], 'queued', {
      waitingOn: [],
      reviewCycle: reviewed.reviewCycle + 1,
      iteration: reviewed.iteration + 1,
      kind: 'fix',
      preferredAgentId: reviewed.assignedAgentId,
      availableAt: now,
    });
    if (u) this.app.bus.publish('task.queued', { taskId: u.id });
  }

  // ------------------------------------------------------------------ execution
  async execute(claimed: Task, ctx: ExecutionContext): Promise<void> {
    const task = claimed;
    const project = task.projectId ? await this.app.repos.projects.get(task.projectId) : await this.app.tasks.defaultProject();
    if (!project) {
      await this.finishTask(task, 'failed', { errorCategory: 'invalid_request', errorMessage: 'projeto inexistente' });
      return;
    }
    if (task.maxCostUsd !== null && task.costUsd >= task.maxCostUsd) {
      await this.pauseTask(task, 'budget_exceeded', `orçamento da tarefa atingido (US$ ${task.costUsd.toFixed(4)} de ${task.maxCostUsd})`);
      return;
    }
    // Continuations are bounded by maxIterations; failures by maxAttempts (see decideFallback).
    const pendingHandoff = await this.app.repos.checkpoints.pendingHandoff(task.id);
    const decision = await this.deps.router.select(task, project, { handoffFrom: pendingHandoff?.fromAgentId ?? null });
    await this.app.repos.tasks.saveRoutingDecision({ taskId: task.id, attemptNo: task.attempts, chosenAgentId: decision.agent?.id ?? null, candidates: decision.candidates, reason: decision.reason });
    if (!decision.agent || !decision.provider) {
      await this.waitForAvailability(task, decision.nextAvailableAt, decision.reason);
      return;
    }
    const agent = decision.agent;
    const provider = decision.provider;
    const mode: 'read_only' | 'workspace_write' = task.kind === 'review' || (READ_ONLY_TYPES.has(task.type) && task.kind !== 'fix') ? 'read_only' : 'workspace_write';

    let releaseLock: (() => Promise<void>) | null = null;
    if (mode === 'workspace_write') {
      releaseLock = await this.acquireWorkspaceLock(project.id);
      if (!releaseLock) {
        // Another agent is writing in this workspace: try again shortly without spending an attempt.
        await this.app.repos.tasks.transition(task.id, ['running'], 'queued', { attempts: Math.max(0, task.attempts - 1), availableAt: new Date(this.app.clock.now().getTime() + 3000), leaseOwner: null, leaseExpiresAt: null });
        return;
      }
    }
    try {
      await this.runAttempt(task, project, agent, provider, mode, decision, ctx);
    } finally {
      if (releaseLock) await releaseLock();
    }
  }

  private async runAttempt(task: Task, project: Project, agent: Agent, provider: Provider, mode: 'read_only' | 'workspace_write', decision: Awaited<ReturnType<Router['select']>>, ctx: ExecutionContext): Promise<void> {
    const attempt = await this.app.repos.tasks.createAttempt({ taskId: task.id, attemptNo: task.attempts, agentId: agent.id, providerId: provider.id, model: agent.model, workerId: ctx.workerId, isSimulated: provider.isSimulated, routing: { reason: decision.reason, candidates: decision.candidates } });
    const handoff = await this.app.repos.checkpoints.pendingHandoff(task.id);
    if (handoff) {
      await this.app.repos.checkpoints.acceptHandoff(handoff.id, agent.id);
      this.app.bus.publish('handoff.accepted', { taskId: task.id, handoffId: handoff.id, toAgentId: agent.id });
    }
    const running = await this.app.repos.tasks.update(task.id, { assignedAgentId: agent.id });
    this.app.bus.publish('task.updated', { taskId: task.id, status: 'running', agentId: agent.id, attempt: task.attempts });

    const built = await this.context.build(running, agent, project, { providerId: provider.id, handoff });
    const tracker = new RunTracker();
    const manifestBefore = await this.app.workspace.manifest(project.workspacePath);
    let chain: Promise<unknown> = Promise.resolve();
    const enqueue = (fn: () => Promise<unknown>) => {
      chain = chain.then(fn).catch((err) => this.app.logger.warn({ err, taskId: task.id }, 'event persistence failed'));
    };
    const onEvent = (e: NormalizedEvent) => {
      tracker.observe(e);
      enqueue(() => this.persistEvent(task, attempt.id, agent.id, e));
      if (e.type === 'rate_limit') enqueue(() => this.deps.health.recordRateLimit(provider.id, e.info));
      const dueByTodo = e.type === 'todo' && Date.now() - tracker.lastCheckpointAt > 30_000;
      if (tracker.eventsSinceCheckpoint >= 40 || dueByTodo) {
        tracker.eventsSinceCheckpoint = 0;
        enqueue(() => this.checkpoints.capture({ task: running, project, agentId: agent.id, providerId: provider.id, attemptId: attempt.id, reason: 'progress', tracker, manifestBefore }));
      }
    };

    const adapter = this.deps.registry.get(provider);
    const policyCtx = { agent, task: running, project, mode };
    let result: AgentRunResult;
    try {
      result = await adapter.run({
        taskId: task.id,
        attemptId: attempt.id,
        agent,
        provider,
        model: agent.model,
        systemPrompt: built.systemPrompt,
        prompt: built.prompt,
        workspaceDir: project.workspacePath,
        outputSchema: AGENT_OUTPUT_JSON_SCHEMA,
        mode,
        limits: {
          maxTurns: agent.limits.maxTurns,
          maxCostUsd: remainingBudget(running, agent),
          timeoutMs: Math.min(agent.limits.timeoutMs, this.app.config.env.AICC_TASK_TIMEOUT_MS),
        },
        resumeSessionId: built.resumeSessionId,
        tools: buildToolkit(this.app, this.deps.memory, this.deps.research, { agent, task: running, project, providerKind: provider.kind, mode }),
        policy: this.deps.policy.gate(policyCtx),
        signal: ctx.signal,
        onEvent,
      });
    } catch (err) {
      // Adapters should not throw; treat it as an unknown provider failure.
      result = { ok: false, output: null, outputValid: false, rawText: '', sessionId: tracker.sessionId, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, costSource: 'unknown' }, rateLimit: null, error: { category: 'unknown', message: this.app.redactor.redactString(errorMessage(err)), retryable: true, fallback: true, needsHuman: false, providerState: 'degraded', source: 'internal' }, numTurns: null, verifiedSources: [], isSimulated: provider.isSimulated };
    }
    await chain;
    if (result.sessionId) tracker.sessionId = result.sessionId;

    // Files changed by the agent's own tools → shared artifacts + audit trail.
    const manifestAfter = await this.app.workspace.manifest(project.workspacePath);
    const diff = WorkspaceService.diff(manifestBefore, manifestAfter);
    await this.app.workspace.recordChanges(project, diff, manifestAfter, { agentId: agent.id, taskId: task.id });

    const cost = await this.recordUsage(task, attempt.id, agent, provider, result);
    if (result.rateLimit) await this.deps.health.recordRateLimit(provider.id, result.rateLimit);

    const abort = ctx.signal.aborted ? ((ctx.signal.reason as AbortReason | undefined) ?? { kind: 'cancelled' }) : null;
    if (abort && (result.error?.category === 'cancelled' || !result.ok)) {
      await this.handleAbort(running, project, agent, provider, attempt.id, abort, tracker, manifestBefore, result, cost);
      return;
    }

    if (result.ok && result.output) {
      await this.app.repos.tasks.finishAttempt(attempt.id, { status: 'succeeded', outcome: result.output.status, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, costUsd: cost.costUsd, costSource: cost.costSource, providerSessionId: result.sessionId });
      await this.deps.health.recordSuccess(provider.id);
      await this.handleSuccess(running, project, agent, provider, attempt.id, result, result.output, tracker, manifestBefore);
      return;
    }
    const error = result.error ?? { category: 'unknown', message: 'resultado vazio do provedor', retryable: true, fallback: true, needsHuman: false, providerState: 'degraded', source: 'internal' as const };
    await this.app.repos.tasks.finishAttempt(attempt.id, { status: 'failed', errorCategory: error.category, errorMessage: this.app.redactor.redactString(error.message).slice(0, 2000), retryable: error.retryable, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, costUsd: cost.costUsd, costSource: cost.costSource, providerSessionId: result.sessionId });
    await this.handleFailure(running, project, agent, provider, attempt.id, error, tracker, manifestBefore, result);
  }

  private async handleSuccess(task: Task, project: Project, agent: Agent, provider: Provider, attemptId: string, result: AgentRunResult, output: AgentTurnOutput, tracker: RunTracker, manifestBefore: Record<string, string>): Promise<void> {
    const applied = await this.actions.apply({ task, agent, project, output, verifiedSources: result.verifiedSources, isSimulated: result.isSimulated });
    const session = result.sessionId ? { providerId: provider.id, agentId: agent.id, sessionId: result.sessionId } : task.providerSession;
    const conversation = await this.deps.conversations.conversationFor(task);
    const now = this.app.clock.now();
    const base = { result: output.result || output.summary, resultData: output, providerSession: session, leaseOwner: null, leaseExpiresAt: null, errorCategory: null, errorMessage: null };

    // Share the outcome in the conversation (replies go back to whoever asked).
    if (task.kind === 'reply' && task.originMessageId) {
      const origin = await this.app.repos.conversations.getMessage(task.originMessageId);
      await this.deps.conversations.post({ conversation, task, fromAgentId: agent.id, toAgentId: origin?.fromAgentId ?? task.originAgentId, kind: 'answer', content: output.result || output.summary, inReplyTo: task.originMessageId, isSimulated: result.isSimulated });
    } else if (output.status === 'completed' || output.status === 'failed') {
      await this.deps.conversations.post({ conversation, task, fromAgentId: agent.id, toAgentId: task.originAgentId ?? 'user', kind: output.status === 'failed' ? 'error_report' : task.kind === 'review' ? 'review' : 'result', content: truncate(`${output.summary}\n\n${output.result}`.trim(), 8000), isSimulated: result.isSimulated });
    }

    let status = output.status;
    if (status === 'needs_input' && applied.waitingOn.length === 0) status = 'in_progress';
    if (status === 'completed' && applied.waitingOn.length > 0) status = 'needs_input';

    if (status === 'completed') {
      await this.checkpoints.capture({ task, project, agentId: agent.id, providerId: provider.id, attemptId, reason: 'completion', tracker, manifestBefore, output });
      if (task.requiresReview && task.kind !== 'review') {
        const review = await this.createReview(task, project, agent, conversation.id);
        await this.app.repos.tasks.transition(task.id, ['running'], 'waiting', { ...base, waitingOn: [{ kind: 'task', id: review.id }] });
        this.app.bus.publish('task.updated', { taskId: task.id, status: 'waiting', reviewTaskId: review.id });
        return;
      }
      const done = await this.app.repos.tasks.transition(task.id, ['running'], 'completed', { ...base, completedAt: now });
      if (done) await this.onTerminal(done);
      return;
    }
    if (status === 'needs_input') {
      await this.checkpoints.capture({ task, project, agentId: agent.id, providerId: provider.id, attemptId, reason: 'turn_end', tracker, manifestBefore, output });
      await this.app.repos.tasks.transition(task.id, ['running'], 'waiting', { ...base, waitingOn: applied.waitingOn });
      this.app.bus.publish('task.updated', { taskId: task.id, status: 'waiting', waitingOn: applied.waitingOn.length });
      return;
    }
    if (status === 'in_progress') {
      await this.checkpoints.capture({ task, project, agentId: agent.id, providerId: provider.id, attemptId, reason: 'turn_end', tracker, manifestBefore, output });
      if (task.iteration + 1 >= task.maxIterations) {
        await this.app.repos.tasks.transition(task.id, ['running'], 'paused', { ...base, errorCategory: 'budget_exceeded', errorMessage: `limite de iterações atingido (${task.maxIterations}) — decisão humana necessária` });
        this.app.bus.publish('task.updated', { taskId: task.id, status: 'paused' });
        return;
      }
      const u = await this.app.repos.tasks.transition(task.id, ['running'], 'queued', { ...base, iteration: task.iteration + 1, availableAt: new Date(now.getTime() + 1000) });
      if (u) this.app.bus.publish('task.queued', { taskId: task.id });
      return;
    }
    if (status === 'blocked') {
      await this.checkpoints.capture({ task, project, agentId: agent.id, providerId: provider.id, attemptId, reason: 'turn_end', tracker, manifestBefore, output });
      const pending = (await this.app.repos.approvals.list('pending', 500)).filter((a) => a.taskId === task.id);
      const target = pending.length > 0 ? 'waiting_approval' : 'paused';
      await this.app.repos.tasks.transition(task.id, ['running'], target, { ...base, waitingOn: pending.map((a) => ({ kind: 'approval' as const, id: a.id })), errorMessage: output.summary || 'agente bloqueado: precisa de decisão humana' });
      await this.deps.conversations.post({ conversation, task, fromAgentId: agent.id, toAgentId: 'user', kind: 'question', content: `Bloqueado: ${output.summary}\n${output.result}`.slice(0, 4000), isSimulated: result.isSimulated });
      this.app.bus.publish('task.updated', { taskId: task.id, status: target });
      return;
    }
    // failed (task-level failure, not the provider)
    await this.checkpoints.capture({ task, project, agentId: agent.id, providerId: provider.id, attemptId, reason: 'turn_end', tracker, manifestBefore, output });
    const failed = await this.app.repos.tasks.transition(task.id, ['running'], 'failed', { ...base, errorCategory: 'task_failure', errorMessage: output.summary.slice(0, 2000), completedAt: now });
    if (failed) await this.onTerminal(failed);
  }

  private async createReview(task: Task, project: Project, author: Agent, conversationId: string): Promise<Task> {
    const settings = await this.app.settings();
    const isCode = ['implementation', 'bugfix', 'testing', 'code_review'].includes(task.type);
    const preferred = (settings.typePreferences[isCode ? 'code_review' : 'verification'] ?? []).find((a) => a !== author.id) ?? null;
    const review = await this.app.repos.tasks.create({
      projectId: project.id,
      parentId: task.id,
      rootId: task.rootId ?? task.id,
      conversationId,
      title: `Revisão: ${truncate(task.title, 200)}`,
      description: `Revise o trabalho do agente ${author.id} na tarefa "${task.title}". Verifique correção, segurança, testes e aderência aos critérios de aceitação. Não altere arquivos.`,
      type: isCode ? 'code_review' : 'verification',
      kind: 'review',
      priority: task.priority,
      origin: 'system',
      originAgentId: author.id,
      reviewOfTaskId: task.id,
      preferredAgentId: preferred,
      depth: task.depth + 1,
      maxIterations: 3,
    });
    await this.app.repos.conversations.addMessage({ conversationId, taskId: task.id, fromAgentId: 'orchestrator', toAgentId: preferred, kind: 'review_request', content: `Validação solicitada para "${task.title}" (autor: ${author.id}).`, payload: { reviewTaskId: review.id } });
    this.app.bus.publish('task.created', { taskId: review.id, status: review.status, type: review.type, kind: 'review' });
    this.app.bus.publish('task.queued', { taskId: review.id });
    return review;
  }

  private async handleFailure(task: Task, project: Project, agent: Agent, provider: Provider, attemptId: string, error: ClassifiedError, tracker: RunTracker, manifestBefore: Record<string, string>, result: AgentRunResult): Promise<void> {
    const now = this.app.clock.now();
    const updatedProvider = await this.deps.health.recordFailure({ providerId: provider.id, agentId: agent.id, taskId: task.id, attemptId, isSimulated: provider.isSimulated }, error);
    const cp = await this.checkpoints.capture({ task, project, agentId: agent.id, providerId: provider.id, attemptId, reason: 'interruption', tracker, manifestBefore, summary: `Interrompido por ${error.category}: ${truncate(error.message, 500)}` });
    // OpenAI response chains with pending tool calls cannot be resumed; Claude/Codex sessions can.
    const session = provider.kind === 'openai_api' ? null : result.sessionId ? { providerId: provider.id, agentId: agent.id, sessionId: result.sessionId } : task.providerSession;
    const failedAttempts = (await this.app.repos.tasks.attempts(task.id)).filter((a) => a.status === 'failed');
    const attemptsOnAgent = failedAttempts.filter((a) => a.agentId === agent.id).length;
    const settings = await this.app.settings();
    const decision = decideFallback({ task, agentId: agent.id, error, attemptsOnAgent, failedAttempts: failedAttempts.length, maxRetriesPerProvider: settings.limits.maxRetriesPerProvider, maxInlineWaitMs: this.app.config.env.AICC_MAX_INLINE_RETRY_WAIT_MS, now });
    const conversation = await this.deps.conversations.conversationFor(task);
    const common = { leaseOwner: null, leaseExpiresAt: null, providerSession: session, errorCategory: error.category, errorMessage: this.app.redactor.redactString(error.message).slice(0, 2000) };
    await this.app.repos.tasks.appendEvent({ taskId: task.id, attemptId, agentId: agent.id, type: 'decision', summary: `${error.category} → ${decision.action}: ${decision.reason}`, data: { category: error.category, action: decision.action, retryable: error.retryable, fallback: error.fallback, resetsAt: error.resetsAt?.toISOString() ?? null, retryAfterMs: error.retryAfterMs ?? null } });

    if (updatedProvider && ['usage_limited', 'rate_limited', 'unavailable', 'auth_error', 'quota_exhausted'].includes(updatedProvider.healthState)) {
      await this.deps.coordinator.ensureCoordinators();
    }

    switch (decision.action) {
      case 'retry_same': {
        // Never come back before the provider's own cooldown ends (otherwise the router would switch agents needlessly).
        const providerReady = updatedProvider?.availableAt ? updatedProvider.availableAt.getTime() + 100 : 0;
        const retryAt = new Date(Math.max(now.getTime() + decision.delayMs, providerReady));
        const u = await this.app.repos.tasks.transition(task.id, ['running'], 'queued', { ...common, availableAt: retryAt });
        if (u) this.app.bus.publish('task.updated', { taskId: task.id, status: 'queued', retryInMs: decision.delayMs });
        return;
      }
      case 'fallback': {
        const excluded = [...new Set([...task.excludedAgents, agent.id])];
        const handoff = await this.app.repos.checkpoints.addHandoff({ taskId: task.id, fromAgentId: agent.id, toAgentId: null, reasonCategory: error.category, reason: decision.reason, checkpointId: cp.id, contextSummary: `Concluído: ${cp.completedSteps.length} passo(s); restante: ${cp.remainingSteps.length}; arquivos: ${cp.filesChanged.length}` });
        await this.deps.conversations.post({
          conversation,
          task,
          fromAgentId: 'orchestrator',
          toAgentId: null,
          kind: 'handoff',
          content: `${agent.name} foi interrompido (${error.category}${error.resetsAt ? `, disponível novamente em ${error.resetsAt.toISOString()}` : ''}). Estado salvo no checkpoint #${cp.seq}: ${cp.completedSteps.length} passo(s) concluído(s), ${cp.remainingSteps.length} restante(s). A tarefa será transferida para o próximo agente disponível.`,
          payload: { handoffId: handoff.id, checkpointId: cp.id, category: error.category, from: agent.id },
        });
        await this.app.repos.audit.log({ actorType: 'system', actorId: 'engine', action: 'task.handoff', entityType: 'task', entityId: task.id, details: { from: agent.id, category: error.category, checkpointSeq: cp.seq, reason: decision.reason } });
        this.app.bus.publish('handoff.created', { taskId: task.id, handoffId: handoff.id, from: agent.id, category: error.category });
        const u = await this.app.repos.tasks.transition(task.id, ['running'], 'queued', { ...common, providerSession: task.providerSession, excludedAgents: excluded, availableAt: now });
        if (u) this.app.bus.publish('task.queued', { taskId: task.id });
        return;
      }
      case 'pause': {
        await this.app.repos.tasks.transition(task.id, ['running'], 'paused', common);
        this.app.bus.publish('task.updated', { taskId: task.id, status: 'paused', reason: decision.reason });
        return;
      }
      case 'fail': {
        const failed = await this.app.repos.tasks.transition(task.id, ['running'], 'failed', { ...common, errorMessage: decision.reason, completedAt: now });
        if (failed) await this.onTerminal(failed);
      }
    }
  }

  private async handleAbort(task: Task, project: Project, agent: Agent, provider: Provider, attemptId: string, abort: AbortReason, tracker: RunTracker, manifestBefore: Record<string, string>, result: AgentRunResult, cost: { costUsd: number; costSource: string }): Promise<void> {
    await this.app.repos.tasks.finishAttempt(attemptId, { status: 'interrupted', errorCategory: 'cancelled', errorMessage: `abortado: ${abort.kind}`, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, costUsd: cost.costUsd, costSource: cost.costSource, providerSessionId: result.sessionId });
    if (abort.kind === 'lease_lost') return;
    const reason = abort.kind === 'transfer' ? 'handoff' : abort.kind === 'shutdown' ? 'shutdown' : 'interruption';
    const cp = await this.checkpoints.capture({ task, project, agentId: agent.id, providerId: provider.id, attemptId, reason, tracker, manifestBefore, summary: `Execução abortada (${abort.kind})` });
    const session = result.sessionId && provider.kind !== 'openai_api' ? { providerId: provider.id, agentId: agent.id, sessionId: result.sessionId } : task.providerSession;
    if (abort.kind === 'transfer') {
      await this.app.repos.checkpoints.addHandoff({ taskId: task.id, fromAgentId: agent.id, toAgentId: abort.toAgentId ?? null, reasonCategory: 'manual_transfer', reason: 'transferência solicitada pelo usuário', checkpointId: cp.id, contextSummary: `${cp.completedSteps.length} passo(s) concluído(s)` });
      const u = await this.app.repos.tasks.transition(task.id, ['running'], 'queued', { leaseOwner: null, leaseExpiresAt: null, providerSession: session, availableAt: this.app.clock.now() });
      if (u) this.app.bus.publish('task.queued', { taskId: task.id });
      return;
    }
    if (abort.kind === 'shutdown') {
      await this.app.repos.tasks.transition(task.id, ['running'], 'queued', { leaseOwner: null, leaseExpiresAt: null, providerSession: session, availableAt: this.app.clock.now(), errorCategory: 'cancelled', errorMessage: 'interrompida pelo desligamento do worker' });
      return;
    }
    // cancelled by the user: TaskService already marked it; keep only the checkpoint.
  }

  private async waitForAvailability(task: Task, nextAvailableAt: Date | null, reason: string): Promise<void> {
    const now = this.app.clock.now();
    const until = nextAvailableAt && nextAvailableAt > now ? nextAvailableAt : new Date(now.getTime() + 60_000);
    // Attempts spent while nobody was available do not count against the task.
    const u = await this.app.repos.tasks.transition(task.id, ['running'], 'interrupted', { leaseOwner: null, leaseExpiresAt: null, attempts: Math.max(0, task.attempts - 1), availableAt: until, errorCategory: 'unknown', errorMessage: `aguardando agente disponível: ${reason}`.slice(0, 1000) });
    if (u) this.app.bus.publish('task.updated', { taskId: task.id, status: 'interrupted', availableAt: until.toISOString() });
  }

  private async pauseTask(task: Task, category: 'budget_exceeded', message: string): Promise<void> {
    await this.app.repos.tasks.transition(task.id, ['running'], 'paused', { leaseOwner: null, leaseExpiresAt: null, attempts: Math.max(0, task.attempts - 1), errorCategory: category, errorMessage: message });
    this.app.bus.publish('task.updated', { taskId: task.id, status: 'paused', reason: message });
  }

  private async finishTask(task: Task, status: 'failed', patch: { errorCategory: string; errorMessage: string }): Promise<void> {
    const u = await this.app.repos.tasks.transition(task.id, ['running'], status, { leaseOwner: null, leaseExpiresAt: null, completedAt: this.app.clock.now(), errorCategory: patch.errorCategory as Task['errorCategory'], errorMessage: patch.errorMessage });
    if (u) await this.onTerminal(u);
  }

  private async persistEvent(task: Task, attemptId: string, agentId: string, e: NormalizedEvent): Promise<void> {
    const summary = this.app.redactor.redactString(summarizeEvent(e)).slice(0, 500);
    const data = this.app.redactor.redact(compactEvent(e));
    await this.app.repos.tasks.appendEvent({ taskId: task.id, attemptId, agentId, type: e.type, summary, data });
    this.app.bus.publish('task.event', { taskId: task.id, agentId, type: e.type, summary });
  }

  private async recordUsage(task: Task, attemptId: string, agent: Agent, provider: Provider, result: AgentRunResult): Promise<{ costUsd: number; costSource: string }> {
    let costUsd = result.usage.costUsd;
    let costSource: string = result.usage.costSource;
    if (costUsd === 0 && (result.usage.inputTokens > 0 || result.usage.outputTokens > 0) && costSource === 'unknown') {
      const pricing = await this.app.repos.settings.get<Record<string, { inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number }>>('pricing', {});
      const model = agent.model ?? (provider.kind === 'openai_api' ? this.app.config.env.OPENAI_MODEL : provider.kind === 'codex_cli' ? this.app.config.env.CODEX_MODEL : this.app.config.env.CLAUDE_MODEL) ?? '';
      const price = pricing[model];
      if (price) {
        const uncached = Math.max(0, result.usage.inputTokens - result.usage.cachedInputTokens);
        costUsd = (uncached * price.inputPerMTok + result.usage.cachedInputTokens * (price.cachedInputPerMTok ?? price.inputPerMTok) + result.usage.outputTokens * price.outputPerMTok) / 1_000_000;
        costSource = 'estimated';
      }
    }
    if (result.usage.inputTokens + result.usage.outputTokens > 0 || costUsd > 0) {
      await this.app.repos.providers.recordUsage({ providerId: provider.id, agentId: agent.id, taskId: task.id, attemptId, model: agent.model, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cachedInputTokens: result.usage.cachedInputTokens, costUsd, costSource, isSimulated: result.isSimulated });
    }
    // Subscription usage is not billed per call: it does not consume the task's USD budget.
    const billable = costSource === 'subscription_included' ? 0 : costUsd;
    await this.app.repos.tasks.addCost(task.id, billable);
    if (task.conversationId) await this.app.repos.conversations.addCost(task.conversationId, billable);
    return { costUsd, costSource };
  }

  private async acquireWorkspaceLock(projectId: string): Promise<(() => Promise<void>) | null> {
    const client = await this.app.pool.connect();
    try {
      const res = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [`aicc-ws:${projectId}`]);
      if (!res.rows[0]?.ok) {
        client.release();
        return null;
      }
    } catch (err) {
      client.release();
      throw err;
    }
    return async () => {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`aicc-ws:${projectId}`]).catch(() => {});
      client.release();
    };
  }
}

function remainingBudget(task: Task, agent: Agent): number | null {
  const caps = [agent.limits.maxCostPerTaskUsd, task.maxCostUsd !== null ? task.maxCostUsd - task.costUsd : null].filter((v): v is number => typeof v === 'number' && v > 0);
  return caps.length ? Math.min(...caps) : null;
}

export function summarizeEvent(e: NormalizedEvent): string {
  switch (e.type) {
    case 'session':
      return `sessão ${e.sessionId}${e.model ? ` (${e.model})` : ''}`;
    case 'text':
    case 'thinking':
      return e.text.replace(/\s+/g, ' ').slice(0, 300);
    case 'tool_use':
      return `${e.tool} ${JSON.stringify(e.input ?? {}).slice(0, 200)}`;
    case 'tool_result':
      return `${e.tool ?? 'ferramenta'}: ${e.ok ? 'ok' : 'erro'} — ${e.summary.replace(/\s+/g, ' ').slice(0, 200)}`;
    case 'command':
      return `$ ${e.command.slice(0, 200)} [${e.status}${e.exitCode !== undefined && e.exitCode !== null ? ` exit ${e.exitCode}` : ''}]`;
    case 'file_change':
      return `arquivos: ${e.changes.map((c) => `${c.kind} ${c.path}`).join(', ').slice(0, 300)}`;
    case 'todo':
      return `plano: ${e.items.filter((i) => i.status === 'completed').length}/${e.items.length} concluídos`;
    case 'web_search':
      return `pesquisa web: ${e.query.slice(0, 200)} (${e.sources?.length ?? 0} fontes)`;
    case 'rate_limit':
      return `limite ${e.info.status}${e.info.limitType ? ` (${e.info.limitType})` : ''}${e.info.utilization !== null && e.info.utilization !== undefined ? ` uso ${Math.round(e.info.utilization * 100)}%` : ''}${e.info.resetsAt ? ` reset ${e.info.resetsAt}` : ''}`;
    case 'retry':
      return `nova tentativa interna ${e.attempt}${e.maxRetries ? `/${e.maxRetries}` : ''}${e.errorStatus ? ` (HTTP ${e.errorStatus})` : ''}`;
    case 'policy_denied':
      return `bloqueado pela política: ${e.tool} — ${e.reason}`;
    case 'error':
      return `erro: ${e.message.slice(0, 300)}`;
  }
}

/** Small, persistable copy of an event: long strings truncated, large objects omitted. */
export function compactEvent(e: NormalizedEvent): Record<string, unknown> {
  if (e.type === 'text' || e.type === 'thinking') return { type: e.type, length: e.text.length, text: e.text.slice(0, 4000) };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) {
    if (typeof v === 'string') out[k] = v.length > 2000 ? `${v.slice(0, 2000)}…` : v;
    else {
      const json = JSON.stringify(v ?? null);
      out[k] = json.length > 6000 ? `[omitido: ${json.length} bytes]` : v;
    }
  }
  return out;
}
