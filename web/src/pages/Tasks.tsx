import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, post, TASK_TYPES, type Agent, type Project, type Task, type TaskStatus } from '../api';
import { AgentLabel, Card, Empty, ErrorNote, fmtUsd, Modal, TaskBadge, taskStatusLabel, timeAgo } from '../components/ui';

const FILTERS: Array<{ label: string; statuses: TaskStatus[] | null }> = [
  { label: 'Todas', statuses: null },
  { label: 'Ativas', statuses: ['queued', 'running', 'waiting', 'waiting_approval', 'pending'] },
  { label: 'Interrompidas', statuses: ['interrupted', 'paused'] },
  { label: 'Concluídas', statuses: ['completed'] },
  { label: 'Falhas', statuses: ['failed', 'cancelled'] },
];

export const TYPE_LABELS: Record<string, string> = {
  planning: 'Planejamento', architecture: 'Arquitetura', implementation: 'Implementação', bugfix: 'Correção', code_review: 'Revisão de código',
  testing: 'Testes', research: 'Pesquisa', analysis: 'Análise', documentation: 'Documentação', report: 'Relatório', verification: 'Verificação', general: 'Geral',
};

export function TasksPage() {
  const [params, setParams] = useSearchParams();
  const [filter, setFilter] = useState(0);
  const [rootOnly, setRootOnly] = useState(true);
  const navigate = useNavigate();
  const f = FILTERS[filter]!;
  const qs = new URLSearchParams();
  if (f.statuses) qs.set('status', f.statuses.join(','));
  if (rootOnly) qs.set('rootOnly', 'true');
  const tasks = useQuery({ queryKey: ['tasks', filter, rootOnly], queryFn: () => api<Task[]>(`/tasks?${qs.toString()}`), refetchInterval: 15_000 });
  const showNew = params.get('new') === '1';
  return (
    <>
      <div className="page-head">
        <div><h1>Tarefas</h1><div className="sub">Criar, atribuir, acompanhar, transferir e consultar resultados</div></div>
        <div className="actions"><button className="btn primary" onClick={() => setParams({ new: '1' })}>Nova tarefa</button></div>
      </div>
      <div className="row wrap">
        <div className="chips" role="tablist">
          {FILTERS.map((x, i) => <button key={x.label} className={`chip${i === filter ? ' active' : ''}`} onClick={() => setFilter(i)} role="tab" aria-selected={i === filter}>{x.label}</button>)}
        </div>
        <label className="check small muted" style={{ marginLeft: 'auto' }}><input type="checkbox" checked={rootOnly} onChange={(e) => setRootOnly(e.target.checked)} /> Somente tarefas principais</label>
      </div>
      <Card flush>
        {tasks.data?.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Tarefa</th><th>Tipo</th><th>Status</th><th>Agente</th><th className="num">Tent./iter.</th><th className="num">Custo</th><th>Atualizada</th></tr></thead>
              <tbody>
                {tasks.data.map((t) => (
                  <tr key={t.id} className="clickable" onClick={() => navigate(`/tasks/${t.id}`)}>
                    <td className="truncate"><Link to={`/tasks/${t.id}`} onClick={(e) => e.stopPropagation()}>{t.title}</Link>{t.kind !== 'work' ? <span className="tertiary small"> · {t.kind}</span> : null}</td>
                    <td className="muted">{TYPE_LABELS[t.type] ?? t.type}</td>
                    <td><TaskBadge status={t.status} /></td>
                    <td><AgentLabel id={t.assignedAgentId ?? t.preferredAgentId} muted={!t.assignedAgentId} /></td>
                    <td className="num">{t.attempts}/{t.iteration}</td>
                    <td className="num">{fmtUsd(t.costUsd)}</td>
                    <td className="muted">{timeAgo(t.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty>{tasks.isLoading ? 'Carregando…' : `Nenhuma tarefa ${f.statuses ? `com status ${f.statuses.map(taskStatusLabel).join(', ')}` : ''}.`}</Empty>}
      </Card>
      {showNew ? <NewTaskModal onClose={() => setParams({})} onCreated={(t) => { setParams({}); navigate(`/tasks/${t.id}`); }} /> : null}
    </>
  );
}

function NewTaskModal({ onClose, onCreated }: { onClose: () => void; onCreated: (t: Task) => void }) {
  const qc = useQueryClient();
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<Agent[]>('/agents') });
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') });
  const [form, setForm] = useState({ title: '', description: '', type: 'auto', projectId: '', preferredAgentId: '', priority: 50, requiresReview: false, decompose: false, criteria: '', maxCostUsd: '' });
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const create = useMutation({
    mutationFn: () =>
      post<Task>('/tasks', {
        title: form.title,
        description: form.description,
        type: form.type,
        priority: Number(form.priority),
        requiresReview: form.requiresReview,
        decompose: form.decompose,
        acceptanceCriteria: form.criteria.split('\n').map((s) => s.trim()).filter(Boolean),
        ...(form.projectId ? { projectId: form.projectId } : {}),
        ...(form.preferredAgentId ? { preferredAgentId: form.preferredAgentId } : {}),
        ...(form.maxCostUsd ? { maxCostUsd: Number(form.maxCostUsd) } : {}),
      }),
    onSuccess: (t) => {
      void qc.invalidateQueries({ queryKey: ['tasks'] });
      onCreated(t);
    },
  });
  return (
    <Modal title="Nova tarefa" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancelar</button><button className="btn primary" disabled={create.isPending || form.title.length < 3 || !form.description} onClick={() => create.mutate()}>{create.isPending ? 'Criando…' : 'Criar e enfileirar'}</button></>}>
      <div className="form-grid">
        <label className="field full"><span>Título</span><input className="input" value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="Ex.: Implementar autenticação por token" /></label>
        <label className="field full"><span>Descrição</span><textarea className="textarea" value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="Contexto, restrições e o que deve ser entregue" /></label>
        <label className="field"><span>Tipo</span>
          <select className="select" value={form.type} onChange={(e) => set('type', e.target.value)}>
            <option value="auto">Automático (inferir)</option>
            {TASK_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
          </select>
        </label>
        <label className="field"><span>Projeto</span>
          <select className="select" value={form.projectId} onChange={(e) => set('projectId', e.target.value)}>
            <option value="">Geral (padrão)</option>
            {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="field"><span>Agente preferido</span>
          <select className="select" value={form.preferredAgentId} onChange={(e) => set('preferredAgentId', e.target.value)}>
            <option value="">Automático (orquestrador decide)</option>
            {(agents.data ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <span className="hint">Fixar um agente vence a pontuação enquanto ele estiver disponível.</span>
        </label>
        <label className="field"><span>Prioridade ({form.priority})</span><input type="range" min={0} max={100} value={form.priority} onChange={(e) => set('priority', Number(e.target.value))} /></label>
        <label className="field full"><span>Critérios de aceitação (um por linha)</span><textarea className="textarea" style={{ minHeight: 60 }} value={form.criteria} onChange={(e) => set('criteria', e.target.value)} /></label>
        <label className="field"><span>Orçamento máximo (US$)</span><input className="input" type="number" min={0} step="0.5" value={form.maxCostUsd} onChange={(e) => set('maxCostUsd', e.target.value)} placeholder="sem limite específico" /></label>
        <div className="field"><span>Opções</span>
          <label className="check"><input type="checkbox" checked={form.decompose} onChange={(e) => set('decompose', e.target.checked)} /> Dividir em subtarefas (coordenador planeja)</label>
          <label className="check"><input type="checkbox" checked={form.requiresReview} onChange={(e) => set('requiresReview', e.target.checked)} /> Exigir revisão por outro agente</label>
        </div>
      </div>
      <ErrorNote error={create.error} />
    </Modal>
  );
}
