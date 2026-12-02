import path from 'node:path';
import type { App } from '../app.js';
import type { Agent, Project, Task } from '../repositories/index.js';
import type { PolicyDecision, PolicyGate } from '../providers/types.js';
import { evaluateCommand } from './command-guard.js';
import { PathGuard, type PathMode } from './path-guard.js';
import { sha256 } from '../lib/util.js';

/** Built-in Claude Code tools grouped by what they can do. Unknown tools are denied (fail closed). */
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const NETWORK_TOOLS = new Set(['WebFetch', 'WebSearch']);
const HARMLESS_TOOLS = new Set(['TodoWrite', 'Task', 'Agent', 'ExitPlanMode', 'BashOutput', 'KillShell', 'KillBash', 'ToolSearch', 'Skill']);
/** Our own coordination tools (handlers enforce their own checks). */
const AICC_READ_TOOLS = new Set(['search_memory', 'lookup_research', 'get_task_context', 'list_shared_files', 'read_file', 'list_files', 'search_web']);
const AICC_WRITE_TOOLS = new Set(['record_finding', 'write_file']);

export interface PolicyContext {
  agent: Agent;
  task: Task;
  project: Project;
  mode: 'read_only' | 'workspace_write';
}

/**
 * Single decision point for every agent action (ADR-0008): file access (PathGuard), shell commands
 * (CommandGuard), network, delegation. Destructive actions create an approval request; an approved
 * one-time grant for the exact same action is consumed on retry.
 */
export class PolicyEngine {
  private readonly guard: PathGuard;

  constructor(private readonly app: App) {
    this.guard = new PathGuard([app.config.workspacesDir]);
  }

  gate(ctx: PolicyContext): PolicyGate {
    return { evaluateToolCall: (tool, input) => this.evaluate(ctx, tool, input) };
  }

  async evaluate(ctx: PolicyContext, toolName: string, input: Record<string, unknown>): Promise<PolicyDecision> {
    const decision = await this.decide(ctx, toolName, input);
    if (decision.decision !== 'allow') {
      await this.app.repos.audit.log({
        actorType: 'agent',
        actorId: ctx.agent.id,
        action: decision.decision === 'deny' ? 'policy.denied' : 'policy.approval_requested',
        entityType: 'task',
        entityId: ctx.task.id,
        details: this.app.redactor.redact({ tool: toolName, input: summarizeInput(input), reason: decision.reason, approvalId: decision.approvalId ?? null }),
      });
    }
    return decision;
  }

  private async decide(ctx: PolicyContext, toolName: string, input: Record<string, unknown>): Promise<PolicyDecision> {
    const perms = ctx.agent.permissions;
    const tool = toolName.startsWith('mcp__aicc__') ? toolName.slice('mcp__aicc__'.length) : toolName;

    if (AICC_READ_TOOLS.has(tool)) {
      if ((tool === 'read_file' || tool === 'list_files') && !perms.fsRead) return deny('agente sem permissão de leitura de arquivos');
      if (tool === 'search_web' && !(perms.network && perms.webSearch)) return deny('agente sem permissão de pesquisa na web');
      if (tool === 'read_file' || tool === 'list_files') return this.checkPath(ctx, String(input['path'] ?? '.'), 'read');
      return allow('ferramenta de coordenação (leitura)');
    }
    if (AICC_WRITE_TOOLS.has(tool)) {
      if (tool === 'write_file') {
        if (!perms.fsWrite) return deny('agente sem permissão de escrita');
        if (ctx.mode === 'read_only') return deny('tarefa em modo somente leitura (revisão/pesquisa)');
        return this.checkPath(ctx, String(input['path'] ?? ''), 'write');
      }
      return allow('registro na memória compartilhada');
    }
    if (toolName.startsWith('mcp__')) return deny('servidor MCP não autorizado');

    if (READ_TOOLS.has(tool)) {
      if (!perms.fsRead) return deny('agente sem permissão de leitura de arquivos');
      const target = firstPath(input);
      return target ? this.checkPath(ctx, target, 'read') : allow('leitura no workspace');
    }
    if (WRITE_TOOLS.has(tool)) {
      if (!perms.fsWrite) return deny('agente sem permissão de escrita');
      if (ctx.mode === 'read_only') return deny('tarefa em modo somente leitura (revisão/pesquisa)');
      const target = firstPath(input);
      if (!target) return deny('caminho de arquivo ausente');
      return this.checkPath(ctx, target, 'write');
    }
    if (tool === 'Bash') {
      const command = String(input['command'] ?? '');
      const verdict = evaluateCommand(command, { shell: perms.shell, network: perms.network, readOnly: ctx.mode === 'read_only' });
      if (verdict.decision === 'allow') return allow(verdict.reason);
      if (verdict.decision === 'deny') return deny(`${verdict.category}: ${verdict.reason}`);
      return this.requireApproval(ctx, 'shell_command', command, `${verdict.reason}: ${command.slice(0, 200)}`, { command, category: verdict.category });
    }
    if (NETWORK_TOOLS.has(tool)) {
      if (!perms.network) return deny('agente sem permissão de rede');
      if (tool === 'WebFetch') {
        const url = String(input['url'] ?? '');
        if (!isPublicHttpUrl(url)) return deny('URL não permitida (somente http/https públicos)');
      }
      return allow('acesso à rede permitido ao agente');
    }
    if (HARMLESS_TOOLS.has(tool)) return allow('ferramenta interna do agente');
    return deny(`ferramenta desconhecida "${toolName}" (negada por padrão)`);
  }

  private checkPath(ctx: PolicyContext, target: string, mode: PathMode): PolicyDecision {
    const rel = path.isAbsolute(target) ? target : path.join(ctx.project.workspacePath, target);
    const v = this.guard.check(ctx.project.workspacePath, rel, mode);
    return v.allowed ? allow(`${mode} em ${v.relative || '.'}`) : deny(v.reason ?? 'caminho não permitido');
  }

  /** Destructive action: reuse an approved one-time grant, otherwise open (or reuse) a pending request. */
  async requireApproval(ctx: PolicyContext, actionType: string, exactAction: string, summary: string, details: Record<string, unknown>): Promise<PolicyDecision> {
    const actionKey = sha256(`${ctx.agent.id}|${actionType}|${exactAction}`);
    if (await this.app.repos.approvals.consumeGrant(actionKey, ctx.task.id)) {
      await this.app.repos.audit.log({ actorType: 'agent', actorId: ctx.agent.id, action: 'policy.grant_consumed', entityType: 'task', entityId: ctx.task.id, details: { actionType, summary } });
      return allow('aprovado por um humano (concessão de uso único)');
    }
    const approval = await this.app.repos.approvals.create({
      taskId: ctx.task.id,
      agentId: ctx.agent.id,
      actionType,
      actionKey,
      summary: this.app.redactor.redactString(summary),
      details: this.app.redactor.redact(details),
      risk: 'high',
    });
    this.app.bus.publish('approval.created', { approvalId: approval.id, taskId: ctx.task.id, agentId: ctx.agent.id, summary: approval.summary });
    return { decision: 'require_approval', reason: summary, approvalId: approval.id };
  }
}

function allow(reason: string): PolicyDecision {
  return { decision: 'allow', reason };
}
function deny(reason: string): PolicyDecision {
  return { decision: 'deny', reason };
}

function firstPath(input: Record<string, unknown>): string | null {
  for (const k of ['file_path', 'notebook_path', 'path']) {
    const v = input[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

function summarizeInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) out[k] = typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…` : v;
  return out;
}

/** Blocks SSRF to loopback/private/link-local/metadata addresses. */
export function isPublicHttpUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) return false;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return false;
  if (host === 'metadata.google.internal') return false;
  return true;
}
