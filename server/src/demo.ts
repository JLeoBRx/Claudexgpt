import type { App } from './app.js';
import { createRuntime, type Runtime } from './runtime.js';
import { SimulatedAdapter, type SimulatedOutcome } from './providers/simulated/adapter.js';
import type { AgentRunRequest } from './providers/types.js';
import type { AgentTurnOutput } from './domain/agent-output.js';

/**
 * DEMONSTRATION MODE (ADR-0009): binds the three agents to clearly-labelled SIMULATED providers
 * and scripts the scenarios from the specification (dialogue, usage limit → handoff, review,
 * approval). Refused in production. Use a dedicated database: agent bindings are changed.
 */
export async function setupDemo(app: App): Promise<{ runtime: Runtime; sim: SimulatedAdapter }> {
  if (app.config.isProduction) throw new Error('modo demonstração não é permitido em produção');
  if (!app.config.env.AICC_ENABLE_SIMULATED_PROVIDER) throw new Error('defina AICC_ENABLE_SIMULATED_PROVIDER=true para o modo demonstração');
  const names = { claude: 'Claude', chatgpt: 'ChatGPT', codex: 'Codex' } as const;
  for (const [agentId, name] of Object.entries(names)) {
    await app.repos.providers.upsert({ id: `sim_${agentId}`, kind: 'simulated', displayName: `SIMULADO — ${name}`, enabled: true, isSimulated: true, config: { demo: true }, credentialRef: null });
    await app.repos.agents.update(agentId, { providerId: `sim_${agentId}` });
  }
  const sim = new SimulatedAdapter();
  const calls = new Map<string, number>();
  const nth = (req: AgentRunRequest) => {
    const k = `${req.agent.id}:${req.taskId}`;
    const n = (calls.get(k) ?? 0) + 1;
    calls.set(k, n);
    return n;
  };
  /** The task's own description (the prompt also contains conversation history, which must not drive the script). */
  const own = (req: AgentRunRequest) => req.prompt.split('## Descrição')[1]?.split('## Critérios')[0] ?? '';
  const done = (o: Partial<AgentTurnOutput>, extra: Partial<SimulatedOutcome> = {}): SimulatedOutcome => ({ delayMs: 1800, output: { status: 'completed', summary: '', result: '', ...o }, ...extra });

  sim.setHandler('sim_claude', (req) => {
    const n = nth(req);
    const p = req.prompt;
    if (p.includes('Construir serviço de pedidos') && n === 1) {
      const resetsAt = Math.floor(Date.now() / 1000) + 120;
      return {
        delayMs: 2500,
        writeFiles: { 'pedidos/schema.sql': 'CREATE TABLE pedidos (id uuid primary key, total numeric not null);\n' },
        claudeStream: [
          { type: 'system', subtype: 'init', session_id: 'demo-claude-session', model: 'simulado' },
          { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ content: 'Modelar esquema de pedidos', status: 'completed' }, { content: 'Implementar API REST', status: 'in_progress' }, { content: 'Escrever testes', status: 'pending' }] } }] } },
          { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' }, seven_day: { utilization: 0.62, resetsAt: resetsAt + 86400 * 3, status: 'allowed' } } } },
          { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your session limit" }] } },
          { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: "You've hit your session limit", session_id: 'demo-claude-session', total_cost_usd: 0.08, usage: { input_tokens: 5200, output_tokens: 900 } },
        ],
      };
    }
    if (p.includes('Escolher biblioteca de filas')) {
      if (n === 1) return done({ status: 'needs_input', summary: 'Pedindo pesquisa ao ChatGPT', messages: [{ to: 'chatgpt', kind: 'request_analysis', content: 'Preciso descobrir qual biblioteca é mais adequada para implementar esta funcionalidade.', expects_reply: true }] });
      if (n === 2) return done({ status: 'needs_input', summary: 'Pedindo análise da primeira alternativa', messages: [{ to: 'chatgpt', kind: 'request_analysis', content: 'Analise a documentação da primeira alternativa e identifique possíveis problemas.', expects_reply: true }] });
      return done({ summary: 'Decisão tomada', result: 'Vou implementar a solução considerando essas limitações.', decisions: [{ title: 'Fila sobre PostgreSQL', decision: 'Usar a segunda alternativa recomendada pelo ChatGPT', rationale: 'Evita dependência extra e as duas limitações encontradas' }], messages: [{ to: 'chatgpt', kind: 'conclusion', content: 'Vou implementar a solução considerando essas limitações.', expects_reply: false }] });
    }
    if (p.includes('Limpar artefatos antigos')) {
      if (n === 1) return { delayMs: 1200, toolCalls: [{ name: 'Bash', args: { command: 'rm -r build/antigo' } }], output: { status: 'blocked', summary: 'Preciso apagar build/antigo — aguardando aprovação humana', result: '' } };
      return done({ summary: 'Limpeza concluída após aprovação', result: 'Diretório build/antigo removido.' }, { toolCalls: [{ name: 'Bash', args: { command: 'rm -r build/antigo' } }] });
    }
    if (req.mode === 'workspace_write') {
      return done({ summary: `Implementação concluída (iteração ${n})`, result: n > 1 && p.includes('Revisão recebida') ? 'Ajustei o código conforme a revisão do Codex: validação de entrada adicionada.' : 'Implementação entregue com testes.', completed_steps: ['Analisar requisitos', 'Implementar', 'Testar'], files_changed: ['src/servico.ts'], next_steps: ['Configurar CI', 'Adicionar métricas'] }, { writeFiles: { 'src/servico.ts': `// versão ${n}\nexport function criarPedido(total: number) {\n  ${n > 1 ? 'if (!(total > 0)) throw new Error("total inválido");\n  ' : ''}return { total };\n}\n` }, events: [{ type: 'todo', items: [{ text: 'Analisar requisitos', status: 'completed' }, { text: 'Implementar', status: 'completed' }, { text: 'Testar', status: 'completed' }] }] });
    }
    return done({ summary: 'Análise concluída', result: `Plano preparado para: ${req.prompt.match(/título: (.*)/)?.[1] ?? 'tarefa'}` });
  });

  const reviewOutcome = (req: AgentRunRequest): Partial<AgentTurnOutput> => {
    const approved = req.prompt.includes('validação de entrada adicionada');
    return { summary: approved ? 'Revisão: aprovado' : 'Revisão: correções necessárias', result: approved ? 'Correção adequada; testes passam.' : 'Falta validação de entrada em criarPedido().', review: { verdict: approved ? 'approved' : 'changes_requested', comments: approved ? 'Correção adequada; testes passam.' : 'Falta validação de entrada em criarPedido().' } };
  };

  sim.setHandler('sim_chatgpt', (req) => {
    const p = req.prompt;
    if (p.includes('Trabalho a revisar')) return done(reviewOutcome(req));
    if (p.includes('Continuidade — você está assumindo esta tarefa')) {
      return done({ summary: 'Continuei o trabalho do Claude sem refazer o esquema', result: 'API REST de pedidos implementada sobre o esquema criado pelo Claude; testes escritos.', completed_steps: ['Implementar API REST', 'Escrever testes'], files_changed: ['pedidos/api.ts', 'pedidos/api.test.ts'] }, { writeFiles: { 'pedidos/api.ts': 'export const rotas = ["/pedidos"];\n', 'pedidos/api.test.ts': 'test("rotas", () => {});\n' } });
    }
    if (own(req).includes('Preciso descobrir qual biblioteca')) {
      return done({ result: 'Pesquisei três alternativas. A primeira apresenta melhor compatibilidade com a arquitetura atual.', findings: [{ question: 'Qual biblioteca de fila usar em Node.js com PostgreSQL?', answer: 'Alternativas: pg-boss (PostgreSQL), BullMQ (Redis), Graphile Worker (PostgreSQL).', summary: 'pg-boss e Graphile Worker usam PostgreSQL; BullMQ exige Redis.', sources: [{ url: 'https://github.com/timgit/pg-boss', title: 'pg-boss' }, { url: 'https://docs.bullmq.io/', title: 'BullMQ docs' }, { url: 'https://worker.graphile.org/', title: 'Graphile Worker' }], confidence: 0.75 }] }, { verifiedSources: [{ url: 'https://github.com/timgit/pg-boss', title: 'pg-boss' }, { url: 'https://docs.bullmq.io/', title: 'BullMQ' }] });
    }
    if (own(req).includes('Analise a documentação da primeira alternativa')) {
      return done({ result: 'Encontrei duas limitações. Recomendo considerar a segunda alternativa.', issues: [{ title: 'Limitações da primeira alternativa', description: 'Retenção de jobs e agendamento exigem configuração extra.', severity: 'medium' }] });
    }
    return done({ summary: 'Pesquisa concluída', result: 'Relatório entregue com fontes.' });
  });

  sim.setHandler('sim_codex', (req) => {
    const n = nth(req);
    const isReview = req.prompt.includes('Trabalho a revisar');
    const r = isReview ? reviewOutcome(req) : null;
    const final = { status: 'completed', summary: r?.summary ?? 'Implementação e testes concluídos', result: r?.result ?? 'Implementado e testado (12 testes passando).', completed_steps: [], remaining_steps: [], files_changed: [], messages: [], delegations: [], findings: [], decisions: [], issues: [], next_steps: [], review: r?.review ?? null };
    return {
      delayMs: 1500,
      ...(!isReview && req.mode === 'workspace_write' ? { writeFiles: { 'src/codex-implementacao.ts': `// gerado pelo Codex (simulado), execução ${n}\nexport const ok = true;\n` } } : {}),
      codexEvents: [
        { type: 'thread.started', thread_id: `demo-codex-${req.taskId.slice(0, 8)}-${n}` },
        { type: 'turn.started' },
        { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'npm test', aggregated_output: '12 passing', exit_code: 0, status: 'completed' } },
        { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: JSON.stringify(final) } },
        { type: 'turn.completed', usage: { input_tokens: 8400, cached_input_tokens: 6000, output_tokens: 420, reasoning_output_tokens: 0 } },
      ],
    };
  });

  const runtime = await createRuntime(app, { adapterOverrides: { simulated: sim } });
  return { runtime, sim };
}

export async function seedDemoTasks(app: App): Promise<void> {
  if ((await app.repos.tasks.list({ limit: 1 })).length > 0) return;
  const project = await app.tasks.createProject({ name: 'Loja Demo', description: 'Projeto de demonstração (agentes SIMULADOS).' });
  await app.repos.memory.add({ projectId: project.id, kind: 'objective', title: 'Lançar o serviço de pedidos', content: 'API de pedidos com testes e revisão de código.' });
  await app.repos.memory.add({ projectId: project.id, kind: 'technology', title: 'Node.js + PostgreSQL', content: '' });
  await app.tasks.create({ projectId: project.id, title: 'Escolher biblioteca de filas', description: 'Escolher e justificar a biblioteca de filas do serviço.', type: 'architecture', preferredAgentId: 'claude' });
  const later = await app.tasks.create({ projectId: project.id, title: 'Construir serviço de pedidos', description: 'Esquema, API REST e testes.', type: 'implementation', preferredAgentId: 'claude', priority: 40 });
  // Starts after the other scenarios so Claude's usage limit (and the handoff) happens last.
  await app.repos.tasks.update(later.id, { availableAt: new Date(Date.now() + 45_000) });
  await app.tasks.create({ projectId: project.id, title: 'Implementar criação de pedidos', description: 'Função criarPedido com validação.', type: 'implementation', preferredAgentId: 'claude', requiresReview: true });
  await app.tasks.create({ projectId: project.id, title: 'Limpar artefatos antigos', description: 'Remover build/antigo.', type: 'implementation', preferredAgentId: 'claude' });
}
