import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { api, post, type Approval } from '../api';
import { AgentLabel, Empty, ErrorNote, fmtDateTime, timeAgo, Tone } from '../components/ui';

export function ApprovalsPage() {
  const qc = useQueryClient();
  const [history, setHistory] = useState(false);
  const list = useQuery({ queryKey: ['approvals', history ? 'all' : 'pending'], queryFn: () => api<Approval[]>(history ? '/approvals' : '/approvals?status=pending'), refetchInterval: 10_000 });
  const decide = useMutation({
    mutationFn: (v: { id: string; decision: 'approved' | 'rejected'; reason?: string }) => post(`/approvals/${v.id}/decision`, { decision: v.decision, ...(v.reason ? { reason: v.reason } : {}) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['approvals'] }),
  });
  return (
    <>
      <div className="page-head">
        <div><h1>Aprovações</h1><div className="sub">Ações destrutivas ou externas pedidas pelos agentes aguardam confirmação humana. Cada aprovação vale uma única vez, para exatamente a ação descrita.</div></div>
        <div className="actions chips">
          <button className={`chip${!history ? ' active' : ''}`} onClick={() => setHistory(false)}>Pendentes</button>
          <button className={`chip${history ? ' active' : ''}`} onClick={() => setHistory(true)}>Histórico</button>
        </div>
      </div>
      <ErrorNote error={decide.error} />
      {list.data?.length ? (
        <div className="stack">
          {list.data.map((a) => (
            <section key={a.id} className="card">
              <div className="card-head">
                <ShieldAlert size={18} className="ico-warning" aria-hidden />
                <div style={{ minWidth: 0 }}>
                  <h3 style={{ wordBreak: 'break-word' }}>{a.summary}</h3>
                  <div className="small muted row wrap">
                    <AgentLabel id={a.agentId} /> · {a.actionType} · risco {a.risk} · {fmtDateTime(a.requestedAt)} ({timeAgo(a.requestedAt)})
                    {a.taskId ? <Link to={`/tasks/${a.taskId}`}>ver tarefa</Link> : null}
                  </div>
                </div>
                <div className="meta">
                  {a.status === 'pending' ? (
                    <>
                      <button className="btn sm" onClick={() => { const reason = prompt('Motivo da rejeição (opcional)') ?? undefined; decide.mutate({ id: a.id, decision: 'rejected', ...(reason ? { reason } : {}) }); }}>Rejeitar</button>
                      <button className="btn primary sm" onClick={() => confirm(`Aprovar uma única execução de:\n\n${a.summary}`) && decide.mutate({ id: a.id, decision: 'approved' })}>Aprovar</button>
                    </>
                  ) : (
                    <Tone tone={a.status === 'approved' || a.status === 'consumed' ? 'good' : a.status === 'rejected' ? 'critical' : 'neutral'}>{a.status}{a.decidedBy ? ` por ${a.decidedBy}` : ''}</Tone>
                  )}
                </div>
              </div>
              {Object.keys(a.details ?? {}).length ? <div className="card-body"><pre className="small result-box">{JSON.stringify(a.details, null, 2)}</pre></div> : null}
            </section>
          ))}
        </div>
      ) : <Empty>{history ? 'Nenhuma aprovação registrada.' : 'Nenhuma ação aguardando aprovação.'}</Empty>}
    </>
  );
}
