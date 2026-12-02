import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, post, type MemoryEntry, type Message, type Project, type ResearchEntry } from '../api';
import { AgentLabel, Card, Empty, ErrorNote, fmtDateTime, MeterRow, Modal, Tone } from '../components/ui';

const KINDS: Array<[string, string]> = [
  ['objective', 'Objetivos'], ['architecture', 'Arquitetura'], ['technology', 'Tecnologias'], ['decision', 'Decisões tomadas'],
  ['issue', 'Problemas conhecidos'], ['next_step', 'Próximas etapas'], ['note', 'Notas'],
];

export function MemoryPage() {
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') });
  const [projectId, setProjectId] = useState('');
  const [tab, setTab] = useState<'projeto' | 'pesquisas'>('projeto');
  const pid = projectId || projects.data?.[0]?.id || '';
  return (
    <>
      <div className="page-head">
        <div><h1>Memória compartilhada</h1><div className="sub">Conhecimento persistente entre os agentes — independente do histórico dos provedores</div></div>
        <div className="actions">
          <select className="select" style={{ width: 220 }} value={pid} onChange={(e) => setProjectId(e.target.value)} aria-label="Projeto">
            {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
      </div>
      <div className="chips">
        <button className={`chip${tab === 'projeto' ? ' active' : ''}`} onClick={() => setTab('projeto')}>Projeto</button>
        <button className={`chip${tab === 'pesquisas' ? ' active' : ''}`} onClick={() => setTab('pesquisas')}>Pesquisas</button>
      </div>
      <SearchBox projectId={pid} />
      {tab === 'projeto' && pid ? <ProjectMemory projectId={pid} project={projects.data?.find((p) => p.id === pid) ?? null} /> : null}
      {tab === 'pesquisas' ? <ResearchList projectId={pid} /> : null}
    </>
  );
}

function SearchBox({ projectId }: { projectId: string }) {
  const [q, setQ] = useState('');
  const [submitted, setSubmitted] = useState('');
  const search = useQuery({
    queryKey: ['memory', 'search', submitted, projectId],
    queryFn: () => api<{ memory: MemoryEntry[]; research: ResearchEntry[]; messages: Message[] }>(`/memory/search?q=${encodeURIComponent(submitted)}${projectId ? `&projectId=${projectId}` : ''}`),
    enabled: submitted.length >= 2,
  });
  return (
    <Card title="Buscar no conhecimento compartilhado">
      <form className="row" onSubmit={(e) => { e.preventDefault(); setSubmitted(q.trim()); }}>
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="ex.: fila postgresql, autenticação, decisão de arquitetura…" aria-label="Busca" />
        <button className="btn primary" type="submit">Buscar</button>
      </form>
      {search.data ? (
        <div className="grid cols-3" style={{ marginTop: 12 }}>
          <div><h3>Memória ({search.data.memory.length})</h3>{search.data.memory.map((m) => <div key={m.id} className="small" style={{ marginTop: 6 }}><strong>{m.title}</strong> <span className="tertiary">{m.kind}</span><div className="muted">{m.content.slice(0, 200)}</div></div>)}</div>
          <div><h3>Pesquisas ({search.data.research.length})</h3>{search.data.research.map((r) => <div key={r.id} className="small" style={{ marginTop: 6 }}><strong>{r.question}</strong><div className="muted">{r.summary.slice(0, 200)}</div></div>)}</div>
          <div><h3>Mensagens ({search.data.messages.length})</h3>{search.data.messages.map((m) => <div key={m.id} className="small" style={{ marginTop: 6 }}><AgentLabel id={m.fromAgentId} /> <Link to={`/conversations/${m.conversationId}`}>abrir</Link><div className="muted">{m.content.slice(0, 200)}</div></div>)}</div>
        </div>
      ) : null}
    </Card>
  );
}

function ProjectMemory({ projectId, project }: { projectId: string; project: Project | null }) {
  const qc = useQueryClient();
  const entries = useQuery({ queryKey: ['memory', projectId], queryFn: () => api<MemoryEntry[]>(`/memory?projectId=${projectId}&limit=500`) });
  const [adding, setAdding] = useState<string | null>(null);
  const [form, setForm] = useState({ title: '', content: '', importance: 3 });
  const add = useMutation({
    mutationFn: () => post('/memory', { projectId, kind: adding, title: form.title, content: form.content, importance: form.importance }),
    onSuccess: () => {
      setAdding(null);
      setForm({ title: '', content: '', importance: 3 });
      void qc.invalidateQueries({ queryKey: ['memory', projectId] });
    },
  });
  return (
    <>
      {project ? <div className="small muted">Coordenador atual: <AgentLabel id={project.coordinatorAgentId} /> · preferido: <AgentLabel id={project.preferredCoordinatorId} /> · workspace <span className="kbd">{project.workspacePath}</span></div> : null}
      <div className="grid cols-2">
        {KINDS.map(([kind, label]) => {
          const items = (entries.data ?? []).filter((e) => e.kind === kind && e.status === 'active');
          return (
            <Card key={kind} title={label} meta={<button className="btn ghost sm" onClick={() => setAdding(kind)}>Adicionar</button>}>
              {items.length ? (
                <div className="stack">
                  {items.map((e) => (
                    <div key={e.id} className="small">
                      <div className="row"><strong>{e.title}</strong><span className="tertiary" style={{ marginLeft: 'auto' }}>{e.sourceAgentId ? <AgentLabel id={e.sourceAgentId} /> : 'você'} · {fmtDateTime(e.createdAt)}</span></div>
                      {e.content && e.content !== e.title ? <div className="muted" style={{ whiteSpace: 'pre-wrap' }}>{e.content}</div> : null}
                    </div>
                  ))}
                </div>
              ) : <div className="tertiary small">Vazio.</div>}
            </Card>
          );
        })}
      </div>
      {adding ? (
        <Modal title={`Adicionar: ${KINDS.find(([k]) => k === adding)?.[1] ?? adding}`} onClose={() => setAdding(null)} footer={<><button className="btn" onClick={() => setAdding(null)}>Cancelar</button><button className="btn primary" disabled={!form.title || add.isPending} onClick={() => add.mutate()}>Salvar</button></>}>
          <div className="stack">
            <label className="field"><span>Título</span><input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></label>
            <label className="field"><span>Conteúdo</span><textarea className="textarea" value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} /></label>
            <label className="field"><span>Importância ({form.importance})</span><input type="range" min={1} max={5} value={form.importance} onChange={(e) => setForm({ ...form, importance: Number(e.target.value) })} /></label>
            <ErrorNote error={add.error} />
          </div>
        </Modal>
      ) : null}
    </>
  );
}

function ResearchList({ projectId }: { projectId: string }) {
  const research = useQuery({ queryKey: ['research', projectId], queryFn: () => api<ResearchEntry[]>(`/research${projectId ? `?projectId=${projectId}` : ''}`) });
  if (!research.data?.length) return <Empty>{research.isLoading ? 'Carregando…' : 'Nenhuma pesquisa registrada ainda. Quando um agente descobre algo relevante, o achado aparece aqui com fontes, data e confiabilidade.'}</Empty>;
  return (
    <div className="stack">
      {research.data.map((r) => (
        <section key={r.id} className="card">
          <div className="card-head">
            <div style={{ minWidth: 0 }}>
              <h3>{r.question}</h3>
              <div className="small muted row wrap">
                <AgentLabel id={r.agentId} /> · consultado em {fmtDateTime(r.retrievedAt)} · {r.searchProvider} · reutilizada {r.hitCount}×{r.isSimulated ? ' · simulado' : ''}
              </div>
            </div>
            <div className="meta">
              {r.status === 'valid' ? <Tone tone="good">Válida</Tone> : r.status === 'quarantined' ? <Tone tone="critical">Quarentena</Tone> : <Tone tone="warning">{r.status === 'stale' ? 'Desatualizada' : 'Contestada'}</Tone>}
            </div>
          </div>
          <div className="card-body stack">
            <div className="grid cols-2">
              <div className="stack tight">
                <div className="small">{r.summary}</div>
                {r.flags.length ? <div className="callout critical small">Sinais de prompt injection: {r.flags.join(', ')} — conteúdo isolado e não servido aos agentes.</div> : null}
              </div>
              <div className="stack tight">
                <div className="meters"><MeterRow name="Confiabilidade" ratio={r.reliability} figure={r.reliability.toFixed(2)} /></div>
                <div className="small tertiary">{r.reliabilityNotes}</div>
              </div>
            </div>
            <div className="small">
              <strong>Fontes</strong>
              {r.sources.length ? <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{r.sources.map((s) => <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer noopener">{s.title || s.url}</a> <span className="tertiary">{s.domain}</span></li>)}</ul> : <span className="muted"> nenhuma</span>}
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}
