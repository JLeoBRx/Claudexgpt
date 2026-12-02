import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRightLeft, ShieldAlert } from 'lucide-react';
import { api, type Dashboard } from '../api';
import { useLive } from '../live';
import { AgentAvatar, AgentLabel, Card, Empty, fmtTime, HealthBadge, SimTag, StatTile, TaskBadge, timeAgo } from '../components/ui';

const EVENT_LABELS: Record<string, string> = {
  'task.created': 'Tarefa criada',
  'task.queued': 'Na fila',
  'task.started': 'Iniciada',
  'task.updated': 'Atualizada',
  'task.event': 'Evento',
  'message.created': 'Mensagem',
  'checkpoint.created': 'Checkpoint',
  'handoff.created': 'Transferência',
  'handoff.accepted': 'Transferência aceita',
  'provider.status': 'Provedor',
  'provider.limit_warning': 'Limite próximo',
  'coordinator.changed': 'Coordenação transferida',
  'coordinator.restored': 'Coordenação restaurada',
  'approval.created': 'Aprovação solicitada',
  'approval.decided': 'Aprovação decidida',
  'research.recorded': 'Pesquisa registrada',
  'research.cache_hit': 'Pesquisa reutilizada',
};

function describe(e: { type: string; payload: Record<string, unknown> }): string {
  const p = e.payload;
  if (e.type === 'task.event') return `${String(p['agentId'] ?? '')}: ${String(p['summary'] ?? '')}`;
  if (e.type === 'provider.status') return `${String(p['providerId'])} → ${String(p['healthState'])}`;
  if (e.type === 'message.created') return `${String(p['from'])} → ${String(p['to'] ?? 'todos')} (${String(p['kind'])})`;
  if (e.type.startsWith('coordinator.')) return `${String(p['from'] ?? '—')} → ${String(p['to'])}`;
  if (e.type === 'handoff.created') return `de ${String(p['from'])} (${String(p['category'])})`;
  if (e.type === 'approval.created') return String(p['summary'] ?? '');
  if (p['status']) return `status: ${String(p['status'])}`;
  return '';
}

export function DashboardPage() {
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/dashboard'), refetchInterval: 20_000 });
  const { events, connected } = useLive();
  const d = q.data;
  const c = d?.counts ?? {};
  const waiting = (c['waiting'] ?? 0) + (c['waiting_approval'] ?? 0) + (c['pending'] ?? 0);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Visão geral</h1>
          <div className="sub">Estado dos agentes, da fila e do trabalho em andamento</div>
        </div>
        <div className="actions"><Link className="btn primary" to="/tasks?new=1">Nova tarefa</Link></div>
      </div>

      {d && d.approvalsPending > 0 ? (
        <div className="callout row"><ShieldAlert size={16} className="ico-warning" aria-hidden /> {d.approvalsPending} ação(ões) aguardando sua aprovação. <Link to="/approvals">Revisar</Link></div>
      ) : null}

      <div className="grid cols-3">
        {(d?.agents ?? []).map((a) => (
          <section key={a.id} className="card">
            <div className="card-head">
              <AgentAvatar id={a.id} />
              <div>
                <h2>{a.name}</h2>
                <div className="muted small">{a.providerId}</div>
              </div>
              <div className="meta">{a.isSimulated ? <SimTag /> : null}<HealthBadge state={a.enabled ? a.healthState : 'disabled'} /></div>
            </div>
            <div className="card-body stack tight">
              <div className="muted small">{a.role}</div>
              {a.availableAt ? <div className="small">Disponível novamente {timeAgo(a.availableAt)} ({fmtTime(a.availableAt)})</div> : null}
              <div className="small">
                {a.working.length ? (
                  <>Trabalhando em: {a.working.map((t) => <Link key={t.id} to={`/tasks/${t.id}`} style={{ marginRight: 8 }}>{t.title}</Link>)}</>
                ) : (
                  <span className="tertiary">Ocioso</span>
                )}
              </div>
            </div>
          </section>
        ))}
      </div>

      <div className="grid kpis">
        <StatTile label="Em execução" value={c['running'] ?? 0} />
        <StatTile label="Na fila" value={c['queued'] ?? 0} />
        <StatTile label="Aguardando" value={waiting} note="respostas, dependências ou aprovação" />
        <StatTile label="Interrompidas" value={(c['interrupted'] ?? 0) + (c['paused'] ?? 0)} note="aguardando agente ou decisão" />
        <StatTile label="Concluídas" value={c['completed'] ?? 0} />
        <StatTile label="Com falha" value={c['failed'] ?? 0} />
      </div>

      <div className="grid cols-2">
        <Card title="Tarefas em execução" flush>
          {d?.running.length ? (
            <table className="data">
              <thead><tr><th>Tarefa</th><th>Agente</th><th>Iniciada</th></tr></thead>
              <tbody>
                {d.running.map((t) => (
                  <tr key={t.id}><td><Link to={`/tasks/${t.id}`}>{t.title}</Link></td><td><AgentLabel id={t.assignedAgentId} /></td><td className="muted">{timeAgo(t.startedAt)}</td></tr>
                ))}
              </tbody>
            </table>
          ) : <Empty>Nenhuma tarefa em execução.</Empty>}
        </Card>
        <Card title="Atividade ao vivo" meta={<span className="row small"><span className={`live-dot${connected ? ' on' : ''}`} aria-hidden />{connected ? 'conectado' : 'desconectado'}</span>} flush>
          {events.length ? (
            <div className="feed" style={{ maxHeight: 320, overflow: 'auto' }}>
              {events.slice(0, 40).map((e, i) => (
                <div className="feed-item" key={`${e.at}-${i}`}>
                  <time>{fmtTime(e.at)}</time>
                  <div><strong>{EVENT_LABELS[e.type] ?? e.type}</strong> <span className="muted">{describe(e)}</span></div>
                </div>
              ))}
            </div>
          ) : <Empty>Os eventos aparecem aqui em tempo real.</Empty>}
        </Card>
      </div>

      <div className="grid cols-2">
        <Card title="Histórico recente" flush>
          {d?.recent.length ? (
            <div className="table-wrap"><table className="data">
              <thead><tr><th>Tarefa</th><th>Status</th><th>Agente</th></tr></thead>
              <tbody>
                {d.recent.map((t) => (
                  <tr key={t.id}><td className="truncate" style={{ maxWidth: 260 }}><Link to={`/tasks/${t.id}`} title={t.title}>{t.title}</Link></td><td><TaskBadge status={t.status} /></td><td><AgentLabel id={t.assignedAgentId} /></td></tr>
                ))}
              </tbody>
            </table></div>
          ) : <Empty>Nenhuma tarefa ainda. Crie a primeira em “Nova tarefa”.</Empty>}
        </Card>
        <Card title="Transferências recentes" flush>
          {d?.recentHandoffs.length ? (
            <table className="data">
              <thead><tr><th>De → para</th><th>Motivo</th><th>Quando</th></tr></thead>
              <tbody>
                {d.recentHandoffs.map((h) => (
                  <tr key={h.id}>
                    <td><span className="row"><AgentLabel id={h.fromAgentId} /><ArrowRightLeft size={13} aria-hidden /><AgentLabel id={h.toAgentId} /></span></td>
                    <td><Link to={`/tasks/${h.taskId}`}>{h.reasonCategory}</Link></td>
                    <td className="muted">{timeAgo(h.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <Empty>Nenhuma transferência entre agentes.</Empty>}
        </Card>
      </div>
    </>
  );
}
