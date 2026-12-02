import type { App } from '../app.js';
import type { AgentTurnOutput } from '../domain/agent-output.js';
import type { Checkpoint, ProviderSessionRef, Project, Task, TodoItem } from '../repositories/index.js';
import type { NormalizedEvent } from '../providers/types.js';
import { WorkspaceService } from '../workspace/workspace-service.js';

/** Live state of one run, fed by normalized events; source of automatic checkpoints. */
export class RunTracker {
  todo: TodoItem[] = [];
  texts: string[] = [];
  filesTouched = new Set<string>();
  sessionId: string | null = null;
  eventsSinceCheckpoint = 0;
  lastCheckpointAt = Date.now();

  observe(e: NormalizedEvent): void {
    this.eventsSinceCheckpoint += 1;
    if (e.type === 'todo') this.todo = e.items;
    else if (e.type === 'text') {
      this.texts.push(e.text);
      if (this.texts.length > 20) this.texts.shift();
    } else if (e.type === 'session') this.sessionId = e.sessionId;
    else if (e.type === 'file_change') for (const c of e.changes) this.filesTouched.add(c.path);
    else if (e.type === 'tool_use' && ['Write', 'Edit', 'MultiEdit', 'write_file'].includes(e.tool)) {
      const p = (e.input as Record<string, unknown> | null)?.['file_path'] ?? (e.input as Record<string, unknown> | null)?.['path'];
      if (typeof p === 'string') this.filesTouched.add(p);
    }
  }

  get partialOutput(): string {
    return this.texts.join('\n').slice(-6000);
  }
}

export interface CaptureInput {
  task: Task;
  project: Project;
  agentId: string;
  providerId: string;
  attemptId: string | null;
  reason: Checkpoint['reason'];
  tracker: RunTracker;
  manifestBefore: Record<string, string> | null;
  output?: AgentTurnOutput | null;
  summary?: string;
}

/**
 * Automatic checkpoints (progress, interruption, handoff, completion, shutdown, recovery): what was
 * completed, what remains, the agent's own todo list, files changed (manifest diff) and the provider
 * session that can be resumed.
 */
export class CheckpointService {
  constructor(private readonly app: App) {}

  async capture(input: CaptureInput): Promise<Checkpoint> {
    const { task, project, tracker } = input;
    const manifest = await this.app.workspace.manifest(project.workspacePath);
    const diff = input.manifestBefore ? WorkspaceService.diff(input.manifestBefore, manifest) : { added: [], modified: [], deleted: [] };
    const filesChanged = [...new Set([...diff.added, ...diff.modified, ...diff.deleted.map((d) => `${d} (removido)`), ...(input.output?.files_changed ?? [])])];
    const previous = await this.app.repos.checkpoints.latest(task.id);
    const completed = input.output?.completed_steps.length
      ? input.output.completed_steps
      : tracker.todo.filter((t) => t.status === 'completed').map((t) => t.text);
    const remaining = input.output?.remaining_steps.length
      ? input.output.remaining_steps
      : tracker.todo.filter((t) => t.status !== 'completed').map((t) => t.text);
    const session: ProviderSessionRef | null = tracker.sessionId ? { providerId: input.providerId, agentId: input.agentId, sessionId: tracker.sessionId } : (previous?.providerSession ?? null);
    const checkpoint = await this.app.repos.checkpoints.add({
      taskId: task.id,
      agentId: input.agentId,
      attemptId: input.attemptId,
      reason: input.reason,
      summary: this.app.redactor.redactString(input.summary ?? input.output?.summary ?? `${input.reason} (${input.agentId})`).slice(0, 4000),
      // Keep accumulated progress across checkpoints/agents.
      completedSteps: dedupe([...(previous?.completedSteps ?? []), ...completed]).slice(-100),
      remainingSteps: remaining.length ? remaining.slice(0, 100) : (previous?.remainingSteps ?? []),
      todo: tracker.todo.length ? tracker.todo : (previous?.todo ?? []),
      filesChanged: dedupe([...(previous?.filesChanged ?? []), ...filesChanged]).slice(-300),
      workspaceManifest: manifest,
      providerSession: session,
      partialOutput: this.app.redactor.redactString(input.output?.result || tracker.partialOutput).slice(0, 20_000),
    });
    tracker.eventsSinceCheckpoint = 0;
    tracker.lastCheckpointAt = Date.now();
    this.app.bus.publish('checkpoint.created', { taskId: task.id, checkpointId: checkpoint.id, seq: checkpoint.seq, reason: checkpoint.reason, agentId: input.agentId });
    return checkpoint;
  }
}

function dedupe(items: string[]): string[] {
  return [...new Set(items.filter((i) => i && i.trim().length > 0))];
}
