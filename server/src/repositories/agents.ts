import type { ErrorCategory, HealthState } from '../domain/types.js';
import { BaseRepository, buildSet, json } from './base.js';
import type { Agent, Provider } from './records.js';

const AGENT_UPDATABLE = new Set([
  'name', 'role', 'description', 'provider_id', 'model', 'enabled', 'affinity', 'priority', 'type_priorities',
  'permissions', 'limits', 'cost_tier',
]);
const AGENT_JSON = new Set(['affinity', 'type_priorities', 'permissions', 'limits']);

const PROVIDER_UPDATABLE = new Set([
  'display_name', 'enabled', 'config', 'credential_ref', 'health_state', 'health_reason', 'available_at',
  'consecutive_failures', 'last_success_at', 'last_error_at', 'last_error_category', 'auth_status', 'auth_detail',
  'last_health_check_at', 'limits',
]);
const PROVIDER_JSON = new Set(['config', 'limits']);

export class AgentRepository extends BaseRepository {
  list(): Promise<Agent[]> {
    return this.many<Agent>('SELECT * FROM agents ORDER BY priority DESC, id');
  }

  get(id: string): Promise<Agent | null> {
    return this.one<Agent>('SELECT * FROM agents WHERE id = $1', [id]);
  }

  async upsert(a: Omit<Agent, 'createdAt' | 'updatedAt'>): Promise<Agent> {
    const row = await this.one<Agent>(
      `INSERT INTO agents (id, name, role, description, provider_id, model, enabled, affinity, priority, type_priorities, permissions, limits, cost_tier)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (id) DO NOTHING RETURNING *`,
      [a.id, a.name, a.role, a.description, a.providerId, a.model, a.enabled, json(a.affinity), a.priority, json(a.typePriorities), json(a.permissions), json(a.limits), a.costTier],
    );
    return row ?? ((await this.get(a.id)) as Agent);
  }

  async update(id: string, patch: Partial<Omit<Agent, 'id' | 'createdAt' | 'updatedAt'>>): Promise<Agent> {
    const { fragments, values } = buildSet(patch as Record<string, unknown>, AGENT_UPDATABLE, AGENT_JSON, 2);
    const row = await this.one<Agent>(`UPDATE agents SET ${[...fragments, 'updated_at = now()'].join(', ')} WHERE id = $1 RETURNING *`, [id, ...values]);
    if (!row) throw new Error(`agent ${id} not found`);
    return row;
  }
}

export class ProviderRepository extends BaseRepository {
  list(): Promise<Provider[]> {
    return this.many<Provider>('SELECT * FROM providers ORDER BY id');
  }

  get(id: string): Promise<Provider | null> {
    return this.one<Provider>('SELECT * FROM providers WHERE id = $1', [id]);
  }

  async upsert(p: Pick<Provider, 'id' | 'kind' | 'displayName' | 'enabled' | 'isSimulated' | 'config' | 'credentialRef'>): Promise<Provider> {
    const row = await this.one<Provider>(
      `INSERT INTO providers (id, kind, display_name, enabled, is_simulated, config, credential_ref)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING RETURNING *`,
      [p.id, p.kind, p.displayName, p.enabled, p.isSimulated, json(p.config), p.credentialRef],
    );
    return row ?? ((await this.get(p.id)) as Provider);
  }

  async update(id: string, patch: Partial<Omit<Provider, 'id' | 'kind' | 'isSimulated' | 'createdAt' | 'updatedAt'>>): Promise<Provider> {
    const { fragments, values } = buildSet(patch as Record<string, unknown>, PROVIDER_UPDATABLE, PROVIDER_JSON, 2);
    const row = await this.one<Provider>(`UPDATE providers SET ${[...fragments, 'updated_at = now()'].join(', ')} WHERE id = $1 RETURNING *`, [id, ...values]);
    if (!row) throw new Error(`provider ${id} not found`);
    return row;
  }

  async setHealth(id: string, state: HealthState, reason: string | null, availableAt: Date | null): Promise<Provider> {
    return this.update(id, { healthState: state, healthReason: reason, availableAt });
  }

  // --- telemetry ------------------------------------------------------------
  async recordError(e: {
    providerId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: string | null;
    category: ErrorCategory;
    message: string;
    httpStatus?: number | null;
    code?: string | null;
    retryAfterMs?: number | null;
    resetsAt?: Date | null;
    isSimulated?: boolean;
  }): Promise<void> {
    await this.exec(
      `INSERT INTO provider_errors (provider_id, agent_id, task_id, attempt_id, category, message, http_status, code, retry_after_ms, resets_at, is_simulated)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [e.providerId, e.agentId ?? null, e.taskId ?? null, e.attemptId ?? null, e.category, e.message.slice(0, 4000), e.httpStatus ?? null, e.code ?? null, e.retryAfterMs ?? null, e.resetsAt ?? null, e.isSimulated ?? false],
    );
  }

  recentErrors(providerId: string | null, limit = 50): Promise<Array<{ id: number; providerId: string; agentId: string | null; taskId: string | null; category: string; message: string; httpStatus: number | null; code: string | null; retryAfterMs: number | null; resetsAt: Date | null; isSimulated: boolean; createdAt: Date }>> {
    return providerId
      ? this.many('SELECT * FROM provider_errors WHERE provider_id = $1 ORDER BY created_at DESC LIMIT $2', [providerId, limit])
      : this.many('SELECT * FROM provider_errors ORDER BY created_at DESC LIMIT $1', [limit]);
  }

  async recordLimitSnapshot(providerId: string, source: string, data: Record<string, unknown>): Promise<void> {
    await this.exec('INSERT INTO provider_limit_snapshots (provider_id, source, data) VALUES ($1,$2,$3)', [providerId, source, json(data)]);
    await this.exec(`UPDATE providers SET limits = $2, updated_at = now() WHERE id = $1`, [providerId, json({ source, ...data, observedAt: new Date().toISOString() })]);
  }

  async recordUsage(u: {
    providerId: string;
    agentId?: string | null;
    taskId?: string | null;
    attemptId?: string | null;
    model?: string | null;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    costUsd: number;
    costSource: string;
    isSimulated: boolean;
  }): Promise<void> {
    await this.exec(
      `INSERT INTO usage_records (provider_id, agent_id, task_id, attempt_id, model, input_tokens, output_tokens, cached_input_tokens, cost_usd, cost_source, is_simulated)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [u.providerId, u.agentId ?? null, u.taskId ?? null, u.attemptId ?? null, u.model ?? null, u.inputTokens, u.outputTokens, u.cachedInputTokens ?? 0, u.costUsd, u.costSource, u.isSimulated],
    );
  }

  /** Spend per provider/agent in the current UTC day (budget checks). */
  async spendToday(): Promise<{ byProvider: Record<string, number>; byAgent: Record<string, number> }> {
    const res = await this.db.query<{ provider_id: string; agent_id: string | null; cost: number }>(
      `SELECT provider_id, agent_id, coalesce(sum(cost_usd),0)::float8 AS cost FROM usage_records
       WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'
       GROUP BY provider_id, agent_id`,
    );
    const byProvider: Record<string, number> = {};
    const byAgent: Record<string, number> = {};
    for (const r of res.rows) {
      byProvider[r.provider_id] = (byProvider[r.provider_id] ?? 0) + r.cost;
      if (r.agent_id) byAgent[r.agent_id] = (byAgent[r.agent_id] ?? 0) + r.cost;
    }
    return { byProvider, byAgent };
  }

  async usageSummary(days = 7): Promise<Array<{ providerId: string; day: string; inputTokens: number; outputTokens: number; costUsd: number; costSources: string[]; attempts: number }>> {
    const res = await this.db.query<{ provider_id: string; day: string; input_tokens: number; output_tokens: number; cost_usd: number; cost_sources: string[]; attempts: number }>(
      `SELECT provider_id, to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
              sum(input_tokens)::int AS input_tokens, sum(output_tokens)::int AS output_tokens,
              coalesce(sum(cost_usd),0)::float8 AS cost_usd, array_agg(DISTINCT cost_source) AS cost_sources, count(*)::int AS attempts
       FROM usage_records WHERE created_at > now() - make_interval(days => $1)
       GROUP BY provider_id, day ORDER BY day DESC, provider_id`,
      [days],
    );
    return res.rows.map((r) => ({ providerId: r.provider_id, day: r.day, inputTokens: r.input_tokens, outputTokens: r.output_tokens, costUsd: r.cost_usd, costSources: r.cost_sources, attempts: r.attempts }));
  }
}
