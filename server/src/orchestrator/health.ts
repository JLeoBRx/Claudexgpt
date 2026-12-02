import type { App } from '../app.js';
import type { HealthState } from '../domain/types.js';
import type { Provider } from '../repositories/index.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { ClassifiedError, RateLimitInfo } from '../providers/types.js';

const BLOCKING_STATES: ReadonlySet<HealthState> = new Set(['auth_error', 'quota_exhausted', 'disabled']);
const TIMED_STATES: ReadonlySet<HealthState> = new Set(['rate_limited', 'usage_limited', 'unavailable']);

/** Default cooldowns when the provider gives no reset time. */
const DEFAULT_COOLDOWN_MS: Record<string, number> = {
  rate_limit: 60_000,
  usage_limit: 60 * 60_000,
  overloaded: 30_000,
  server_error: 30_000,
  network: 30_000,
  unknown: 30_000,
};

export interface ProviderAvailability {
  available: boolean;
  state: HealthState;
  reason: string | null;
  availableAt: Date | null;
}

/**
 * Tracks provider health: availability windows (rate/usage limits with reset times), circuit
 * breaker for consecutive transient failures, and states that need a human (auth, quota).
 */
export class HealthMonitor {
  constructor(
    private readonly app: App,
    private readonly registry: ProviderRegistry,
  ) {}

  availability(p: Provider, now: Date = this.app.clock.now()): ProviderAvailability {
    if (!p.enabled || p.healthState === 'disabled') return { available: false, state: 'disabled', reason: 'desativado', availableAt: null };
    if (p.isSimulated && !this.app.config.env.AICC_ENABLE_SIMULATED_PROVIDER) return { available: false, state: 'disabled', reason: 'provedor simulado desativado', availableAt: null };
    if (!this.registry.has(p.kind)) return { available: false, state: 'disabled', reason: 'sem adaptador', availableAt: null };
    if (BLOCKING_STATES.has(p.healthState)) return { available: false, state: p.healthState, reason: p.healthReason, availableAt: null };
    if (p.availableAt && p.availableAt.getTime() > now.getTime()) return { available: false, state: p.healthState, reason: p.healthReason, availableAt: p.availableAt };
    return { available: true, state: p.healthState, reason: p.healthReason, availableAt: null };
  }

  async recordSuccess(providerId: string): Promise<void> {
    const before = await this.app.repos.providers.get(providerId);
    if (!before) return;
    const updated = await this.app.repos.providers.update(providerId, {
      consecutiveFailures: 0,
      lastSuccessAt: this.app.clock.now(),
      ...(before.healthState !== 'available' ? { healthState: 'available' as const, healthReason: null, availableAt: null } : {}),
    });
    if (before.healthState !== 'available') {
      this.app.bus.publish('provider.status', { providerId, healthState: updated.healthState, previous: before.healthState });
    }
  }

  async recordFailure(ctx: { providerId: string; agentId: string; taskId: string; attemptId: string | null; isSimulated: boolean }, err: ClassifiedError): Promise<Provider | null> {
    const p = await this.app.repos.providers.get(ctx.providerId);
    if (!p) return null;
    const now = this.app.clock.now();
    await this.app.repos.providers.recordError({
      providerId: ctx.providerId,
      agentId: ctx.agentId,
      taskId: ctx.taskId,
      attemptId: ctx.attemptId,
      category: err.category,
      message: this.app.redactor.redactString(err.message).slice(0, 4000),
      httpStatus: err.httpStatus ?? null,
      code: err.code ?? null,
      retryAfterMs: err.retryAfterMs ?? null,
      resetsAt: err.resetsAt ?? null,
      isSimulated: ctx.isSimulated,
    });
    if (!err.providerState) {
      await this.app.repos.providers.update(ctx.providerId, { lastErrorAt: now, lastErrorCategory: err.category });
      return p;
    }
    const failures = p.consecutiveFailures + 1;
    const settings = await this.app.settings();
    let state: HealthState = err.providerState;
    let availableAt: Date | null = null;
    let reason = `${err.category}: ${this.app.redactor.redactString(err.message).slice(0, 300)}`;
    if (err.category === 'auth' || err.category === 'quota_exhausted') {
      availableAt = null; // needs a human
    } else {
      const waitMs = err.resetsAt ? err.resetsAt.getTime() - now.getTime() : (err.retryAfterMs ?? DEFAULT_COOLDOWN_MS[err.category] ?? 30_000);
      availableAt = new Date(now.getTime() + Math.max(1000, waitMs));
      if (state === 'degraded' && failures >= settings.circuitBreaker.failureThreshold) {
        state = 'unavailable';
        availableAt = new Date(now.getTime() + settings.circuitBreaker.cooldownMs);
        reason = `circuit breaker aberto após ${failures} falhas consecutivas (${err.category})`;
      } else if (state === 'degraded') {
        availableAt = null; // still routable, with a score penalty
      }
    }
    const updated = await this.app.repos.providers.update(ctx.providerId, {
      consecutiveFailures: failures,
      lastErrorAt: now,
      lastErrorCategory: err.category,
      healthState: state,
      healthReason: reason,
      availableAt,
      ...(err.category === 'auth' ? { authStatus: 'invalid', authDetail: reason } : {}),
    });
    this.app.bus.publish('provider.status', { providerId: ctx.providerId, healthState: state, previous: p.healthState, availableAt: availableAt?.toISOString() ?? null, category: err.category });
    if (err.needsHuman) {
      await this.app.repos.audit.log({ actorType: 'system', actorId: 'health-monitor', action: 'provider.needs_attention', entityType: 'provider', entityId: ctx.providerId, details: { category: err.category, reason } });
    }
    return updated;
  }

  async recordRateLimit(providerId: string, info: RateLimitInfo): Promise<void> {
    await this.app.repos.providers.recordLimitSnapshot(providerId, info.source, info as unknown as Record<string, unknown>);
    if (info.status === 'allowed_warning') {
      this.app.bus.publish('provider.limit_warning', { providerId, utilization: info.utilization ?? null, limitType: info.limitType ?? null, resetsAt: info.resetsAt ?? null });
    }
  }

  /** Cooldowns that ended: providers become routable again (half-open). Returns recovered ids. */
  async recover(now: Date = this.app.clock.now()): Promise<string[]> {
    const recovered: string[] = [];
    for (const p of await this.app.repos.providers.list()) {
      if (TIMED_STATES.has(p.healthState) && p.availableAt && p.availableAt.getTime() <= now.getTime()) {
        await this.app.repos.providers.update(p.id, { healthState: 'available', healthReason: 'cooldown encerrado (aguardando confirmação na próxima execução)', availableAt: null, consecutiveFailures: 0 });
        this.app.bus.publish('provider.status', { providerId: p.id, healthState: 'available', previous: p.healthState, recovered: true });
        await this.app.repos.audit.log({ actorType: 'system', actorId: 'health-monitor', action: 'provider.recovered', entityType: 'provider', entityId: p.id, details: { previous: p.healthState } });
        recovered.push(p.id);
      }
    }
    return recovered;
  }

  /** No-cost credential/binary checks through each adapter. */
  async checkAll(): Promise<void> {
    for (const p of await this.app.repos.providers.list()) {
      if (!this.registry.has(p.kind)) continue;
      await this.check(p).catch((err) => this.app.logger.warn({ err, providerId: p.id }, 'health check failed'));
    }
  }

  async check(p: Provider): Promise<Provider> {
    const result = await this.registry.get(p).checkHealth(p);
    const authOk = ['configured', 'logged_in', 'not_required'].includes(result.authStatus);
    const patch: Parameters<App['repos']['providers']['update']>[1] = {
      authStatus: result.authStatus,
      authDetail: result.detail,
      lastHealthCheckAt: result.checkedAt,
    };
    if (authOk && (p.healthState === 'auth_error' || p.healthState === 'unknown')) {
      patch.healthState = 'available';
      patch.healthReason = null;
    } else if (!authOk && p.healthState !== 'disabled') {
      patch.healthState = 'auth_error';
      patch.healthReason = result.detail;
    }
    const updated = await this.app.repos.providers.update(p.id, patch);
    this.app.bus.publish('provider.status', { providerId: p.id, healthState: updated.healthState, authStatus: result.authStatus });
    return updated;
  }
}
