import type { ErrorCategory, TaskKind, TaskStatus, TaskType } from '../domain/types.js';
import { BaseRepository, buildSet, json } from './base.js';
import type { Task, TaskAttempt, TaskEvent } from './records.js';

export interface NewTask {
  projectId?: string | null;
  parentId?: string | null;
  rootId?: string | null;
  conversationId?: string | null;
  title: string;
  description: string;
  type: TaskType;
  kind?: TaskKind;
  status?: TaskStatus;
  priority?: number;
  origin?: 'user' | 'agent' | 'system';
  originAgentId?: string | null;
  originMessageId?: string | null;
  preferredAgentId?: string | null;
  excludedAgents?: string[];
  acceptanceCriteria?: string[];
  requiresReview?: boolean;
  reviewOfTaskId?: string | null;
  reviewCycle?: number;
  decompose?: boolean;
  depth?: number;
  maxAttempts?: number;
  maxIterations?: number;
  maxCostUsd?: number | null;
  availableAt?: Date;
}

const TASK_UPDATABLE = new Set([
  'title', 'description', 'type', 'kind', 'status', 'priority', 'conversation_id', 'preferred_agent_id',
  'assigned_agent_id', 'excluded_agents', 'acceptance_criteria', 'requires_review', 'review_cycle', 'decompose',
  'attempts', 'iteration', 'max_attempts', 'max_iterations', 'max_cost_usd', 'cost_usd', 'available_at',
  'lease_owner', 'lease_expires_at', 'waiting_on', 'provider_session', 'result', 'result_data', 'error_category',
  'error_message', 'started_at', 'completed_at', 'root_id',
]);
const TASK_JSON = new Set(['acceptance_criteria', 'waiting_on', 'provider_session', 'result_data']);

export type TaskPatch = Partial<Omit<Task, 'id' | 'createdAt' | 'updatedAt'>>;

export interface TaskFilter {
  status?: TaskStatus | TaskStatus[];
  projectId?: string;
  parentId?: string | null;
  rootId?: string;
  agentId?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface AgentTypeStats {
  agentId: string;
  type: string;
  succeeded: number;
  failed: number;
}

export class TaskRepository extends BaseRepository {
  async create(input: NewTask): Promise<Task> {
    const row = await this.one<Task>(
      `INSERT INTO tasks (project_id, parent_id, root_id, conversation_id, title, description, type, kind, status, priority,
         origin, origin_agent_id, origin_message_id, preferred_agent_id, excluded_agents, acceptance_criteria,
         requires_review, review_of_task_id, review_cycle, decompose, depth, max_attempts, max_iterations, max_cost_usd, available_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24, coalesce($25, now()))
       RETURNING *`,
      [
        input.projectId ?? null,
        input.parentId ?? null,
        input.rootId ?? null,
        input.conversationId ?? null,
        input.title,
        input.description,
        input.type,
        input.kind ?? 'work',
        input.status ?? 'queued',
        input.priority ?? 50,
        input.origin ?? 'user',
        input.originAgentId ?? null,
        input.originMessageId ?? null,
        input.preferredAgentId ?? null,
        input.excludedAgents ?? [],
        json(input.acceptanceCriteria ?? []),
        input.requiresReview ?? false,
        input.reviewOfTaskId ?? null,
        input.reviewCycle ?? 0,
        input.decompose ?? false,
        input.depth ?? 0,
        input.maxAttempts ?? 6,
        input.maxIterations ?? 8,
        input.maxCostUsd ?? null,
        input.availableAt ?? null,
      ],
    );
    if (!row) throw new Error('task insert failed');
    if (!row.rootId) {
      await this.exec('UPDATE tasks SET root_id = id WHERE id = $1', [row.id]);
      row.rootId = row.id;
    }
    return row;
  }

  get(id: string): Promise<Task | null> {
    return this.one<Task>('SELECT * FROM tasks WHERE id = $1', [id]);
  }

  async update(id: string, patch: TaskPatch): Promise<Task> {
    const { fragments, values } = buildSet(patch as Record<string, unknown>, TASK_UPDATABLE, TASK_JSON, 2);
    const row = await this.one<Task>(
      `UPDATE tasks SET ${[...fragments, 'updated_at = now()'].join(', ')} WHERE id = $1 RETURNING *`,
      [id, ...values],
    );
    if (!row) throw new Error(`task ${id} not found`);
    return row;
  }

  /** Conditional state transition: only applies if the current status is one of `from`. */
  async transition(id: string, from: TaskStatus[], to: TaskStatus, patch: TaskPatch = {}): Promise<Task | null> {
    const { fragments, values } = buildSet({ ...patch, status: to } as Record<string, unknown>, TASK_UPDATABLE, TASK_JSON, 3);
    return this.one<Task>(
      `UPDATE tasks SET ${[...fragments, 'updated_at = now()'].join(', ')}
       WHERE id = $1 AND status = ANY($2::text[]) RETURNING *`,
      [id, from, ...values],
    );
  }

  list(filter: TaskFilter = {}): Promise<Task[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (filter.status) add('status = ANY(?::text[])', Array.isArray(filter.status) ? filter.status : [filter.status]);
    if (filter.projectId) add('project_id = ?', filter.projectId);
    if (filter.parentId === null) where.push('parent_id IS NULL');
    else if (filter.parentId) add('parent_id = ?', filter.parentId);
    if (filter.rootId) add('root_id = ?', filter.rootId);
    if (filter.agentId) add('assigned_agent_id = ?', filter.agentId);
    if (filter.search) add("(title ILIKE '%' || ? || '%')", filter.search);
    params.push(Math.min(filter.limit ?? 100, 500), filter.offset ?? 0);
    return this.many<Task>(
      `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
  }

  children(parentId: string): Promise<Task[]> {
    return this.many<Task>('SELECT * FROM tasks WHERE parent_id = $1 ORDER BY created_at', [parentId]);
  }

  async countByStatus(): Promise<Record<string, number>> {
    const res = await this.db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM tasks GROUP BY status');
    return Object.fromEntries(res.rows.map((r) => [r.status, r.n]));
  }

  async addCost(id: string, amount: number): Promise<void> {
    if (amount > 0) await this.exec('UPDATE tasks SET cost_usd = cost_usd + $2, updated_at = now() WHERE id = $1', [id, amount]);
  }

  // --- dependencies ---------------------------------------------------------
  async addDependency(taskId: string, dependsOn: string): Promise<void> {
    await this.exec('INSERT INTO task_dependencies (task_id, depends_on) VALUES ($1,$2) ON CONFLICT DO NOTHING', [taskId, dependsOn]);
  }

  /** Pending tasks whose dependencies are all completed. */
  readyPending(): Promise<Task[]> {
    return this.many<Task>(
      `SELECT t.* FROM tasks t
       WHERE t.status = 'pending'
         AND NOT EXISTS (
           SELECT 1 FROM task_dependencies d JOIN tasks dep ON dep.id = d.depends_on
           WHERE d.task_id = t.id AND dep.status <> 'completed')`,
    );
  }

  /** Pending tasks blocked by a dependency that failed or was cancelled. */
  blockedByFailure(): Promise<Task[]> {
    return this.many<Task>(
      `SELECT DISTINCT t.* FROM tasks t
       JOIN task_dependencies d ON d.task_id = t.id
       JOIN tasks dep ON dep.id = d.depends_on
       WHERE t.status = 'pending' AND dep.status IN ('failed','cancelled')`,
    );
  }

  // --- queue ------------------------------------------------------------------
  /** Atomically claims the next runnable task (FOR UPDATE SKIP LOCKED) and takes a lease on it. */
  claimNext(workerId: string, leaseSeconds: number): Promise<Task | null> {
    return this.one<Task>(
      `WITH next AS (
         SELECT id FROM tasks
         WHERE status = 'queued' AND available_at <= now()
         ORDER BY priority DESC, available_at, created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
       UPDATE tasks t
          SET status = 'running', lease_owner = $1, lease_expires_at = now() + make_interval(secs => $2),
              attempts = t.attempts + 1, started_at = coalesce(t.started_at, now()), updated_at = now()
         FROM next WHERE t.id = next.id
       RETURNING t.*`,
      [workerId, leaseSeconds],
    );
  }

  async heartbeat(id: string, workerId: string, leaseSeconds: number): Promise<boolean> {
    const n = await this.exec(
      `UPDATE tasks SET lease_expires_at = now() + make_interval(secs => $3), updated_at = now()
       WHERE id = $1 AND lease_owner = $2 AND status = 'running'`,
      [id, workerId, leaseSeconds],
    );
    return n === 1;
  }

  /** Running tasks whose lease expired (worker crashed / was killed). */
  expiredLeases(): Promise<Task[]> {
    return this.many<Task>(`SELECT * FROM tasks WHERE status = 'running' AND lease_expires_at < now()`);
  }

  /** Tasks owned by a worker id (used at startup to reclaim tasks of a previous run with the same id). */
  runningOwnedBy(workerId: string): Promise<Task[]> {
    return this.many<Task>(`SELECT * FROM tasks WHERE status = 'running' AND lease_owner = $1`, [workerId]);
  }

  // --- attempts -----------------------------------------------------------------
  async createAttempt(input: {
    taskId: string;
    attemptNo: number;
    agentId: string;
    providerId: string;
    model: string | null;
    workerId: string;
    isSimulated: boolean;
    routing: unknown;
  }): Promise<TaskAttempt> {
    const row = await this.one<TaskAttempt>(
      `INSERT INTO task_attempts (task_id, attempt_no, agent_id, provider_id, model, worker_id, is_simulated, routing)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [input.taskId, input.attemptNo, input.agentId, input.providerId, input.model, input.workerId, input.isSimulated, json(input.routing)],
    );
    if (!row) throw new Error('attempt insert failed');
    return row;
  }

  finishAttempt(
    id: string,
    patch: {
      status: TaskAttempt['status'];
      outcome?: string | null;
      errorCategory?: ErrorCategory | null;
      errorMessage?: string | null;
      retryable?: boolean | null;
      inputTokens?: number;
      outputTokens?: number;
      costUsd?: number;
      costSource?: string;
      providerSessionId?: string | null;
    },
  ): Promise<TaskAttempt | null> {
    return this.one<TaskAttempt>(
      `UPDATE task_attempts SET status = $2, outcome = $3, error_category = $4, error_message = $5, retryable = $6,
         input_tokens = $7, output_tokens = $8, cost_usd = $9, cost_source = $10, provider_session_id = $11,
         finished_at = now(), duration_ms = (extract(epoch from (now() - started_at)) * 1000)::int
       WHERE id = $1 RETURNING *`,
      [
        id,
        patch.status,
        patch.outcome ?? null,
        patch.errorCategory ?? null,
        patch.errorMessage ?? null,
        patch.retryable ?? null,
        patch.inputTokens ?? 0,
        patch.outputTokens ?? 0,
        patch.costUsd ?? 0,
        patch.costSource ?? 'unknown',
        patch.providerSessionId ?? null,
      ],
    );
  }

  /** Marks attempts left 'running' by a dead worker as interrupted. */
  async interruptRunningAttempts(taskId: string, message: string): Promise<void> {
    await this.exec(
      `UPDATE task_attempts SET status = 'interrupted', error_category = 'cancelled', error_message = $2,
         finished_at = now(), duration_ms = (extract(epoch from (now() - started_at)) * 1000)::int
       WHERE task_id = $1 AND status = 'running'`,
      [taskId, message],
    );
  }

  attempts(taskId: string): Promise<TaskAttempt[]> {
    return this.many<TaskAttempt>('SELECT * FROM task_attempts WHERE task_id = $1 ORDER BY attempt_no, started_at', [taskId]);
  }

  async runningCountByAgent(): Promise<Record<string, number>> {
    const res = await this.db.query<{ agent_id: string; n: number }>(
      `SELECT agent_id, count(*)::int AS n FROM task_attempts a JOIN tasks t ON t.id = a.task_id
       WHERE a.status = 'running' AND t.status = 'running' GROUP BY agent_id`,
    );
    return Object.fromEntries(res.rows.map((r) => [r.agent_id, r.n]));
  }

  /** Historical performance per agent and task type (input for the router). */
  async performanceStats(sinceDays = 30): Promise<AgentTypeStats[]> {
    const res = await this.db.query<{ agent_id: string; type: string; succeeded: number; failed: number }>(
      `SELECT a.agent_id, t.type,
              count(*) FILTER (WHERE a.status = 'succeeded' AND a.outcome = 'completed')::int AS succeeded,
              count(*) FILTER (WHERE a.status = 'failed' OR a.outcome IN ('failed','blocked'))::int AS failed
       FROM task_attempts a JOIN tasks t ON t.id = a.task_id
       WHERE a.started_at > now() - make_interval(days => $1) AND a.is_simulated = false
       GROUP BY a.agent_id, t.type`,
      [sinceDays],
    );
    return res.rows.map((r) => ({ agentId: r.agent_id, type: r.type, succeeded: r.succeeded, failed: r.failed }));
  }

  // --- events & routing ---------------------------------------------------------------
  async appendEvent(e: { taskId: string; attemptId?: string | null; agentId?: string | null; type: string; summary: string; data?: unknown }): Promise<TaskEvent> {
    const row = await this.one<TaskEvent>(
      `INSERT INTO task_events (task_id, attempt_id, agent_id, type, summary, data) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [e.taskId, e.attemptId ?? null, e.agentId ?? null, e.type, e.summary, json(e.data ?? {})],
    );
    if (!row) throw new Error('event insert failed');
    return row;
  }

  events(taskId: string, opts: { afterId?: number; limit?: number } = {}): Promise<TaskEvent[]> {
    return this.many<TaskEvent>(
      'SELECT * FROM task_events WHERE task_id = $1 AND id > $2 ORDER BY id LIMIT $3',
      [taskId, opts.afterId ?? 0, Math.min(opts.limit ?? 500, 2000)],
    );
  }

  async saveRoutingDecision(d: { taskId: string; attemptNo: number; chosenAgentId: string | null; candidates: unknown; reason: string }): Promise<void> {
    await this.exec(
      'INSERT INTO routing_decisions (task_id, attempt_no, chosen_agent_id, candidates, reason) VALUES ($1,$2,$3,$4,$5)',
      [d.taskId, d.attemptNo, d.chosenAgentId, json(d.candidates), d.reason],
    );
  }

  routingDecisions(taskId: string): Promise<Array<{ id: string; attemptNo: number; chosenAgentId: string | null; candidates: unknown; reason: string; createdAt: Date }>> {
    return this.many('SELECT * FROM routing_decisions WHERE task_id = $1 ORDER BY created_at', [taskId]);
  }
}
