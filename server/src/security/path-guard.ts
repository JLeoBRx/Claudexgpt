import fs from 'node:fs';
import path from 'node:path';

export type PathMode = 'read' | 'write' | 'delete';

export interface PathVerdict {
  allowed: boolean;
  resolved: string;
  relative: string;
  reason?: string;
  /** Path is sensitive: reading or writing it is never allowed for agents. */
  protectedPath?: boolean;
}

/** Files agents may never read or modify (credentials, VCS internals, agent configs). */
const SECRET_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pypirc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)(credentials|secrets?)(\.[a-z]+)?$/i,
  /(^|\/)auth\.json$/i,
];

/** Paths agents may read but never modify. */
const WRITE_PROTECTED_PATTERNS: RegExp[] = [
  /(^|\/)\.git(\/|$)/, // VCS internals (config, hooks)
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.codex(\/|$)/,
  /(^|\/)\.claude(\/|$)/,
  /(^|\/)\.agents(\/|$)/,
];

/**
 * Confines agent file access to allowed roots. Resolves `..` and symlinks (via the deepest
 * existing ancestor), and blocks sensitive files even inside the workspace.
 */
export class PathGuard {
  private readonly roots: string[];

  constructor(roots: string[]) {
    this.roots = roots.map((r) => realpathSafe(path.resolve(r)));
  }

  check(root: string, inputPath: string, mode: PathMode): PathVerdict {
    const rootReal = realpathSafe(path.resolve(root));
    if (!this.roots.some((r) => isWithin(rootReal, r))) {
      return { allowed: false, resolved: rootReal, relative: '', reason: 'root is not an allowed workspace' };
    }
    if (inputPath.includes('\0')) return { allowed: false, resolved: '', relative: '', reason: 'invalid path' };
    const resolved = path.resolve(rootReal, inputPath);
    const real = realpathDeepest(resolved);
    if (!isWithin(real, rootReal) || !isWithin(resolved, rootReal)) {
      return { allowed: false, resolved, relative: '', reason: 'path escapes the workspace' };
    }
    const relative = path.relative(rootReal, resolved).split(path.sep).join('/');
    if (SECRET_PATTERNS.some((re) => re.test(relative))) {
      return { allowed: false, resolved, relative, reason: 'sensitive file (credentials) is protected', protectedPath: true };
    }
    if (mode !== 'read' && WRITE_PROTECTED_PATTERNS.some((re) => re.test(relative))) {
      return { allowed: false, resolved, relative, reason: 'protected path (VCS/agent configuration) is read-only', protectedPath: true };
    }
    if (mode !== 'read' && relative === '') {
      return { allowed: false, resolved, relative, reason: 'cannot modify the workspace root itself' };
    }
    return { allowed: true, resolved, relative };
  }
}

export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realpathSafe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** realpath of the deepest existing ancestor + the non-existing remainder (detects symlink escapes for new files). */
function realpathDeepest(p: string): string {
  let current = p;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}
