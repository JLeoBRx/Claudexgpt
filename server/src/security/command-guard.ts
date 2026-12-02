import type { ShellLevel } from '../domain/types.js';

export type CommandDecision = 'allow' | 'deny' | 'require_approval';
export type CommandCategory = 'safe' | 'destructive' | 'forbidden' | 'network' | 'secret_access' | 'not_allowlisted' | 'shell_disabled';

export interface CommandVerdict {
  decision: CommandDecision;
  category: CommandCategory;
  reason: string;
}

interface Rule {
  re: RegExp;
  category: CommandCategory;
  reason: string;
}

/** Never allowed, regardless of approvals: administrative, system-altering or exfiltration patterns. */
const FORBIDDEN: Rule[] = [
  { re: /(^|\s)(sudo|su|doas|pkexec|runuser)(\s|$)/, category: 'forbidden', reason: 'privilege escalation' },
  { re: /(^|\s)(mkfs(\.\w+)?|fdisk|parted|wipefs|mkswap|swapon|swapoff)(\s|$)/, category: 'forbidden', reason: 'disk administration' },
  { re: /\bdd\b[^|;&]*\bof=\/dev\//, category: 'forbidden', reason: 'raw device write' },
  { re: /(^|\s)(shutdown|reboot|halt|poweroff)(\s|$)|(^|\s)init\s+[06](\s|$)/, category: 'forbidden', reason: 'power management' },
  { re: /(^|\s)(systemctl|service|launchctl|chkconfig|update-rc\.d)(\s|$)/, category: 'forbidden', reason: 'service administration' },
  { re: /(^|\s)(iptables|ip6tables|nft|ufw|firewall-cmd|route|ifconfig)(\s|$)|(^|\s)ip\s+(link|addr|route)\s+(add|del|set|change)/, category: 'forbidden', reason: 'network administration' },
  { re: /(^|\s)(mount|umount|losetup|modprobe|insmod|rmmod|sysctl)(\s|$)/, category: 'forbidden', reason: 'kernel/mount administration' },
  { re: /(^|\s)(useradd|userdel|usermod|groupadd|groupdel|passwd|chpasswd|visudo|adduser|deluser)(\s|$)/, category: 'forbidden', reason: 'account administration' },
  { re: /(^|\s)(crontab|at|batch)(\s|$)/, category: 'forbidden', reason: 'scheduled persistence' },
  { re: /(^|\s)(apt|apt-get|dpkg|yum|dnf|rpm|apk|pacman|zypper|snap|brew)\s+(install|remove|purge|erase|upgrade|update|-i|-r)/, category: 'forbidden', reason: 'system package management' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/, category: 'forbidden', reason: 'fork bomb' },
  { re: /\b(curl|wget|fetch)\b[^|]*\|\s*(sudo\s+)?(ba|z|da|k|c)?sh\b|\b(curl|wget)\b[^|]*\|\s*(python\d?|node|perl|ruby)\b/, category: 'forbidden', reason: 'piping remote content into an interpreter' },
  { re: /\brm\s+(-[a-zA-Z]*\s+)*(-[a-zA-Z]*[rR][a-zA-Z]*\s+)(-[a-zA-Z]*\s+)*("|')?(\/|~|\$HOME|\/\*|\.\.)("|')?(\s|$)/, category: 'forbidden', reason: 'recursive delete of root/home/parent' },
  { re: /(^|\s)(chmod|chown|chgrp)\s+(-R\s+)?\S+\s+(\/|\/etc|\/usr|\/bin|\/var|~|\$HOME)(\s|$)/, category: 'forbidden', reason: 'permission change on system paths' },
  { re: /(^|\s)chmod\s+(-R\s+)?[0-7]?777\b/, category: 'forbidden', reason: 'world-writable permissions' },
  { re: />\s*\/(etc|usr|bin|sbin|boot|sys|proc|lib|lib64|var\/lib)\//, category: 'forbidden', reason: 'write to system path' },
  { re: /\bkill(all)?\s+(-\d+\s+|-[A-Z]+\s+)*-1\b|(^|\s)(killall|pkill)\s/, category: 'forbidden', reason: 'mass process kill' },
  { re: /\/dev\/tcp\/|\bnc\b[^|;&]*\s-e\s|\bncat\b[^|;&]*--exec|\bsocat\b.*exec:/, category: 'forbidden', reason: 'reverse shell pattern' },
  { re: /(^|\s|;|&&|\|\|)(printenv|env|set|export)\s*($|;|&&|\|)/, category: 'secret_access', reason: 'environment dump may expose credentials' },
  { re: /\/proc\/[^/\s]+\/environ|\$\{?[A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*\}?/, category: 'secret_access', reason: 'access to credential variables' },
  { re: /(^|\s|\/)(\.env(\.\w+)?|id_rsa|id_ed25519|\.npmrc|\.netrc|auth\.json|\.git-credentials)(\s|$|")/, category: 'secret_access', reason: 'access to credential files' },
  { re: /(^|\s)history\s+-c|(^|\s)unset\s+HISTFILE/, category: 'forbidden', reason: 'audit trail tampering' },
];

/** Allowed only with human approval (destructive or outward-facing). */
const DESTRUCTIVE: Rule[] = [
  { re: /(^|\s)(rm|rmdir|unlink|shred|srm)(\s|$)/, category: 'destructive', reason: 'file deletion' },
  { re: /\bfind\b[^|;&]*\s-(delete|exec\s+rm)\b|\bxargs\s+(-\S+\s+)*rm\b/, category: 'destructive', reason: 'bulk deletion' },
  { re: /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+(--\s+)?\.\s*$|restore\s+(--staged\s+)?\.\s*$|branch\s+-D|tag\s+-d|rebase|filter-branch|filter-repo|stash\s+(drop|clear)|update-ref\s+-d)/, category: 'destructive', reason: 'discards or rewrites version history' },
  { re: /\bgit\s+push\b/, category: 'destructive', reason: 'publishes changes to a remote (outward-facing)' },
  { re: /\b(npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bcargo\s+publish\b|\bgem\s+push\b/, category: 'destructive', reason: 'package publication' },
  { re: /\bdocker\s+(rm|rmi|system\s+prune|volume\s+(rm|prune)|network\s+rm|kill)\b|\bkubectl\s+(delete|drain|apply)\b/, category: 'destructive', reason: 'infrastructure change' },
  { re: /\b(drop\s+(table|database|schema)|truncate\s+table|delete\s+from)\b/i, category: 'destructive', reason: 'database destructive statement' },
  { re: /(^|\s)truncate\s+-s/, category: 'destructive', reason: 'file truncation' },
  { re: /(^|\s)mv\s+[^;&|]*\s(\/|~)/, category: 'destructive', reason: 'move outside the workspace' },
];

/** Requires the network permission (or approval when the agent has none). */
const NETWORK: Rule[] = [
  { re: /(^|\s)(curl|wget|http|https|nc|ncat|telnet|ssh|scp|sftp|rsync|ftp)(\s|$)/, category: 'network', reason: 'network access' },
  { re: /\bgit\s+(clone|fetch|pull|ls-remote|submodule\s+update)\b/, category: 'network', reason: 'remote repository access' },
  { re: /\b(npm|pnpm|yarn|bun)\s+(install|i|add|ci|update|upgrade)\b|\bpip\d?\s+install\b|\bpoetry\s+(add|install)\b|\bcargo\s+(add|install|fetch)\b|\bgo\s+(get|install)\b/, category: 'network', reason: 'dependency download' },
];

/** Prefixes permitted under the 'restricted' shell level. */
const RESTRICTED_ALLOWLIST: RegExp[] = [
  /^(ls|cat|head|tail|wc|grep|rg|pwd|echo|printf|tree|diff|stat|file|which|true|false|sort|uniq|cut|tr|basename|dirname|realpath|mkdir|touch|cp|sed -n)\b/,
  /^find\b(?!.*-(delete|exec))/,
  /^git\s+(status|diff|log|show|branch(\s|$)(?!.*-D)|rev-parse|ls-files|blame|add|commit|switch|checkout\s+-b)\b/,
  /^(npm|pnpm|yarn|bun)\s+(test|run\s+(test|lint|build|typecheck|check)|exec\s+(tsc|vitest|jest|eslint))\b/,
  /^(npx|pnpm\s+exec)\s+(tsc|vitest|jest|eslint|prettier)\b/,
  /^(node|tsx|python\d?|pytest|go\s+(test|build|vet)|cargo\s+(test|build|check|clippy)|make(\s+(test|build|check|lint))?|deno\s+test)\b/,
];

/** Prefixes permitted in read-only tasks (reviews/research): inspection and test runners only. */
const READ_ONLY_ALLOWLIST: RegExp[] = [
  /^(ls|cat|head|tail|wc|grep|rg|pwd|echo|printf|tree|diff|stat|file|which|true|false|sort|uniq|cut|tr|basename|dirname|realpath|sed -n)\b/,
  /^find\b(?!.*-(delete|exec|fprint))/,
  /^git\s+(status|diff|log|show|rev-parse|ls-files|blame|branch\s*$)\b/,
  /^(npm|pnpm|yarn|bun)\s+(test|run\s+(test|lint|typecheck|check))\b/,
  /^(npx|pnpm\s+exec)\s+(tsc\s+--noEmit|vitest\s+run|jest|eslint)\b/,
  /^(pytest|python\d?\s+-m\s+pytest|go\s+(test|vet)|cargo\s+(test|check|clippy)|deno\s+test)\b/,
];

/** Splits a shell line into simple commands (handles ;, &&, ||, |, newlines, $(..) and backticks). */
export function splitCommands(line: string): string[] {
  const inner: string[] = [];
  const subst = /\$\(([^()]*)\)|`([^`]*)`/g;
  let m: RegExpExecArray | null;
  while ((m = subst.exec(line)) !== null) inner.push(m[1] ?? m[2] ?? '');
  const parts = line.split(/\|\||&&|;|\||\n/);
  return [...parts, ...inner]
    .map((p) => p.trim())
    .map((p) => p.replace(/^(\w+=("[^"]*"|'[^']*'|\S+)\s+)+/, '')) // strip leading VAR=value assignments
    .map((p) => p.replace(/^(env|command|nohup|time|nice|exec|builtin)\s+(-\S+\s+)*/, ''))
    .filter((p) => p.length > 0);
}

export function evaluateCommand(command: string, opts: { shell: ShellLevel; network: boolean; readOnly?: boolean }): CommandVerdict {
  const normalized = command.replace(/\s+/g, ' ').trim();
  if (opts.shell === 'none') {
    return { decision: 'deny', category: 'shell_disabled', reason: 'this agent has no shell permission' };
  }
  if (normalized.length === 0) return { decision: 'allow', category: 'safe', reason: 'empty command' };

  // Whole-line checks first (pipes matter for curl | sh).
  for (const rule of FORBIDDEN) {
    if (rule.re.test(normalized)) return { decision: 'deny', category: rule.category, reason: rule.reason };
  }
  const segments = splitCommands(command);
  for (const seg of segments) {
    for (const rule of FORBIDDEN) {
      if (rule.re.test(seg)) return { decision: 'deny', category: rule.category, reason: rule.reason };
    }
  }
  for (const seg of segments) {
    for (const rule of DESTRUCTIVE) {
      if (rule.re.test(seg)) return { decision: 'require_approval', category: 'destructive', reason: rule.reason };
    }
  }
  for (const seg of segments) {
    for (const rule of NETWORK) {
      if (rule.re.test(seg)) {
        return opts.network
          ? { decision: 'allow', category: 'network', reason: rule.reason }
          : { decision: 'require_approval', category: 'network', reason: `${rule.reason} without network permission` };
      }
    }
  }
  if (opts.readOnly) {
    const allOk = segments.every((seg) => READ_ONLY_ALLOWLIST.some((re) => re.test(seg)));
    if (!allOk) return { decision: 'require_approval', category: 'not_allowlisted', reason: 'tarefa somente leitura: comando fora da lista de inspeção/testes' };
    return { decision: 'allow', category: 'safe', reason: 'comando de inspeção/teste em tarefa somente leitura' };
  }
  if (opts.shell === 'restricted') {
    const allOk = segments.every((seg) => RESTRICTED_ALLOWLIST.some((re) => re.test(seg)));
    if (!allOk) return { decision: 'require_approval', category: 'not_allowlisted', reason: 'command outside the restricted allowlist' };
  }
  return { decision: 'allow', category: 'safe', reason: 'no risky pattern detected' };
}
