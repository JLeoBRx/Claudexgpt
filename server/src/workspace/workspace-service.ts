import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Repositories, Artifact, Project } from '../repositories/index.js';
import { PathGuard } from '../security/path-guard.js';
import { forbidden, notFound } from '../lib/util.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.venv', 'venv', '__pycache__', '.cache', 'coverage', 'target']);
const MAX_HASH_BYTES = 5 * 1024 * 1024;
const MAX_MANIFEST_FILES = 5000;

export interface FileEntry {
  path: string;
  type: 'file' | 'dir';
  size: number;
  modifiedAt: string;
}

export interface ManifestDiff {
  added: string[];
  modified: string[];
  deleted: string[];
}

export class WorkspaceService {
  readonly guard: PathGuard;

  constructor(
    private readonly workspacesDir: string,
    private readonly repos: Repositories,
  ) {
    this.guard = new PathGuard([workspacesDir]);
  }

  async ensureDir(slug: string): Promise<string> {
    const dir = path.join(this.workspacesDir, slug);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  /** relative path → sha256 for every regular file (skips heavy/VCS dirs). Used by checkpoints. */
  async manifest(root: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const walk = async (dir: string): Promise<void> => {
      if (Object.keys(out).length >= MAX_MANIFEST_FILES) return;
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (Object.keys(out).length >= MAX_MANIFEST_FILES) return;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!IGNORED_DIRS.has(e.name)) await walk(abs);
        } else if (e.isFile()) {
          const rel = path.relative(root, abs).split(path.sep).join('/');
          out[rel] = await hashFile(abs);
        }
      }
    };
    await walk(root);
    return out;
  }

  static diff(before: Record<string, string>, after: Record<string, string>): ManifestDiff {
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    for (const [p, h] of Object.entries(after)) {
      if (!(p in before)) added.push(p);
      else if (before[p] !== h) modified.push(p);
    }
    for (const p of Object.keys(before)) if (!(p in after)) deleted.push(p);
    return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
  }

  async list(project: Project, sub = '.', maxEntries = 500): Promise<FileEntry[]> {
    const v = this.guard.check(project.workspacePath, sub, 'read');
    if (!v.allowed) throw forbidden(v.reason ?? 'path not allowed');
    const out: FileEntry[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (out.length >= maxEntries || depth > 6) return;
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= maxEntries) return;
        if (IGNORED_DIRS.has(e.name)) continue;
        const abs = path.join(dir, e.name);
        const st = await fs.stat(abs).catch(() => null);
        if (!st) continue;
        const rel = path.relative(project.workspacePath, abs).split(path.sep).join('/');
        out.push({ path: rel, type: e.isDirectory() ? 'dir' : 'file', size: st.size, modifiedAt: st.mtime.toISOString() });
        if (e.isDirectory()) await walk(abs, depth + 1);
      }
    };
    await walk(v.resolved, 0);
    return out;
  }

  async read(project: Project, relPath: string, maxBytes = 200_000): Promise<{ path: string; content: string; size: number; truncated: boolean }> {
    const v = this.guard.check(project.workspacePath, relPath, 'read');
    if (!v.allowed) throw forbidden(v.reason ?? 'path not allowed');
    const st = await fs.stat(v.resolved).catch(() => null);
    if (!st || !st.isFile()) throw notFound(`file ${relPath}`);
    const handle = await fs.open(v.resolved, 'r');
    try {
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, 0);
      return { path: v.relative, content: buf.toString('utf8'), size: st.size, truncated: st.size > maxBytes };
    } finally {
      await handle.close();
    }
  }

  /** Writes a file on behalf of an actor and records it as a shared artifact. */
  async write(project: Project, relPath: string, content: string, actor: { agentId: string | null; taskId: string | null; description?: string }): Promise<Artifact> {
    const v = this.guard.check(project.workspacePath, relPath, 'write');
    if (!v.allowed) throw forbidden(v.reason ?? 'path not allowed');
    await fs.mkdir(path.dirname(v.resolved), { recursive: true });
    await fs.writeFile(v.resolved, content, 'utf8');
    const artifact = await this.repos.artifacts.record({
      projectId: project.id,
      path: v.relative,
      sha256: createHash('sha256').update(content).digest('hex'),
      sizeBytes: Buffer.byteLength(content),
      createdByAgentId: actor.agentId,
      taskId: actor.taskId,
      description: actor.description ?? '',
    });
    await this.repos.audit.log({
      actorType: actor.agentId ? 'agent' : 'user',
      actorId: actor.agentId ?? 'user',
      action: 'file.write',
      entityType: 'artifact',
      entityId: artifact.id,
      details: { path: v.relative, sha256: artifact.sha256, version: artifact.version, taskId: actor.taskId },
    });
    return artifact;
  }

  /** Deletes a file. Callers MUST have obtained human approval (see PolicyEngine). */
  async remove(project: Project, relPath: string, actor: { agentId: string | null; taskId: string | null; approvalId: string }): Promise<void> {
    const v = this.guard.check(project.workspacePath, relPath, 'delete');
    if (!v.allowed) throw forbidden(v.reason ?? 'path not allowed');
    await fs.rm(v.resolved, { force: false });
    await this.repos.artifacts.record({ projectId: project.id, path: v.relative, sha256: '', sizeBytes: 0, createdByAgentId: actor.agentId, taskId: actor.taskId, description: 'deleted', deleted: true });
    await this.repos.audit.log({
      actorType: actor.agentId ? 'agent' : 'user',
      actorId: actor.agentId ?? 'user',
      action: 'file.delete',
      entityType: 'file',
      entityId: v.relative,
      details: { projectId: project.id, approvalId: actor.approvalId, taskId: actor.taskId },
    });
  }

  /** Records artifacts for files an agent changed through its own tools (detected via manifest diff). */
  async recordChanges(project: Project, diff: ManifestDiff, after: Record<string, string>, actor: { agentId: string; taskId: string }): Promise<void> {
    for (const p of [...diff.added, ...diff.modified]) {
      const st = await fs.stat(path.join(project.workspacePath, p)).catch(() => null);
      await this.repos.artifacts.record({ projectId: project.id, path: p, sha256: after[p] ?? '', sizeBytes: st?.size ?? 0, createdByAgentId: actor.agentId, taskId: actor.taskId, description: diff.added.includes(p) ? 'created' : 'modified' });
    }
    for (const p of diff.deleted) {
      await this.repos.artifacts.record({ projectId: project.id, path: p, sha256: '', sizeBytes: 0, createdByAgentId: actor.agentId, taskId: actor.taskId, description: 'deleted', deleted: true });
    }
    if (diff.added.length + diff.modified.length + diff.deleted.length > 0) {
      await this.repos.audit.log({ actorType: 'agent', actorId: actor.agentId, action: 'workspace.changed', entityType: 'task', entityId: actor.taskId, details: { ...diff } });
    }
  }
}

function hashFile(file: string): Promise<string> {
  return new Promise((resolve) => {
    fs.stat(file)
      .then((st) => {
        if (st.size > MAX_HASH_BYTES) return resolve(`size:${st.size}:mtime:${st.mtimeMs}`);
        const h = createHash('sha256');
        createReadStream(file)
          .on('data', (c) => h.update(c))
          .on('end', () => resolve(h.digest('hex')))
          .on('error', () => resolve('unreadable'));
      })
      .catch(() => resolve('unreadable'));
  });
}
