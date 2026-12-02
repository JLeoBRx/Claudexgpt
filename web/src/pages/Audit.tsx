import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type AuditEntry } from '../api';
import { AgentLabel, Card, Empty, fmtDateTime } from '../components/ui';

export function AuditPage() {
  const [action, setAction] = useState('');
  const q = useQuery({ queryKey: ['audit', action], queryFn: () => api<AuditEntry[]>(`/audit?limit=500${action ? `&action=${encodeURIComponent(action)}` : ''}`), refetchInterval: 20_000 });
  return (
    <>
      <div className="page-head">
        <div><h1>Auditoria</h1><div className="sub">Histórico imutável de alterações, decisões de política, aprovações e transferências</div></div>
        <div className="actions"><input className="input" style={{ width: 260 }} value={action} onChange={(e) => setAction(e.target.value)} placeholder="filtrar por ação (ex.: policy.denied)" aria-label="Filtrar ação" /></div>
      </div>
      <Card flush>
        {q.data?.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Quando</th><th>Ator</th><th>Ação</th><th>Entidade</th><th>Detalhes</th></tr></thead>
              <tbody>
                {q.data.map((e) => (
                  <tr key={e.id}>
                    <td className="muted" style={{ whiteSpace: 'nowrap' }}>{fmtDateTime(e.createdAt)}</td>
                    <td>{e.actorType === 'agent' ? <AgentLabel id={e.actorId} /> : <span>{e.actorId} <span className="tertiary small">{e.actorType}</span></span>}</td>
                    <td className="mono">{e.action}</td>
                    <td className="small">{e.entityType ?? ''} <span className="tertiary">{e.entityId?.slice(0, 12) ?? ''}</span></td>
                    <td className="small"><details><summary className="muted">ver</summary><pre>{JSON.stringify(e.details, null, 2)}</pre></details></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty>Nenhum registro.</Empty>}
      </Card>
    </>
  );
}
