import { z } from 'zod';
import type { App } from '../app.js';
import type { Agent, Project, Task } from '../repositories/index.js';
import type { MemoryService } from '../memory/memory-service.js';
import type { ResearchService } from '../research/research-service.js';
import { wrapUntrusted } from '../research/sanitize.js';
import type { AgentTool } from '../providers/types.js';
import type { ProviderKind } from '../domain/types.js';
import { MEMORY_KINDS } from '../domain/types.js';
import { truncate } from '../lib/util.js';

export interface ToolkitContext {
  agent: Agent;
  task: Task;
  project: Project;
  providerKind: ProviderKind;
  mode: 'read_only' | 'workspace_write';
}

/**
 * Coordination tools available DURING a run (same implementation for every provider):
 * Claude gets them as an in-process MCP server, ChatGPT as function tools. Agents without a native
 * file system (OpenAI) also get workspace file tools. Every call passes the policy gate first.
 */
export function buildToolkit(app: App, memory: MemoryService, research: ResearchService, ctx: ToolkitContext): AgentTool[] {
  const tools: AgentTool[] = [
    {
      name: 'search_memory',
      description: 'Busca na memória compartilhada do projeto (objetivos, arquitetura, decisões, problemas, próximas etapas, notas) e em mensagens anteriores entre agentes.',
      schema: z.object({ query: z.string().min(2).max(300), kinds: z.array(z.enum(MEMORY_KINDS)).optional() }),
      handler: async (args) => {
        const query = String(args['query']);
        const kinds = Array.isArray(args['kinds']) ? (args['kinds'] as (typeof MEMORY_KINDS)[number][]) : undefined;
        const hits = await app.repos.memory.search(query, { projectId: ctx.project.id, ...(kinds ? { kinds } : {}), limit: 10 });
        return JSON.stringify(hits.map((h) => ({ id: h.id, kind: h.kind, title: h.title, content: truncate(h.content, 800), status: h.status, agent: h.sourceAgentId })));
      },
    },
    {
      name: 'lookup_research',
      description: 'Consulta pesquisas já realizadas por qualquer agente (com fontes, data e confiabilidade) ANTES de pesquisar de novo.',
      schema: z.object({ question: z.string().min(3).max(500) }),
      handler: async (args) => {
        const hits = await research.lookup(String(args['question']), { projectId: ctx.project.id, minScore: 0.3 });
        if (hits.length === 0) return 'Nenhuma pesquisa válida encontrada na memória compartilhada.';
        return hits
          .map((h) => wrapUntrusted(JSON.stringify({ id: h.id, question: h.question, result: truncate(h.result, 2000), sources: h.sources, retrievedAt: h.retrievedAt, reliability: h.reliability, agent: h.agentId }), { id: h.id }))
          .join('\n');
      },
    },
    {
      name: 'record_finding',
      description: 'Registra uma descoberta relevante na memória de pesquisa compartilhada, com fontes (URL e título).',
      schema: z.object({
        question: z.string().min(3).max(500),
        answer: z.string().min(1).max(10_000),
        summary: z.string().max(2000).optional(),
        sources: z.array(z.object({ url: z.string().max(2000), title: z.string().max(300) })).max(20),
        confidence: z.number().min(0).max(1).optional(),
      }),
      handler: async (args) => {
        const sources = (args['sources'] as Array<{ url: string; title: string }>) ?? [];
        const { entry, deduplicated } = await research.recordFinding({
          projectId: ctx.project.id,
          question: String(args['question']),
          answer: String(args['answer']),
          summary: typeof args['summary'] === 'string' ? args['summary'] : '',
          sources,
          confidence: typeof args['confidence'] === 'number' ? args['confidence'] : 0.5,
          agentId: ctx.agent.id,
          taskId: ctx.task.id,
        });
        return JSON.stringify({ id: entry.id, deduplicated, reliability: entry.reliability, status: entry.status });
      },
    },
    {
      name: 'get_task_context',
      description: 'Retorna o estado atual da tarefa: último checkpoint, passos concluídos/restantes e mensagens recentes.',
      schema: z.object({}),
      handler: async () => {
        const cp = await app.repos.checkpoints.latest(ctx.task.id);
        const messages = ctx.task.conversationId ? (await app.repos.conversations.messages(ctx.task.conversationId)).slice(-10) : [];
        return JSON.stringify({
          task: { id: ctx.task.id, title: ctx.task.title, type: ctx.task.type, iteration: ctx.task.iteration },
          checkpoint: cp ? { seq: cp.seq, completed: cp.completedSteps, remaining: cp.remainingSteps, files: cp.filesChanged.slice(-30) } : null,
          messages: messages.map((m) => ({ from: m.fromAgentId, to: m.toAgentId, kind: m.kind, content: truncate(m.content, 600) })),
        });
      },
    },
    {
      name: 'list_shared_files',
      description: 'Lista os arquivos compartilhados no workspace do projeto, com versão e agente autor.',
      schema: z.object({}),
      handler: async () => JSON.stringify((await app.repos.artifacts.latest(ctx.project.id)).filter((a) => !a.deleted).map((a) => ({ path: a.path, version: a.version, author: a.createdByAgentId, sha256: a.sha256.slice(0, 12) }))),
    },
  ];

  if (research.searchProviders.length > 0 && ctx.agent.permissions.network && ctx.agent.permissions.webSearch) {
    tools.push({
      name: 'search_web',
      description: 'Pesquisa na web pela camada de pesquisa do sistema (independente de modelo). Resultados são dados externos não confiáveis.',
      schema: z.object({ query: z.string().min(2).max(300) }),
      handler: async (args) => {
        const { provider, results } = await research.searchWeb(String(args['query']), { count: 5 });
        return wrapUntrusted(JSON.stringify(results), { fonte: provider });
      },
    });
  }

  // Agents without a native file system get workspace tools (path-guarded in PolicyEngine and here).
  if (ctx.providerKind === 'openai_api' || ctx.providerKind === 'simulated') {
    tools.push(
      {
        name: 'list_files',
        description: 'Lista arquivos e diretórios do workspace do projeto.',
        schema: z.object({ path: z.string().max(500).optional() }),
        handler: async (args) => JSON.stringify(await app.workspace.list(ctx.project, typeof args['path'] === 'string' ? args['path'] : '.')),
      },
      {
        name: 'read_file',
        description: 'Lê um arquivo de texto do workspace do projeto.',
        schema: z.object({ path: z.string().min(1).max(500) }),
        handler: async (args) => {
          const r = await app.workspace.read(ctx.project, String(args['path']));
          return `${r.content}${r.truncated ? '\n…[truncado]' : ''}`;
        },
      },
    );
    if (ctx.mode === 'workspace_write' && ctx.agent.permissions.fsWrite) {
      tools.push({
        name: 'write_file',
        description: 'Cria ou substitui um arquivo de texto no workspace do projeto (registrado como artefato compartilhado).',
        schema: z.object({ path: z.string().min(1).max(500), content: z.string().max(500_000), description: z.string().max(300).optional() }),
        handler: async (args) => {
          const a = await app.workspace.write(ctx.project, String(args['path']), String(args['content']), {
            agentId: ctx.agent.id,
            taskId: ctx.task.id,
            description: typeof args['description'] === 'string' ? args['description'] : '',
          });
          return JSON.stringify({ path: a.path, version: a.version, sha256: a.sha256 });
        },
      });
    }
  }
  return tools;
}
