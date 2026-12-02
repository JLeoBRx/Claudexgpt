import type { ActorType } from '../domain/types.js';
import { BaseRepository, json } from './base.js';
import type { Approval, Artifact, AuditEntry, Checkpoint, Handoff, ProviderSessionRef, TodoItem } from './records.js';

// ---------------------------------------------------------------------------
// Checkpoints & handoffs
// ---------------------------------------------------------------------------
export interface NewCheckpoint {
  taskId: string;
  agentId: string | null;
  attemptId: string | null;
  reason: Checkpoint['reason'];
  summary: string;
  completedSteps: string[];
  remainingSteps: string[];
  todo: TodoItem[];
  filesChanged: string[];
  workspaceManifest: Record<string, string>;
  providerSession: ProviderSessionRef | null;
  partialOutput: string;
}

export class CheckpointRepository extends BaseRepository {
  async add(c: NewCheckpoint): Promise<Checkpoint> {
    // seq allocated atomically per task
    const row = await this.one<Checkpoint>(
      `INSERT INTO checkpoints (task_id, seq, agent_id, attempt_id, reason, summary, completed_steps, remaining_steps, todo,
         files_changed, workspace_manifest, provider_session, partial_output)
       VALUES ($1, (SELECT coalesce(max(seq),0) + 1 FROM checkpoints WHERE task_id = $1), $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      [c.taskId, c.agentId, c.attemptId, c.reason, c.summary, json(c.completedSteps), json(c.remainingSteps), json(c.todo), json(c.filesChanged), json(c.workspaceManifest), c.providerSession ? json(c.providerSession) : null, c.partialOutput],
    );
    if (!row) throw new Error('checkpoint insert failed');
    return row;
  }
  latest(taskId: string): Promise<Checkpoint | null> {
    return this.one<Checkpoint>('SELECT * FROM checkpoints WHERE task_id = $1 ORDER BY seq DESC LIMIT 1', [taskId]);
  }
  list(taskId: string): Promise<Checkpoint[]> {
    return this.many<Checkpoint>('SELECT * FROM checkpoints WHERE task_id = $1 ORDER BY seq', [taskId]);
  }
  recent(limit = 50): Promise<Checkpoint[]> {
    return this.many<Checkpoint>('SELECT * FROM checkpoints ORDER BY created_at DESC LIMIT $1', [limit]);
  }

  async addHandoff(h: { taskId: string; fromAgentId: string | null; toAgentId: string | null; reasonCategory: string; reason: string; checkpointId: string | null; contextSummary: string }): Promise<Handoff> {
    const row = await this.one<Handoff>(
      `INSERT INTO handoffs (task_id, from_agent_id, to_agent_id, reason_category, reason, checkpoint_id, context_summary)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [h.taskId, h.fromAgentId, h.toAgentId, h.reasonCategory, h.reason, h.checkpointId, h.contextSummary],
    );
    if (!row) throw new Error('handoff insert failed');
    return row;
  }
  /** Latest handoff not yet accepted for the task. */
  pendingHandoff(taskId: string): Promise<Handoff | null> {
    return this.one<Handoff>('SELECT * FROM handoffs WHERE task_id = $1 AND accepted_at IS NULL ORDER BY created_at DESC LIMIT 1', [taskId]);
  }
  async acceptHandoff(id: string, toAgentId: string): Promise<void> {
    await this.exec('UPDATE handoffs SET accepted_at = now(), to_agent_id = $2 WHERE id = $1', [id, toAgentId]);
  }
  handoffs(taskId?: string, limit = 100): Promise<Handoff[]> {
    return taskId
      ? this.many<Handoff>('SELECT * FROM handoffs WHERE task_id = $1 ORDER BY created_at', [taskId])
      : this.many<Handoff>('SELECT * FROM handoffs ORDER BY created_at DESC LIMIT $1', [limit]);
  }
}

// ---------------------------------------------------------------------------
// Approvals & audit
// ---------------------------------------------------------------------------
export class ApprovalRepository extends BaseRepository {
  async create(a: { taskId: string | null; agentId: string | null; actionType: string; actionKey: string; summary: string; details: Record<string, unknown>; risk: string }): Promise<Approval> {
    // Reuse an identical pending request instead of spamming the human.
    const existing = await this.one<Approval>(`SELECT * FROM approvals WHERE action_key = $1 AND status = 'pending' AND task_id IS NOT DISTINCT FROM $2 LIMIT 1`, [a.actionKey, a.taskId]);
    if (existing) return existing;
    const row = await this.one<Approval>(
      `INSERT INTO approvals (task_id, agent_id, action_type, action_key, summary, details, risk) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [a.taskId, a.agentId, a.actionType, a.actionKey, a.summary, json(a.details), a.risk],
    );
    if (!row) throw new Error('approval insert failed');
    return row;
  }
  get(id: string): Promise<Approval | null> {
    return this.one<Approval>('SELECT * FROM approvals WHERE id = $1', [id]);
  }
  list(status?: Approval['status'], limit = 100): Promise<Approval[]> {
    return status
      ? this.many<Approval>('SELECT * FROM approvals WHERE status = $1 ORDER BY requested_at DESC LIMIT $2', [status, limit])
      : this.many<Approval>('SELECT * FROM approvals ORDER BY requested_at DESC LIMIT $1', [limit]);
  }
  decide(id: string, status: 'approved' | 'rejected', by: string, reason: string | null): Promise<Approval | null> {
    return this.one<Approval>(
      `UPDATE approvals SET status = $2, decided_by = $3, reason = $4, decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING *`,
      [id, status, by, reason],
    );
  }
  /** Consumes a one-time grant for exactly this action (and task). Returns true if one existed. */
  async consumeGrant(actionKey: string, taskId: string | null): Promise<boolean> {
    const n = await this.exec(
      `UPDATE approvals SET status = 'consumed', consumed_at = now()
       WHERE id = (SELECT id FROM approvals WHERE action_key = $1 AND status = 'approved' AND task_id IS NOT DISTINCT FROM $2
                   ORDER BY decided_at LIMIT 1 FOR UPDATE SKIP LOCKED)`,
      [actionKey, taskId],
    );
    return n === 1;
  }
  async expireOlderThan(hours: number): Promise<number> {
    return this.exec(`UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND requested_at < now() - make_interval(hours => $1)`, [hours]);
  }
}

export class AuditRepository extends BaseRepository {
  async log(e: { actorType: ActorType; actorId: string; action: string; entityType?: string | null; entityId?: string | null; details?: Record<string, unknown> }): Promise<void> {
    await this.exec(
      'INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details) VALUES ($1,$2,$3,$4,$5,$6)',
      [e.actorType, e.actorId, e.action, e.entityType ?? null, e.entityId ?? null, json(e.details ?? {})],
    );
  }
  list(filter: { entityType?: string; entityId?: string; action?: string; limit?: number } = {}): Promise<AuditEntry[]> {
    return this.many<AuditEntry>(
      `SELECT * FROM audit_log WHERE ($1::text IS NULL OR entity_type = $1) AND ($2::text IS NULL OR entity_id = $2) AND ($3::text IS NULL OR action = $3)
       ORDER BY id DESC LIMIT $4`,
      [filter.entityType ?? null, filter.entityId ?? null, filter.action ?? null, Math.min(filter.limit ?? 200, 1000)],
    );
  }
}

// ---------------------------------------------------------------------------
// Artifacts, settings, admin sessions
// ---------------------------------------------------------------------------
export class ArtifactRepository extends BaseRepository {
  async record(a: { projectId: string; path: string; sha256: string; sizeBytes: number; createdByAgentId: string | null; taskId: string | null; description?: string; deleted?: boolean }): Promise<Artifact> {
    const row = await this.one<Artifact>(
      `INSERT INTO artifacts (project_id, path, version, sha256, size_bytes, created_by_agent_id, task_id, description, deleted)
       VALUES ($1, $2, (SELECT coalesce(max(version),0) + 1 FROM artifacts WHERE project_id = $1 AND path = $2), $3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [a.projectId, a.path, a.sha256, a.sizeBytes, a.createdByAgentId, a.taskId, a.description ?? '', a.deleted ?? false],
    );
    if (!row) throw new Error('artifact insert failed');
    return row;
  }
  /** Latest version of each path in a project. */
  latest(projectId: string): Promise<Artifact[]> {
    return this.many<Artifact>(
      `SELECT DISTINCT ON (path) * FROM artifacts WHERE project_id = $1 ORDER BY path, version DESC`,
      [projectId],
    );
  }
  history(projectId: string, path: string): Promise<Artifact[]> {
    return this.many<Artifact>('SELECT * FROM artifacts WHERE project_id = $1 AND path = $2 ORDER BY version', [projectId, path]);
  }
}

export class SettingsRepository extends BaseRepository {
  async get<T>(key: string, fallback: T): Promise<T> {
    const res = await this.db.query<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
    return res.rows[0]?.value ?? fallback;
  }
  async set(key: string, value: unknown, by: string): Promise<void> {
    await this.exec(
      `INSERT INTO settings (key, value, updated_by) VALUES ($1,$2,$3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
      [key, json(value), by],
    );
  }
  async all(): Promise<Record<string, unknown>> {
    const res = await this.db.query<{ key: string; value: unknown }>('SELECT key, value FROM settings');
    return Object.fromEntries(res.rows.map((r) => [r.key, r.value]));
  }
}

export class SessionRepository extends BaseRepository {
  async create(s: { tokenHash: string; username: string; expiresAt: Date; ip?: string; userAgent?: string }): Promise<void> {
    await this.exec('INSERT INTO admin_sessions (token_hash, username, expires_at, ip, user_agent) VALUES ($1,$2,$3,$4,$5)', [s.tokenHash, s.username, s.expiresAt, s.ip ?? null, s.userAgent?.slice(0, 300) ?? null]);
  }
  async touch(tokenHash: string): Promise<{ username: string; expiresAt: Date } | null> {
    return this.one<{ username: string; expiresAt: Date }>(
      `UPDATE admin_sessions SET last_seen_at = now() WHERE token_hash = $1 AND expires_at > now() RETURNING username, expires_at`,
      [tokenHash],
    );
  }
  async revoke(tokenHash: string): Promise<void> {
    await this.exec('DELETE FROM admin_sessions WHERE token_hash = $1', [tokenHash]);
  }
  async purgeExpired(): Promise<void> {
    await this.exec('DELETE FROM admin_sessions WHERE expires_at < now()');
  }
}
