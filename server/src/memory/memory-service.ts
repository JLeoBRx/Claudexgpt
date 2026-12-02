import type { App } from '../app.js';
import type { MemoryKind } from '../domain/types.js';
import type { MemoryEntry, Project } from '../repositories/index.js';

export interface ProjectSnapshot {
  project: Project;
  objectives: MemoryEntry[];
  architecture: MemoryEntry[];
  technologies: MemoryEntry[];
  decisions: MemoryEntry[];
  issues: MemoryEntry[];
  nextSteps: MemoryEntry[];
  notes: MemoryEntry[];
}

/**
 * Shared memory (project, conversation and operational) persisted in PostgreSQL — independent of
 * any provider's conversation history.
 */
export class MemoryService {
  constructor(private readonly app: App) {}

  async snapshot(projectId: string): Promise<ProjectSnapshot | null> {
    const project = await this.app.repos.projects.get(projectId);
    if (!project) return null;
    const entries = await this.app.repos.memory.list({ projectId, limit: 400 });
    const by = (kind: MemoryKind, active = true) => entries.filter((e) => e.kind === kind && (!active || e.status === 'active'));
    return {
      project,
      objectives: by('objective'),
      architecture: by('architecture'),
      technologies: by('technology'),
      decisions: by('decision').slice(0, 15),
      issues: by('issue'),
      nextSteps: by('next_step').slice(0, 15),
      notes: by('note').slice(0, 10),
    };
  }

  async add(entry: Parameters<App['repos']['memory']['add']>[0], actor: { type: 'user' | 'agent' | 'system'; id: string }): Promise<MemoryEntry> {
    const created = await this.app.repos.memory.add(entry);
    await this.app.repos.audit.log({ actorType: actor.type, actorId: actor.id, action: 'memory.add', entityType: 'memory', entityId: created.id, details: { kind: created.kind, title: created.title } });
    this.app.bus.publish('memory.updated', { projectId: created.projectId, entryId: created.id, kind: created.kind });
    return created;
  }

  /** Replace the active next steps of a project with a fresh list (keeps history as superseded). */
  async replaceNextSteps(projectId: string, steps: string[], agentId: string, taskId: string): Promise<void> {
    if (steps.length === 0) return;
    const current = await this.app.repos.memory.list({ projectId, kind: 'next_step', status: 'active' });
    for (const c of current) await this.app.repos.memory.update(c.id, { status: 'superseded' });
    for (const step of steps.slice(0, 15)) {
      await this.app.repos.memory.add({ projectId, kind: 'next_step', title: step.slice(0, 200), content: step, sourceAgentId: agentId, taskId });
    }
    this.app.bus.publish('memory.updated', { projectId, kind: 'next_step' });
  }

  /** Unified search across project memory, research and inter-agent messages. */
  async search(query: string, opts: { projectId?: string | null; limit?: number } = {}) {
    const [memory, research, messages] = await Promise.all([
      this.app.repos.memory.search(query, { projectId: opts.projectId ?? null, limit: opts.limit ?? 20 }),
      this.app.repos.research.findSimilar(query.toLowerCase(), query, { projectId: opts.projectId ?? null, limit: opts.limit ?? 10 }),
      this.app.repos.conversations.searchMessages(query, opts.limit ?? 20),
    ]);
    return { memory, research, messages };
  }
}
