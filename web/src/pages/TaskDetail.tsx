import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, post, type Agent, type TaskDetail } from '../api';
import { AgentLabel, Card, Empty, ErrorNote, fmtDateTime, fmtInt, fmtTime, fmtUsd, TaskBadge, timeAgo } from '../components/ui';
import { TYPE_LABELS } from './Tasks';

const TABS = ['Linha do tempo', 'Tentativas', 'Roteamento', 'Checkpoints', 'Transferências', 'Subtarefas', 'Mensagens'] as const;

export function TaskDetailPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const [tab, setTab] = useState<(typeof TABS)[number]>('Linha do tempo');
  const [transferTo, setTransferTo] = useState('');
  const detail = useQuery({ queryKey: ['task', id], queryFn: () => api<TaskDetail>(`/tasks/${id}`), refetchInterval: 5_000 });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<Agent[]>('/agents') });
  const action = useMutation({
    mutationFn: (a: { kind: 'cancel' | 'retry' | 'transfer'; agentId?: string }) =>
      post(`/tasks/${id}/${a.kind}`, a.kind === 'transfer' ? { agentId: a.agentId } : {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['task', id] }),
  });
  const d = detail.data;
  if (!d) return detail.error ? <ErrorNote error={detail.error} /> : <Empty>Carregando…</Empty>;
  const t = d.task;
  const active = !['completed', 'failed', 'cancelled'].includes(t.status);
  return (
    <>
      <div className="page-head">
        <div>
          <div className="small muted"><Link to="/tasks">Tarefas</Link>{t.parentId ? <> / <Link to={`/tasks/${t.parentId}`}>tarefa principal</Link></> : null}</div>
          <h1>{t.title}</h1>
          <div className="row wrap" style={{ marginTop: 6 }}><TaskBadge status={t.status} /><span className="muted small">{TYPE_LABELS[t.type] ?? t.type} · {t.kind}</span></div>
        </div>
        <div className="actions">
          {active ? <button className="btn danger" onClick={() => confirm('Cancelar esta tarefa e suas subtarefas?') && action.mutate({ kind: 'cancel' })}>Cancelar</button> : null}
          {['failed', 'paused', 'interrupted', 'cancelled'].includes(t.status) ? <button className="btn" onClick={() => action.mutate({ kind: 'retry' })}>Re-tentar</button> : null}
          {t.status !== 'completed' && t.status !== 'cancelled' ? (
            <span className="row">
              <select className="select" style={{ width: 150 }} value={transferTo} onChange={(e) => setTransferTo(e.target.value)} aria-label="Transferir para">
                <option value="">Transferir para…</option>
                {(agents.data ?? []).filter((a) => a.id !== t.assignedAgentId).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <button className="btn" disabled={!transferTo} onClick={() => action.mutate({ kind: 'transfer', agentId: transferTo })}>Transferir</button>
            </span>
          ) : null}
        </div>
      </div>
      <ErrorNote error={action.error} />
      {t.errorMessage && t.status !== 'completed' ? <div className={`callout ${t.status === 'failed' ? 'critical' : ''} small`}><strong>{t.errorCategory ?? 'aviso'}:</strong> {t.errorMessage}</div> : null}

      <div className="grid cols-2">
        <Card title="Detalhes">
          <dl className="kv">
            <dt>Agente atual</dt><dd><AgentLabel id={t.assignedAgentId} /></dd>
            <dt>Agente fixado</dt><dd>{t.preferredAgentId ? <AgentLabel id={t.preferredAgentId} /> : <span className="tertiary">automático</span>}</dd>
            <dt>Excluídos</dt><dd>{t.excludedAgents.length ? t.excludedAgents.map((a) => <span key={a} style={{ marginRight: 8 }}><AgentLabel id={a} /></span>) : <span className="tertiary">nenhum</span>}</dd>
            <dt>Tentativas / iteração</dt><dd>{t.attempts} / {t.iteration} (máx. {t.maxIterations} iterações)</dd>
            <dt>Custo</dt><dd>{fmtUsd(t.costUsd)}{t.maxCostUsd ? ` de ${fmtUsd(t.maxCostUsd)}` : ''}</dd>
            <dt>Revisão</dt><dd>{t.requiresReview ? `exigida (ciclo ${t.reviewCycle})` : 'não exigida'}</dd>
            <dt>Criada</dt><dd>{fmtDateTime(t.createdAt)} · atualizada {timeAgo(t.updatedAt)}</dd>
            {t.conversationId ? <><dt>Conversa</dt><dd><Link to={`/conversations/${t.conversationId}`}>abrir conversa</Link></dd></> : null}
          </dl>
          <div className="divider" />
          <h3 style={{ marginBottom: 6 }}>Descrição</h3>
          <pre className="small">{t.description}</pre>
          {t.acceptanceCriteria.length ? <><h3 style={{ margin: '10px 0 6px' }}>Critérios de aceitação</h3><ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{t.acceptanceCriteria.map((c) => <li key={c}>{c}</li>)}</ul></> : null}
        </Card>
        <Card title="Resultado">
          {t.result ? <div className="result-box"><pre>{t.result}</pre></div> : <Empty>Ainda sem resultado.</Empty>}
        </Card>
      </div>

      <section className="card">
        <div className="tabs" role="tablist">{TABS.map((x) => <button key={x} role="tab" aria-selected={x === tab} className={`tab${x === tab ? ' active' : ''}`} onClick={() => setTab(x)}>{x}</button>)}</div>
        <div>
          {tab === 'Linha do tempo' ? (
            d.events.length ? (
              <div className="timeline">
                {d.events.map((e) => (
                  <div className="tl-item" key={e.id}>
                    <time className="muted">{fmtTime(e.createdAt)}</time>
                    <span className="type">{e.agentId ? <AgentLabel id={e.agentId} /> : null} {e.type}</span>
                    <span style={{ wordBreak: 'break-word' }}>{e.summary}</span>
                  </div>
                ))}
              </div>
            ) : <Empty>Sem eventos ainda.</Empty>
          ) : null}
          {tab === 'Tentativas' ? (
            d.attempts.length ? (
              <div className="table-wrap"><table className="data">
                <thead><tr><th>#</th><th>Agente</th><th>Provedor</th><th>Status</th><th>Erro</th><th className="num">Tokens (in/out)</th><th className="num">Custo</th><th>Início</th><th className="num">Duração</th></tr></thead>
                <tbody>{d.attempts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.attemptNo}</td><td><AgentLabel id={a.agentId} /></td>
                    <td className="muted">{a.providerId}{a.isSimulated ? ' (simulado)' : ''}</td>
                    <td>{a.status}{a.outcome ? ` · ${a.outcome}` : ''}</td>
                    <td className="small">{a.errorCategory ? <><strong>{a.errorCategory}</strong>{a.retryable === false ? ' (não re-tentável)' : ''}<div className="muted truncate" title={a.errorMessage ?? ''}>{a.errorMessage}</div></> : '—'}</td>
                    <td className="num">{fmtInt(a.inputTokens)} / {fmtInt(a.outputTokens)}</td>
                    <td className="num" title={a.costSource}>{fmtUsd(a.costUsd)}</td>
                    <td className="muted">{fmtTime(a.startedAt)}</td>
                    <td className="num">{a.durationMs !== null ? `${(a.durationMs / 1000).toFixed(1)}s` : '…'}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            ) : <Empty>Nenhuma tentativa.</Empty>
          ) : null}
          {tab === 'Roteamento' ? (
            d.routing.length ? (
              <div className="stack" style={{ padding: 16 }}>
                {[...d.routing].reverse().map((r, i) => (
                  <div key={i} className="stack tight">
                    <div className="small"><strong>Tentativa {r.attemptNo}</strong> · escolhido: <AgentLabel id={r.chosenAgentId} /> · <span className="muted">{r.reason}</span></div>
                    <table className="data">
                      <thead><tr><th>Agente</th><th>Elegível</th><th className="num">Pontuação</th><th>Composição</th><th>Motivos</th></tr></thead>
                      <tbody>{[...r.candidates].sort((a, b) => b.score - a.score).map((c) => (
                        <tr key={c.agentId}>
                          <td><AgentLabel id={c.agentId} /></td><td>{c.eligible ? 'sim' : 'não'}</td><td className="num">{c.score.toFixed(3)}</td>
                          <td className="small muted">{Object.entries(c.breakdown).filter(([, v]) => v !== 0).map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v.toFixed(2)}`).join(' · ')}</td>
                          <td className="small">{c.reasons.join('; ') || '—'}</td>
                        </tr>
                      ))}</tbody>
                    </table>
                  </div>
                ))}
              </div>
            ) : <Empty>Ainda não roteada.</Empty>
          ) : null}
          {tab === 'Checkpoints' ? (
            d.checkpoints.length ? (
              <div className="stack" style={{ padding: 16 }}>
                {[...d.checkpoints].reverse().map((c) => (
                  <div key={c.id} className="callout info small">
                    <div className="row wrap"><strong>#{c.seq} · {c.reason}</strong><AgentLabel id={c.agentId} /><span className="muted">{fmtDateTime(c.createdAt)}</span>{c.providerSession ? <span className="kbd">sessão {c.providerSession.sessionId.slice(0, 12)}</span> : null}</div>
                    <div style={{ margin: '4px 0' }}>{c.summary}</div>
                    <div className="grid cols-3" style={{ gap: 8 }}>
                      <div><div className="muted">Concluído</div><ul style={{ margin: 0, paddingLeft: 16 }}>{c.completedSteps.map((s) => <li key={s}>{s}</li>)}</ul></div>
                      <div><div className="muted">Restante</div><ul style={{ margin: 0, paddingLeft: 16 }}>{c.remainingSteps.map((s) => <li key={s}>{s}</li>)}</ul></div>
                      <div><div className="muted">Arquivos alterados</div><ul style={{ margin: 0, paddingLeft: 16 }}>{c.filesChanged.slice(-12).map((s) => <li key={s} className="mono">{s}</li>)}</ul></div>
                    </div>
                  </div>
                ))}
              </div>
            ) : <Empty>Sem checkpoints.</Empty>
          ) : null}
          {tab === 'Transferências' ? (
            d.handoffs.length ? (
              <table className="data"><thead><tr><th>De</th><th>Para</th><th>Categoria</th><th>Motivo</th><th>Contexto</th><th>Quando</th><th>Aceita</th></tr></thead>
                <tbody>{d.handoffs.map((h) => <tr key={h.id}><td><AgentLabel id={h.fromAgentId} /></td><td><AgentLabel id={h.toAgentId} /></td><td>{h.reasonCategory}</td><td className="small">{h.reason}</td><td className="small muted">{h.contextSummary}</td><td className="muted">{fmtTime(h.createdAt)}</td><td className="muted">{h.acceptedAt ? fmtTime(h.acceptedAt) : 'pendente'}</td></tr>)}</tbody>
              </table>
            ) : <Empty>Nenhuma transferência nesta tarefa.</Empty>
          ) : null}
          {tab === 'Subtarefas' ? (
            d.children.length ? (
              <table className="data"><thead><tr><th>Subtarefa</th><th>Tipo</th><th>Status</th><th>Agente</th></tr></thead>
                <tbody>{d.children.map((c) => <tr key={c.id}><td><Link to={`/tasks/${c.id}`}>{c.title}</Link> <span className="tertiary small">{c.kind}</span></td><td className="muted">{TYPE_LABELS[c.type] ?? c.type}</td><td><TaskBadge status={c.status} /></td><td><AgentLabel id={c.assignedAgentId ?? c.preferredAgentId} /></td></tr>)}</tbody>
              </table>
            ) : <Empty>Sem subtarefas.</Empty>
          ) : null}
          {tab === 'Mensagens' ? (
            d.messages.length ? (
              <div className="thread">{d.messages.map((m) => (
                <div key={m.id} className="msg small" style={{ borderLeftColor: `var(--agent-${m.fromAgentId}, var(--agent-other))` }}>
                  <div className="msg-head"><AgentLabel id={m.fromAgentId} /> → <AgentLabel id={m.toAgentId ?? 'todos'} /><span className="kbd">{m.kind}</span><time>{fmtTime(m.createdAt)}</time></div>
                  <div className="msg-body">{m.content}</div>
                </div>
              ))}</div>
            ) : <Empty>Sem mensagens.</Empty>
          ) : null}
        </div>
      </section>
    </>
  );
}
