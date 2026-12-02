import type { App } from '../app.js';
import type { ResearchEntry, ResearchSource } from '../repositories/index.js';
import { normalizeQuestion } from '../lib/util.js';
import { sanitizeExternal } from './sanitize.js';
import { domainOf, estimateReliability } from './reliability.js';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string | null;
}

/** Model-independent search backend (ADR: research layer). Add engines by implementing this. */
export interface SearchProvider {
  readonly name: string;
  search(query: string, opts?: { count?: number; signal?: AbortSignal }): Promise<SearchResult[]>;
}

/** Brave Search API (official REST API; requires BRAVE_SEARCH_API_KEY). */
export class BraveSearchProvider implements SearchProvider {
  readonly name = 'brave_search';
  constructor(private readonly apiKey: string, private readonly fetchImpl: typeof fetch = fetch) {}
  async search(query: string, opts: { count?: number; signal?: AbortSignal } = {}): Promise<SearchResult[]> {
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', query);
    url.searchParams.set('count', String(Math.min(opts.count ?? 5, 20)));
    const res = await this.fetchImpl(url, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': this.apiKey },
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) throw Object.assign(new Error(`Brave Search HTTP ${res.status}`), { status: res.status });
    const body = (await res.json()) as { web?: { results?: Array<{ title?: string; url?: string; description?: string; page_age?: string }> } };
    return (body.web?.results ?? [])
      .filter((r) => typeof r.url === 'string')
      .map((r) => ({ title: r.title ?? '', url: r.url as string, snippet: r.description ?? '', publishedAt: r.page_age ?? null }));
  }
}

export interface RecordFindingInput {
  projectId: string | null;
  question: string;
  answer: string;
  summary?: string;
  sources: ResearchSource[];
  confidence: number;
  agentId: string | null;
  taskId: string | null;
  verifiedSources?: ResearchSource[];
  searchProvider?: string;
  isSimulated?: boolean;
}

/**
 * Centralized research memory: every finding is stored with question, result, summary, sources
 * (URL, title, access date), consultation date, estimated reliability and the discovering agent.
 * `lookup` serves cached valid results so agents do not repeat research.
 */
export class ResearchService {
  constructor(
    private readonly app: App,
    readonly searchProviders: SearchProvider[] = [],
  ) {}

  static fromConfig(app: App): ResearchService {
    const providers: SearchProvider[] = [];
    if (app.config.env.BRAVE_SEARCH_API_KEY) providers.push(new BraveSearchProvider(app.config.env.BRAVE_SEARCH_API_KEY));
    return new ResearchService(app, providers);
  }

  async lookup(question: string, opts: { projectId?: string | null; minScore?: number; limit?: number } = {}): Promise<Array<ResearchEntry & { score: number }>> {
    const normalized = normalizeQuestion(question);
    if (!normalized) return [];
    const now = this.app.clock.now();
    const minReliability = this.app.config.env.AICC_RESEARCH_MIN_RELIABILITY;
    const hits = await this.app.repos.research.findSimilar(normalized, question, { projectId: opts.projectId ?? null, limit: 20 });
    const valid = hits.filter(
      (h) => h.status === 'valid' && (!h.expiresAt || h.expiresAt.getTime() > now.getTime()) && h.reliability >= minReliability && h.score >= (opts.minScore ?? 0.45),
    );
    const top = valid.slice(0, opts.limit ?? 5);
    for (const h of top) await this.app.repos.research.incrementHit(h.id);
    if (top.length > 0) this.app.bus.publish('research.cache_hit', { question: question.slice(0, 200), entryIds: top.map((t) => t.id) });
    return top;
  }

  async recordFinding(input: RecordFindingInput): Promise<{ entry: ResearchEntry; deduplicated: boolean }> {
    const question = sanitizeExternal(input.question, 2000);
    const answer = sanitizeExternal(input.answer, 20_000);
    const summary = sanitizeExternal(input.summary ?? '', 4000);
    const flags = [...new Set([...question.flags, ...answer.flags, ...summary.flags])];
    const now = this.app.clock.now();
    const sources = input.sources
      .filter((s) => /^https?:\/\//i.test(s.url))
      .slice(0, 20)
      .map((s) => ({ url: s.url, title: sanitizeExternal(s.title ?? '', 300).text, accessedAt: s.accessedAt ?? now.toISOString(), domain: domainOf(s.url) }));
    const verified = (input.verifiedSources ?? []).filter((s) => /^https?:\/\//i.test(s.url));
    const { score, notes } = estimateReliability({ claimedSources: sources, verifiedSources: verified, agentConfidence: input.confidence, flags });
    const normalized = normalizeQuestion(question.text);

    // Deduplicate: an equivalent valid entry with the same answer is reused instead of duplicated.
    const existing = (await this.app.repos.research.findSimilar(normalized, question.text, { projectId: input.projectId, limit: 3 })).find(
      (h) => h.score >= 0.92 && h.status === 'valid' && normalizeQuestion(h.result) === normalizeQuestion(answer.text),
    );
    if (existing) return { entry: existing, deduplicated: true };

    const mergedSources = [...sources, ...verified.filter((v) => !sources.some((s) => s.url === v.url)).map((v) => ({ ...v, domain: domainOf(v.url), title: v.title || '(consultada pela ferramenta de busca)' }))];
    const entry = await this.app.repos.research.add({
      projectId: input.projectId,
      question: question.text,
      normalizedQuestion: normalized,
      result: answer.text,
      summary: summary.text || answer.text.slice(0, 400),
      sources: mergedSources,
      retrievedAt: now,
      reliability: score,
      reliabilityNotes: notes,
      agentId: input.agentId,
      taskId: input.taskId,
      searchProvider: input.searchProvider ?? (verified.length ? 'agent_with_web_search' : 'agent'),
      expiresAt: new Date(now.getTime() + this.app.config.env.AICC_RESEARCH_TTL_DAYS * 86_400_000),
      status: flags.length > 0 ? 'quarantined' : 'valid',
      flags,
      isSimulated: input.isSimulated ?? false,
    });
    await this.app.repos.audit.log({ actorType: input.agentId ? 'agent' : 'system', actorId: input.agentId ?? 'system', action: 'research.recorded', entityType: 'research', entityId: entry.id, details: { question: entry.question.slice(0, 200), reliability: score, flags } });
    this.app.bus.publish('research.recorded', { entryId: entry.id, agentId: input.agentId, reliability: score, quarantined: flags.length > 0 });
    return { entry, deduplicated: false };
  }

  /** Model-independent web search with sanitized snippets; results become verified sources. */
  async searchWeb(query: string, opts: { count?: number; signal?: AbortSignal } = {}): Promise<{ provider: string; results: Array<SearchResult & { flags: string[] }> }> {
    const provider = this.searchProviders[0];
    if (!provider) throw new Error('nenhum provedor de busca configurado (ex.: BRAVE_SEARCH_API_KEY)');
    const results = await provider.search(query, opts);
    return {
      provider: provider.name,
      results: results.map((r) => {
        const s = sanitizeExternal(`${r.title}\n${r.snippet}`, 2000);
        return { ...r, title: sanitizeExternal(r.title, 300).text, snippet: sanitizeExternal(r.snippet, 1500).text, flags: s.flags };
      }),
    };
  }
}
