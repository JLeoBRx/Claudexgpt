import type { MemoryKind, MessageKind } from '../domain/types.js';
import { BaseRepository, buildSet, json } from './base.js';
import type { Conversation, MemoryEntry, Message, Project, ResearchEntry, ResearchSource } from './records.js';

// ---------------------------------------------------------------------------
// Projects & memory
// ---------------------------------------------------------------------------
const PROJECT_UPDATABLE = new Set(['name', 'description', 'status', 'coordinator_agent_id', 'preferred_coordinator_id']);
const MEMORY_UPDATABLE = new Set(['title', 'content', 'status', 'tags', 'importance', 'metadata']);

export class ProjectRepository extends BaseRepository {
  async create(p: { name: string; slug: string; description?: string; workspacePath: string; coordinatorAgentId?: string | null; preferredCoordinatorId?: string | null }): Promise<Project> {
    const row = await this.one<Project>(
      `INSERT INTO projects (name, slug, description, workspace_path, coordinator_agent_id, preferred_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [p.name, p.slug, p.description ?? '', p.workspacePath, p.coordinatorAgentId ?? null, p.preferredCoordinatorId ?? null],
    );
    if (!row) throw new Error('project insert failed');
    return row;
  }
  get(id: string): Promise<Project | null> {
    return this.one<Project>('SELECT * FROM projects WHERE id = $1', [id]);
  }
  bySlug(slug: string): Promise<Project | null> {
    return this.one<Project>('SELECT * FROM projects WHERE slug = $1', [slug]);
  }
  list(): Promise<Project[]> {
    return this.many<Project>('SELECT * FROM projects ORDER BY created_at DESC');
  }
  async update(id: string, patch: Partial<Pick<Project, 'name' | 'description' | 'status' | 'coordinatorAgentId' | 'preferredCoordinatorId'>>): Promise<Project> {
    const { fragments, values } = buildSet(patch as Record<string, unknown>, PROJECT_UPDATABLE, new Set(), 2);
    const row = await this.one<Project>(`UPDATE projects SET ${[...fragments, 'updated_at = now()'].join(', ')} WHERE id = $1 RETURNING *`, [id, ...values]);
    if (!row) throw new Error(`project ${id} not found`);
    return row;
  }
}

export interface MemorySearchHit extends MemoryEntry {
  rank: number;
}

export class MemoryRepository extends BaseRepository {
  async add(m: { projectId: string | null; kind: MemoryKind; title: string; content: string; status?: string; tags?: string[]; importance?: number; sourceAgentId?: string | null; taskId?: string | null; metadata?: Record<string, unknown> }): Promise<MemoryEntry> {
    const row = await this.one<MemoryEntry>(
      `INSERT INTO memory_entries (project_id, kind, title, content, status, tags, importance, source_agent_id, task_id, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [m.projectId, m.kind, m.title, m.content, m.status ?? 'active', m.tags ?? [], m.importance ?? 3, m.sourceAgentId ?? null, m.taskId ?? null, json(m.metadata ?? {})],
    );
    if (!row) throw new Error('memory insert failed');
    return row;
  }

  get(id: string): Promise<MemoryEntry | null> {
    return this.one<MemoryEntry>('SELECT * FROM memory_entries WHERE id = $1', [id]);
  }

  async update(id: string, patch: Partial<Pick<MemoryEntry, 'title' | 'content' | 'status' | 'tags' | 'importance' | 'metadata'>>): Promise<MemoryEntry> {
    const { fragments, values } = buildSet(patch as Record<string, unknown>, MEMORY_UPDATABLE, new Set(['metadata']), 2);
    const row = await this.one<MemoryEntry>(`UPDATE memory_entries SET ${[...fragments, 'updated_at = now()'].join(', ')} WHERE id = $1 RETURNING *`, [id, ...values]);
    if (!row) throw new Error(`memory entry ${id} not found`);
    return row;
  }

  list(filter: { projectId?: string | null; kind?: MemoryKind | MemoryKind[]; status?: string; limit?: number }): Promise<MemoryEntry[]> {
    const params: unknown[] = [];
    const where: string[] = [];
    if (filter.projectId !== undefined) {
      if (filter.projectId === null) where.push('project_id IS NULL');
      else {
        params.push(filter.projectId);
        where.push(`project_id = $${params.length}`);
      }
    }
    if (filter.kind) {
      params.push(Array.isArray(filter.kind) ? filter.kind : [filter.kind]);
      where.push(`kind = ANY($${params.length}::text[])`);
    }
    if (filter.status) {
      params.push(filter.status);
      where.push(`status = $${params.length}`);
    }
    params.push(Math.min(filter.limit ?? 200, 1000));
    return this.many<MemoryEntry>(
      `SELECT * FROM memory_entries ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY importance DESC, updated_at DESC LIMIT $${params.length}`,
      params,
    );
  }

  /** Full-text search (simple config, PT/EN) with trigram fallback on titles. */
  search(query: string, opts: { projectId?: string | null; kinds?: MemoryKind[]; limit?: number } = {}): Promise<MemorySearchHit[]> {
    return this.many<MemorySearchHit>(
      `SELECT m.*, greatest(ts_rank(m.search, websearch_to_tsquery('simple', $1)), similarity(m.title, $1)) AS rank
       FROM memory_entries m
       WHERE (m.search @@ websearch_to_tsquery('simple', $1) OR similarity(m.title, $1) > 0.2)
         AND ($2::uuid IS NULL OR m.project_id = $2 OR m.project_id IS NULL)
         AND ($3::text[] IS NULL OR m.kind = ANY($3::text[]))
       ORDER BY rank DESC, m.importance DESC LIMIT $4`,
      [query, opts.projectId ?? null, opts.kinds ?? null, Math.min(opts.limit ?? 20, 100)],
    );
  }
}

// ---------------------------------------------------------------------------
// Conversations & messages
// ---------------------------------------------------------------------------
export class ConversationRepository extends BaseRepository {
  async create(c: { projectId?: string | null; rootTaskId?: string | null; topic: string; maxMessages?: number; maxCostUsd?: number | null }): Promise<Conversation> {
    const row = await this.one<Conversation>(
      `INSERT INTO conversations (project_id, root_task_id, topic, max_messages, max_cost_usd) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [c.projectId ?? null, c.rootTaskId ?? null, c.topic, c.maxMessages ?? 30, c.maxCostUsd ?? null],
    );
    if (!row) throw new Error('conversation insert failed');
    return row;
  }
  get(id: string): Promise<Conversation | null> {
    return this.one<Conversation>('SELECT * FROM conversations WHERE id = $1', [id]);
  }
  list(filter: { projectId?: string; status?: string; limit?: number } = {}): Promise<Array<Conversation & { lastMessageAt: Date | null; participants: string[] }>> {
    return this.many(
      `SELECT c.*, (SELECT max(created_at) FROM messages m WHERE m.conversation_id = c.id) AS last_message_at,
              coalesce((SELECT array_agg(DISTINCT m.from_agent_id) FROM messages m WHERE m.conversation_id = c.id), '{}') AS participants
       FROM conversations c
       WHERE ($1::uuid IS NULL OR c.project_id = $1) AND ($2::text IS NULL OR c.status = $2)
       ORDER BY coalesce((SELECT max(created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at) DESC
       LIMIT $3`,
      [filter.projectId ?? null, filter.status ?? null, Math.min(filter.limit ?? 100, 500)],
    );
  }
  async close(id: string, reason: string): Promise<void> {
    await this.exec(`UPDATE conversations SET status = 'closed', closed_reason = $2, updated_at = now() WHERE id = $1 AND status = 'open'`, [id, reason]);
  }
  async addCost(id: string, amount: number): Promise<void> {
    if (amount > 0) await this.exec('UPDATE conversations SET cost_usd = cost_usd + $2, updated_at = now() WHERE id = $1', [id, amount]);
  }

  async addMessage(m: {
    conversationId: string;
    taskId?: string | null;
    fromAgentId: string;
    toAgentId?: string | null;
    kind: MessageKind;
    content: string;
    payload?: Record<string, unknown>;
    inReplyTo?: string | null;
    expectsReply?: boolean;
    isSimulated?: boolean;
  }): Promise<Message> {
    const row = await this.one<Message>(
      `INSERT INTO messages (conversation_id, task_id, from_agent_id, to_agent_id, kind, content, payload, in_reply_to, expects_reply, is_simulated)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [m.conversationId, m.taskId ?? null, m.fromAgentId, m.toAgentId ?? null, m.kind, m.content, json(m.payload ?? {}), m.inReplyTo ?? null, m.expectsReply ?? false, m.isSimulated ?? false],
    );
    if (!row) throw new Error('message insert failed');
    await this.exec('UPDATE conversations SET message_count = message_count + 1, updated_at = now() WHERE id = $1', [m.conversationId]);
    return row;
  }
  getMessage(id: string): Promise<Message | null> {
    return this.one<Message>('SELECT * FROM messages WHERE id = $1', [id]);
  }
  async setReplyTask(messageId: string, taskId: string): Promise<void> {
    await this.exec('UPDATE messages SET reply_task_id = $2 WHERE id = $1', [messageId, taskId]);
  }
  messages(conversationId: string, limit = 500): Promise<Message[]> {
    return this.many<Message>('SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at, id LIMIT $2', [conversationId, limit]);
  }
  messagesForTask(taskId: string): Promise<Message[]> {
    return this.many<Message>('SELECT * FROM messages WHERE task_id = $1 OR reply_task_id = $1 ORDER BY created_at', [taskId]);
  }
  searchMessages(query: string, limit = 30): Promise<Message[]> {
    return this.many<Message>(
      `SELECT * FROM messages WHERE search @@ websearch_to_tsquery('simple', $1) ORDER BY created_at DESC LIMIT $2`,
      [query, limit],
    );
  }
  /** Count consecutive exchanges between two agents in a conversation (anti ping-pong). */
  async pairExchangeCount(conversationId: string, a: string, b: string): Promise<number> {
    const res = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND expects_reply = true
         AND ((from_agent_id = $2 AND to_agent_id = $3) OR (from_agent_id = $3 AND to_agent_id = $2))`,
      [conversationId, a, b],
    );
    return res.rows[0]?.n ?? 0;
  }
}

// ---------------------------------------------------------------------------
// Research
// ---------------------------------------------------------------------------
export interface ResearchHit extends ResearchEntry {
  score: number;
}

export class ResearchRepository extends BaseRepository {
  async add(r: {
    projectId?: string | null;
    question: string;
    normalizedQuestion: string;
    result: string;
    summary: string;
    sources: ResearchSource[];
    retrievedAt?: Date;
    reliability: number;
    reliabilityNotes: string;
    agentId?: string | null;
    taskId?: string | null;
    searchProvider: string;
    tags?: string[];
    expiresAt?: Date | null;
    status?: ResearchEntry['status'];
    flags?: string[];
    isSimulated?: boolean;
  }): Promise<ResearchEntry> {
    const row = await this.one<ResearchEntry>(
      `INSERT INTO research_entries (project_id, question, normalized_question, result, summary, sources, retrieved_at, reliability,
         reliability_notes, agent_id, task_id, search_provider, tags, expires_at, status, flags, is_simulated)
       VALUES ($1,$2,$3,$4,$5,$6,coalesce($7, now()),$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [r.projectId ?? null, r.question, r.normalizedQuestion, r.result, r.summary, json(r.sources), r.retrievedAt ?? null, r.reliability, r.reliabilityNotes, r.agentId ?? null, r.taskId ?? null, r.searchProvider, r.tags ?? [], r.expiresAt ?? null, r.status ?? 'valid', json(r.flags ?? []), r.isSimulated ?? false],
    );
    if (!row) throw new Error('research insert failed');
    return row;
  }

  get(id: string): Promise<ResearchEntry | null> {
    return this.one<ResearchEntry>('SELECT * FROM research_entries WHERE id = $1', [id]);
  }

  list(filter: { projectId?: string; status?: string; limit?: number } = {}): Promise<ResearchEntry[]> {
    return this.many<ResearchEntry>(
      `SELECT * FROM research_entries WHERE ($1::uuid IS NULL OR project_id = $1 OR project_id IS NULL) AND ($2::text IS NULL OR status = $2)
       ORDER BY created_at DESC LIMIT $3`,
      [filter.projectId ?? null, filter.status ?? null, Math.min(filter.limit ?? 100, 500)],
    );
  }

  /** Candidate cache hits: exact normalized match, trigram similarity, then full-text. */
  findSimilar(normalizedQuestion: string, rawQuery: string, opts: { projectId?: string | null; limit?: number } = {}): Promise<ResearchHit[]> {
    return this.many<ResearchHit>(
      `SELECT r.*, greatest(
                CASE WHEN r.normalized_question = $1 THEN 1.0 ELSE 0 END,
                similarity(r.normalized_question, $1),
                least(ts_rank(r.search, websearch_to_tsquery('simple', $2)), 1.0) * 0.8) AS score
       FROM research_entries r
       WHERE (r.normalized_question = $1 OR r.normalized_question % $1 OR r.search @@ websearch_to_tsquery('simple', $2))
         AND ($3::uuid IS NULL OR r.project_id = $3 OR r.project_id IS NULL)
       ORDER BY score DESC, r.reliability DESC, r.retrieved_at DESC
       LIMIT $4`,
      [normalizedQuestion, rawQuery, opts.projectId ?? null, Math.min(opts.limit ?? 10, 50)],
    );
  }

  async incrementHit(id: string): Promise<void> {
    await this.exec('UPDATE research_entries SET hit_count = hit_count + 1 WHERE id = $1', [id]);
  }

  async setStatus(id: string, status: ResearchEntry['status'], flags?: string[]): Promise<void> {
    await this.exec('UPDATE research_entries SET status = $2, flags = coalesce($3, flags) WHERE id = $1', [id, status, flags ? json(flags) : null]);
  }

  async markExpiredStale(): Promise<number> {
    return this.exec(`UPDATE research_entries SET status = 'stale' WHERE status = 'valid' AND expires_at IS NOT NULL AND expires_at < now()`);
  }
}
