/**
 * Testes obrigatórios 7–11 e 13 — SIMULADOS sobre infraestrutura REAL. As falhas do Claude usam o
 * formato real do stream do Claude Code (rate_limit_event "rejected", assistant.error, result) e
 * passam pelo parser/classificador reais.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createScenario, out, waitUntil, type Scenario } from '../helpers/scenario.js';
import { claudeUsageLimitStream } from '../helpers/fixtures.js';

let s: Scenario | null = null;
afterEach(async () => {
  await s?.cleanup();
  s = null;
});

describe('Teste 7 — Salvamento de checkpoints', () => {
  it('salva checkpoints de progresso e de conclusão com passos, arquivos e manifesto', async () => {
    s = await createScenario();
    const todoEvents = Array.from({ length: 45 }, (_, i) => ({ type: 'text' as const, text: `passo intermediário ${i}` }));
    s.setHandler('claude', () => ({
      events: [{ type: 'todo', items: [{ text: 'Etapa A', status: 'completed' }, { text: 'Etapa B', status: 'in_progress' }] }, ...todoEvents],
      writeFiles: { 'lib/a.ts': 'export const a = 1;\n' },
      output: out({ summary: 'ok', completed_steps: ['Etapa A', 'Etapa B'], files_changed: ['lib/a.ts'] }),
    }));
    const task = await s.app.tasks.create({ title: 'Tarefa longa', description: 'muitos eventos', type: 'implementation', preferredAgentId: 'claude' });
    await s.waitForTask(task.id, ['completed']);
    const cps = await s.app.repos.checkpoints.list(task.id);
    expect(cps.map((c) => c.reason)).toEqual(expect.arrayContaining(['progress', 'completion']));
    expect(cps.map((c) => c.seq)).toEqual([...cps.map((c) => c.seq)].sort((a, b) => a - b));
    const progress = cps.find((c) => c.reason === 'progress')!;
    expect(progress.todo).toEqual([{ text: 'Etapa A', status: 'completed' }, { text: 'Etapa B', status: 'in_progress' }]);
    expect(progress.completedSteps).toContain('Etapa A');
    const final = cps.at(-1)!;
    expect(final.filesChanged).toContain('lib/a.ts');
    expect(Object.keys(final.workspaceManifest)).toContain('lib/a.ts');
    expect(final.providerSession?.providerId).toBe('sim_claude');
  });
});

describe('Testes 8 e 9 — Rate limit do Claude e transferência automática para o ChatGPT', () => {
  it('detecta limite de uso (não auth/rede), salva estado, transfere e o ChatGPT continua do ponto certo', async () => {
    s = await createScenario();
    const resetsAt = Math.floor(Date.now() / 1000) + 3600; // 1h ahead
    s.setHandler('claude', () => ({ writeFiles: { 'src/schema.sql': 'CREATE TABLE x();\n' }, claudeStream: claudeUsageLimitStream(resetsAt) }));
    s.setHandler('chatgpt', (req) => ({
      output: out({
        summary: 'Continuei de onde o Claude parou',
        result: req.prompt.includes('[x] Criar esquema') && req.prompt.includes('[ ] Implementar API') ? 'Implementei a API e os testes (sem refazer o esquema)' : 'CONTEXTO DE HANDOFF AUSENTE',
        completed_steps: ['Implementar API', 'Escrever testes'],
      }),
    }));
    const task = await s.app.tasks.create({ title: 'Construir serviço de pedidos', description: 'Esquema, API e testes', type: 'implementation', preferredAgentId: 'claude' });
    const done = await s.waitForTask(task.id, ['completed']);

    // Teste 8: classificação correta
    const attempts = await s.app.repos.tasks.attempts(task.id);
    expect(attempts[0]).toMatchObject({ agentId: 'claude', status: 'failed', errorCategory: 'usage_limit', retryable: false });
    const provider = (await s.app.repos.providers.get('sim_claude'))!;
    expect(provider.healthState).toBe('usage_limited');
    expect(Math.round(provider.availableAt!.getTime() / 1000)).toBe(resetsAt);
    const errors = await s.app.repos.providers.recentErrors('sim_claude');
    expect(errors[0]).toMatchObject({ category: 'usage_limit', isSimulated: true });
    expect(errors.some((e) => e.category === 'auth' || e.category === 'network')).toBe(false);

    // Teste 9: transferência com contexto
    expect(done.assignedAgentId).toBe('chatgpt');
    expect(done.excludedAgents).toContain('claude');
    expect(done.result).toBe('Implementei a API e os testes (sem refazer o esquema)');
    const handoffs = await s.app.repos.checkpoints.handoffs(task.id);
    expect(handoffs[0]).toMatchObject({ fromAgentId: 'claude', toAgentId: 'chatgpt', reasonCategory: 'usage_limit' });
    expect(handoffs[0]!.acceptedAt).not.toBeNull();
    const interruption = (await s.app.repos.checkpoints.list(task.id)).find((c) => c.reason === 'interruption')!;
    expect(interruption.completedSteps).toEqual(['Criar esquema']);
    expect(interruption.remainingSteps).toEqual(['Implementar API', 'Escrever testes']);
    expect(interruption.filesChanged).toContain('src/schema.sql');
    const chatgptPrompt = s.sim.requests.find((r) => r.agentId === 'chatgpt')!.prompt;
    expect(chatgptPrompt).toContain('Continuidade — você está assumindo esta tarefa');
    expect(chatgptPrompt).toContain('src/schema.sql');
    const msgs = await s.app.repos.conversations.messages(done.conversationId!);
    expect(msgs.some((m) => m.kind === 'handoff' && m.content.includes('usage_limit'))).toBe(true);
    const decision = (await s.app.repos.tasks.events(task.id)).find((e) => e.type === 'decision');
    expect(decision?.summary).toContain('usage_limit → fallback');
  });

  it('erro transitório curto (429 com Retry-After) re-tenta no mesmo agente com backoff, sem transferir', async () => {
    s = await createScenario();
    s.setHandler('chatgpt', (_req, { call }) => (call === 1 ? { httpError: { status: 429, code: 'rate_limit_exceeded', message: 'Rate limit reached for requests', retryAfterMs: 300 } } : { output: out({ result: 'ok após retry' }) }));
    const task = await s.app.tasks.create({ title: 'Relatório curto', description: 'x', type: 'report', preferredAgentId: 'chatgpt' });
    const done = await s.waitForTask(task.id, ['completed']);
    expect(done.assignedAgentId).toBe('chatgpt');
    const attempts = await s.app.repos.tasks.attempts(task.id);
    expect(attempts.map((a) => [a.agentId, a.status, a.errorCategory])).toEqual([
      ['chatgpt', 'failed', 'rate_limit'],
      ['chatgpt', 'succeeded', null],
    ]);
    expect(await s.app.repos.checkpoints.handoffs(task.id)).toHaveLength(0);
  });

  it('erro de autenticação não é re-tentado: transfere e sinaliza ação humana', async () => {
    s = await createScenario();
    s.setHandler('codex', () => ({ codexEvents: [{ type: 'thread.started', thread_id: 't' }, { type: 'error', message: 'Reconnecting... 2/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header)' }] }));
    s.setHandler('claude', () => ({ output: out({ result: 'corrigido pelo Claude' }) }));
    const task = await s.app.tasks.create({ title: 'Corrigir bug no parser', description: 'x', type: 'bugfix', preferredAgentId: 'codex' });
    const done = await s.waitForTask(task.id, ['completed']);
    expect(done.assignedAgentId).toBe('claude');
    const attempts = await s.app.repos.tasks.attempts(task.id);
    expect(attempts[0]).toMatchObject({ agentId: 'codex', errorCategory: 'auth', retryable: false });
    expect((await s.app.repos.providers.get('sim_codex'))!.healthState).toBe('auth_error');
    expect((await s.app.repos.audit.list({ action: 'provider.needs_attention' })).length).toBeGreaterThan(0);
  });

  it('sem nenhum agente disponível, a tarefa fica interrompida aguardando (sem perder estado)', async () => {
    s = await createScenario();
    for (const p of ['sim_claude', 'sim_chatgpt', 'sim_codex']) await s.app.repos.providers.update(p, { healthState: 'usage_limited', availableAt: new Date(Date.now() + 3_600_000) });
    const task = await s.app.tasks.create({ title: 'Qualquer coisa', description: 'x', type: 'general' });
    const t = await s.waitForTask(task.id, ['interrupted']);
    expect(t.errorMessage).toContain('aguardando agente disponível');
    expect(t.attempts).toBe(0);
  });
});

describe('Teste 10 — Recuperação de uma tarefa interrompida', () => {
  it('worker que "morreu" (lease expirado) → tarefa recuperada do checkpoint e concluída', async () => {
    s = await createScenario({ startWorker: false });
    const task = await s.app.tasks.create({ title: 'Migrar banco', description: 'passos 1..3', type: 'implementation', preferredAgentId: 'claude' });
    // Simulate a crash mid-run: a progress checkpoint exists and the lease of a dead worker expired.
    await s.app.repos.checkpoints.add({ taskId: task.id, agentId: 'claude', attemptId: null, reason: 'progress', summary: 'meio do caminho', completedSteps: ['Passo 1'], remainingSteps: ['Passo 2', 'Passo 3'], todo: [], filesChanged: ['migrations/001.sql'], workspaceManifest: {}, providerSession: { providerId: 'sim_claude', agentId: 'claude', sessionId: 'sess-dead' }, partialOutput: '' });
    await s.app.pool.query(`UPDATE tasks SET status = 'running', lease_owner = 'crashed-worker', lease_expires_at = now() - interval '5 seconds', attempts = 1, assigned_agent_id = 'claude', provider_session = $2 WHERE id = $1`, [task.id, JSON.stringify({ providerId: 'sim_claude', agentId: 'claude', sessionId: 'sess-dead' })]);
    s.setHandler('claude', (req) => ({ output: out({ result: req.prompt.includes('[x] Passo 1') && req.resumeSessionId === 'sess-dead' ? 'retomado do checkpoint com a mesma sessão' : 'sem contexto' }) }));
    await s.start();
    const done = await s.waitForTask(task.id, ['completed']);
    expect(done.result).toBe('retomado do checkpoint com a mesma sessão');
    const reasons = (await s.app.repos.checkpoints.list(task.id)).map((c) => c.reason);
    expect(reasons).toEqual(['progress', 'recovery', 'completion']);
    expect((await s.app.repos.audit.list({ action: 'task.recovered', entityId: task.id })).length).toBe(1);
  });

  it('desligamento gracioso do worker → tarefa re-enfileirada e continuada por outro worker', async () => {
    s = await createScenario();
    let firstRun = true;
    s.setHandler('claude', (req) => {
      if (firstRun) {
        firstRun = false;
        return { events: [{ type: 'todo', items: [{ text: 'Parte 1', status: 'completed' }, { text: 'Parte 2', status: 'pending' }] }], hang: true };
      }
      return { output: out({ result: req.prompt.includes('[x] Parte 1') ? 'continuou após reinício' : 'perdeu contexto' }) };
    });
    const task = await s.app.tasks.create({ title: 'Processo longo', description: 'x', type: 'implementation', preferredAgentId: 'claude' });
    await waitUntil(async () => s!.runtime.worker.activeTaskIds.includes(task.id), 10_000, 'task running');
    await waitUntil(async () => (await s!.app.repos.tasks.events(task.id)).some((e) => e.type === 'todo'), 10_000, 'todo event');
    await s.stop(); // graceful shutdown: aborts, checkpoints, re-queues
    const requeued = await s.app.repos.tasks.get(task.id);
    expect(requeued?.status).toBe('queued');
    expect((await s.app.repos.checkpoints.list(task.id)).some((c) => c.reason === 'shutdown')).toBe(true);
    await s.start(); // "new" worker process
    const done = await s.waitForTask(task.id, ['completed']);
    expect(done.result).toBe('continuou após reinício');
  });
});

describe('Teste 11 — Retorno do Claude após indisponibilidade', () => {
  it('coordenação vai para o ChatGPT durante o limite e volta ao Claude quando ele se recupera', async () => {
    s = await createScenario();
    const resetsAt = Math.floor(Date.now() / 1000) + 2; // window ends in ~2s
    s.setHandler('claude', (_req, { call }) => (call === 1 ? { claudeStream: claudeUsageLimitStream(resetsAt) } : { output: out({ result: 'Claude de volta' }) }));
    s.setHandler('chatgpt', () => ({ output: out({ result: 'feito pelo ChatGPT' }) }));
    const t1 = await s.app.tasks.create({ title: 'Planejar sprint', description: 'x', type: 'planning' });
    await s.waitForTask(t1.id, ['completed']);
    const project = (await s.app.repos.projects.bySlug('geral'))!;
    await waitUntil(async () => (await s!.app.repos.audit.list({ action: 'coordinator.transferred' })).length > 0, 5_000, 'coordinator transfer');
    // Claude's window ends → health monitor recovers it → coordination is handed back.
    await waitUntil(async () => (await s!.app.repos.projects.get(project.id))!.coordinatorAgentId === 'claude' && (await s!.app.repos.audit.list({ action: 'coordinator.restored' })).length > 0, 10_000, 'coordinator restored');
    expect((await s.app.repos.providers.get('sim_claude'))!.healthState).toBe('available');
    const coordination = (await s.app.repos.conversations.list({ projectId: project.id })).find((c) => c.topic.startsWith('Coordenação'))!;
    const kinds = (await s.app.repos.conversations.messages(coordination.id)).map((m) => m.kind);
    expect(kinds).toEqual(expect.arrayContaining(['handoff', 'handback']));
    // New coordination work routes to Claude again.
    const t2 = await s.app.tasks.create({ title: 'Planejar próxima sprint', description: 'x', type: 'planning' });
    const done2 = await s.waitForTask(t2.id, ['completed']);
    expect(done2.assignedAgentId).toBe('claude');
    expect(done2.result).toBe('Claude de volta');
  });
});

describe('Teste 13 — Persistência após reinicialização', () => {
  it('estado sobrevive ao encerramento do processo e a fila continua em uma nova instância', async () => {
    s = await createScenario({ startWorker: false });
    const t = await s.app.tasks.create({ title: 'Persistir', description: 'x', type: 'general', preferredAgentId: 'claude' });
    await s.runtime.memory.add({ projectId: t.projectId, kind: 'decision', title: 'Usar PostgreSQL', content: 'fila e memória' }, { type: 'user', id: 'tester' });
    await s.runtime.research.recordFinding({ projectId: null, question: 'pergunta persistida', answer: 'resposta', sources: [{ url: 'https://www.postgresql.org/docs/', title: 'docs' }], confidence: 0.7, agentId: 'chatgpt', taskId: null });
    const dbInfo = { name: s.ctx.dbName, url: s.ctx.dbUrl };
    const dataDir = s.ctx.dataDir;
    await s.runtime.worker.stop();
    await s.app.close(); // process "dies"

    const s2 = await createScenario({ startWorker: false, reuse: { reuseDb: dbInfo, dataDir } });
    try {
      expect((await s2.app.repos.tasks.get(t.id))?.status).toBe('queued');
      expect((await s2.app.repos.memory.list({ projectId: t.projectId! })).some((m) => m.title === 'Usar PostgreSQL')).toBe(true);
      expect((await s2.app.repos.research.list()).some((r) => r.question === 'pergunta persistida')).toBe(true);
      expect((await s2.app.repos.conversations.messages(t.conversationId!)).length).toBeGreaterThan(0);
      s2.setHandler('claude', () => ({ output: out({ result: 'processado após reinício' }) }));
      await s2.start();
      expect((await s2.waitForTask(t.id, ['completed'])).result).toBe('processado após reinício');
    } finally {
      await s2.runtime.worker.stop();
      await s2.app.close();
      await s.ctx.cleanup();
      s = null;
    }
  });
});
