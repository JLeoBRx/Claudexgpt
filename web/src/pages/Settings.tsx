import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, patch, put, TASK_TYPES, type Agent, type Provider, type Settings } from '../api';
import { AgentAvatar, Card, ErrorNote, SimTag } from '../components/ui';
import { TYPE_LABELS } from './Tasks';

const LIMIT_LABELS: Record<string, string> = {
  maxMessagesPerConversation: 'Mensagens por conversa',
  maxPairExchanges: 'Idas e vindas entre dois agentes',
  maxDelegationDepth: 'Profundidade de delegação',
  maxSubtasksPerTask: 'Subtarefas por tarefa',
  maxIterationsPerTask: 'Iterações por tarefa',
  maxReviewCycles: 'Ciclos de revisão',
  maxRetriesPerProvider: 'Retentativas por provedor',
  maxTasksPerRoot: 'Tarefas por solicitação',
};

const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

export function SettingsPage() {
  const [tab, setTab] = useState<'agentes' | 'orquestracao' | 'provedores' | 'precos'>('agentes');
  return (
    <>
      <div className="page-head"><div><h1>Configurações</h1><div className="sub">Agentes, prioridades, fallback, permissões e limites de execução</div></div></div>
      <div className="chips">
        {([['agentes', 'Agentes e permissões'], ['orquestracao', 'Orquestração e fallback'], ['provedores', 'Provedores'], ['precos', 'Preços']] as const).map(([k, l]) => (
          <button key={k} className={`chip${tab === k ? ' active' : ''}`} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {tab === 'agentes' ? <AgentsSettings /> : null}
      {tab === 'orquestracao' ? <OrchestrationSettings /> : null}
      {tab === 'provedores' ? <ProviderSettings /> : null}
      {tab === 'precos' ? <PricingSettings /> : null}
    </>
  );
}

function AgentsSettings() {
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<Agent[]>('/agents') });
  const providers = useQuery({ queryKey: ['providers'], queryFn: () => api<Provider[]>('/providers') });
  return <div className="grid cols-3">{(agents.data ?? []).map((a) => <AgentEditor key={a.id} agent={a} providers={providers.data ?? []} />)}</div>;
}

function AgentEditor({ agent, providers }: { agent: Agent; providers: Provider[] }) {
  const qc = useQueryClient();
  const [a, setA] = useState(agent);
  useEffect(() => {
    setA(agent);
  }, [agent]);
  const save = useMutation({
    mutationFn: () => patch<Agent>(`/agents/${agent.id}`, { enabled: a.enabled, providerId: a.providerId, model: a.model || null, priority: a.priority, permissions: a.permissions, limits: a.limits }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['agents'] }),
  });
  const perm = <K extends keyof Agent['permissions']>(k: K, v: Agent['permissions'][K]) => setA({ ...a, permissions: { ...a.permissions, [k]: v } });
  const lim = <K extends keyof Agent['limits']>(k: K, v: Agent['limits'][K]) => setA({ ...a, limits: { ...a.limits, [k]: v } });
  const prov = providers.find((p) => p.id === a.providerId);
  return (
    <section className="card">
      <div className="card-head"><AgentAvatar id={agent.id} /><div><h2>{agent.name}</h2><div className="small muted">{agent.id}</div></div><div className="meta">{prov?.isSimulated ? <SimTag /> : null}</div></div>
      <div className="card-body stack">
        <label className="check"><input type="checkbox" checked={a.enabled} onChange={(e) => setA({ ...a, enabled: e.target.checked })} /> Agente habilitado</label>
        <label className="field"><span>Provedor (motor de execução)</span>
          <select className="select" value={a.providerId} onChange={(e) => setA({ ...a, providerId: e.target.value })}>{providers.map((p) => <option key={p.id} value={p.id}>{p.displayName}{p.isSimulated ? ' (simulado)' : ''}</option>)}</select>
        </label>
        <label className="field"><span>Modelo</span><input className="input" value={a.model ?? ''} onChange={(e) => setA({ ...a, model: e.target.value })} placeholder="padrão do provedor/conta" /></label>
        <label className="field"><span>Prioridade manual ({a.priority})</span><input type="range" min={0} max={100} value={a.priority} onChange={(e) => setA({ ...a, priority: Number(e.target.value) })} /></label>
        <div className="divider" />
        <h3>Permissões</h3>
        <label className="check"><input type="checkbox" checked={a.permissions.fsRead} onChange={(e) => perm('fsRead', e.target.checked)} /> Ler arquivos do workspace</label>
        <label className="check"><input type="checkbox" checked={a.permissions.fsWrite} onChange={(e) => perm('fsWrite', e.target.checked)} /> Escrever arquivos do workspace</label>
        <label className="field"><span>Shell</span>
          <select className="select" value={a.permissions.shell} onChange={(e) => perm('shell', e.target.value as Agent['permissions']['shell'])}>
            <option value="none">Sem shell</option><option value="restricted">Restrito (lista permitida)</option><option value="standard">Padrão (com bloqueios e aprovações)</option>
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={a.permissions.network} onChange={(e) => perm('network', e.target.checked)} /> Acesso à rede</label>
        <label className="check"><input type="checkbox" checked={a.permissions.webSearch} onChange={(e) => perm('webSearch', e.target.checked)} /> Pesquisa na web</label>
        <label className="check"><input type="checkbox" checked={a.permissions.canDelegate} onChange={(e) => perm('canDelegate', e.target.checked)} /> Pode delegar tarefas</label>
        <label className="check"><input type="checkbox" checked={a.permissions.canMessage} onChange={(e) => perm('canMessage', e.target.checked)} /> Pode enviar mensagens</label>
        <div className="small tertiary">Apagar arquivos e ações destrutivas sempre exigem aprovação humana; comandos administrativos são sempre negados.</div>
        <div className="divider" />
        <h3>Limites de execução</h3>
        <div className="form-grid">
          <label className="field"><span>Execuções simultâneas</span><input className="input" type="number" min={1} max={20} value={a.limits.maxConcurrent} onChange={(e) => lim('maxConcurrent', Number(e.target.value))} /></label>
          <label className="field"><span>Turnos por execução</span><input className="input" type="number" min={1} max={500} value={a.limits.maxTurns} onChange={(e) => lim('maxTurns', Number(e.target.value))} /></label>
          <label className="field"><span>Tempo máximo (min)</span><input className="input" type="number" min={1} max={360} value={Math.round(a.limits.timeoutMs / 60000)} onChange={(e) => lim('timeoutMs', Number(e.target.value) * 60000)} /></label>
          <label className="field"><span>Custo máx. por tarefa (US$)</span><input className="input" type="number" min={0} step="0.5" value={a.limits.maxCostPerTaskUsd ?? ''} onChange={(e) => lim('maxCostPerTaskUsd', e.target.value ? Number(e.target.value) : null)} /></label>
          <label className="field full"><span>Orçamento diário (US$)</span><input className="input" type="number" min={0} step="1" value={a.limits.dailyBudgetUsd ?? ''} onChange={(e) => lim('dailyBudgetUsd', e.target.value ? Number(e.target.value) : null)} /></label>
        </div>
        <ErrorNote error={save.error} />
        <button className="btn primary" onClick={() => save.mutate()} disabled={save.isPending}>{save.isPending ? 'Salvando…' : save.isSuccess ? 'Salvo' : 'Salvar agente'}</button>
      </div>
    </section>
  );
}

function OrchestrationSettings() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api<Settings>('/settings') });
  const [s, setS] = useState<Settings | null>(null);
  useEffect(() => { if (settings.data) setS(settings.data); }, [settings.data]);
  const save = useMutation({ mutationFn: () => put<Settings>('/settings', s), onSuccess: () => void qc.invalidateQueries({ queryKey: ['settings'] }) });
  if (!s) return null;
  return (
    <div className="grid cols-2">
      <Card title="Coordenação e fallback">
        <div className="stack">
          <label className="field"><span>Preferência de coordenador (ordem)</span><input className="input" value={s.coordinatorPreference.join(', ')} onChange={(e) => setS({ ...s, coordinatorPreference: list(e.target.value) })} /><span className="hint">O primeiro disponível coordena; quando o preferido volta, ele reassume.</span></label>
          {Object.keys(s.fallbackChains).map((agent) => (
            <label key={agent} className="field"><span>Se {agent} ficar indisponível, transferir para</span><input className="input" value={(s.fallbackChains[agent] ?? []).join(', ')} onChange={(e) => setS({ ...s, fallbackChains: { ...s.fallbackChains, [agent]: list(e.target.value) } })} /></label>
          ))}
          <div className="form-grid">
            <label className="field"><span>Falhas para abrir o circuito</span><input className="input" type="number" min={1} value={s.circuitBreaker.failureThreshold} onChange={(e) => setS({ ...s, circuitBreaker: { ...s.circuitBreaker, failureThreshold: Number(e.target.value) } })} /></label>
            <label className="field"><span>Pausa do circuito (s)</span><input className="input" type="number" min={1} value={Math.round(s.circuitBreaker.cooldownMs / 1000)} onChange={(e) => setS({ ...s, circuitBreaker: { ...s.circuitBreaker, cooldownMs: Number(e.target.value) * 1000 } })} /></label>
            <label className="field full"><span>Orçamento diário global (US$)</span><input className="input" type="number" min={0} value={s.globalDailyBudgetUsd ?? ''} onChange={(e) => setS({ ...s, globalDailyBudgetUsd: e.target.value ? Number(e.target.value) : null })} placeholder="sem limite" /></label>
          </div>
        </div>
      </Card>
      <Card title="Preferências por tipo de tarefa">
        <div className="stack">
          {TASK_TYPES.map((t) => (
            <label key={t} className="field"><span>{TYPE_LABELS[t]}</span><input className="input" value={(s.typePreferences[t] ?? []).join(', ')} onChange={(e) => setS({ ...s, typePreferences: { ...s.typePreferences, [t]: list(e.target.value) } })} placeholder="automático" /></label>
          ))}
        </div>
      </Card>
      <Card title="Limites anti-loop e de execução">
        <div className="form-grid">
          {Object.entries(s.limits).map(([k, v]) => (
            <label key={k} className="field"><span>{LIMIT_LABELS[k] ?? k}</span><input className="input" type="number" min={0} value={v} onChange={(e) => setS({ ...s, limits: { ...s.limits, [k]: Number(e.target.value) } })} /></label>
          ))}
        </div>
      </Card>
      <Card title="Validação automática">
        <div className="stack">
          {TASK_TYPES.map((t) => (
            <label key={t} className="check"><input type="checkbox" checked={!!s.autoReview[t]} onChange={(e) => setS({ ...s, autoReview: { ...s.autoReview, [t]: e.target.checked } })} /> Revisar subtarefas de {TYPE_LABELS[t]?.toLowerCase()}</label>
          ))}
        </div>
      </Card>
      <div className="row"><button className="btn primary" onClick={() => save.mutate()} disabled={save.isPending}>{save.isPending ? 'Salvando…' : save.isSuccess ? 'Salvo' : 'Salvar configurações'}</button><ErrorNote error={save.error} /></div>
    </div>
  );
}

function ProviderSettings() {
  const qc = useQueryClient();
  const providers = useQuery({ queryKey: ['providers'], queryFn: () => api<Provider[]>('/providers') });
  const [refs, setRefs] = useState<Record<string, string>>({});
  const save = useMutation({ mutationFn: (v: { id: string; credentialRef: string | null }) => patch(`/providers/${v.id}`, { credentialRef: v.credentialRef }), onSuccess: () => void qc.invalidateQueries({ queryKey: ['providers'] }) });
  return (
    <Card title="Provedores cadastrados">
      <div className="callout info small" style={{ marginBottom: 12 }}>
        Por segurança, chaves de API <strong>nunca</strong> são digitadas aqui: defina-as no <span className="kbd">.env</span> do servidor e informe abaixo apenas o <strong>nome</strong> da variável. Logins de assinatura (Claude Code, Codex/ChatGPT) são feitos diretamente nas ferramentas oficiais, pelo fluxo de login do próprio provedor.
      </div>
      <table className="data">
        <thead><tr><th>Provedor</th><th>Tipo</th><th>Modo de autenticação</th><th>Variável da credencial</th><th>Status</th><th /></tr></thead>
        <tbody>
          {(providers.data ?? []).map((p) => (
            <tr key={p.id}>
              <td>{p.displayName} {p.isSimulated ? <SimTag /> : null}</td>
              <td className="muted">{p.kind}</td>
              <td className="muted">{p.authMode}</td>
              <td><input className="input" style={{ width: 200 }} value={refs[p.id] ?? p.credentialRef ?? ''} onChange={(e) => setRefs({ ...refs, [p.id]: e.target.value.toUpperCase() })} placeholder="ex.: OPENAI_API_KEY" disabled={p.isSimulated} /></td>
              <td>{p.credentialStatus}</td>
              <td><button className="btn sm" disabled={p.isSimulated || refs[p.id] === undefined} onClick={() => save.mutate({ id: p.id, credentialRef: refs[p.id] || null })}>Salvar</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorNote error={save.error} />
    </Card>
  );
}

function PricingSettings() {
  const qc = useQueryClient();
  const pricing = useQuery({ queryKey: ['settings', 'pricing'], queryFn: () => api<Record<string, { inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number }>>('/settings/pricing') });
  const [rows, setRows] = useState<Array<{ model: string; input: string; output: string; cached: string }>>([]);
  useEffect(() => {
    if (pricing.data) setRows(Object.entries(pricing.data).map(([model, p]) => ({ model, input: String(p.inputPerMTok), output: String(p.outputPerMTok), cached: p.cachedInputPerMTok !== undefined ? String(p.cachedInputPerMTok) : '' })));
  }, [pricing.data]);
  const save = useMutation({
    mutationFn: () => put('/settings/pricing', Object.fromEntries(rows.filter((r) => r.model).map((r) => [r.model, { inputPerMTok: Number(r.input), outputPerMTok: Number(r.output), ...(r.cached ? { cachedInputPerMTok: Number(r.cached) } : {}) }]))),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['settings', 'pricing'] }),
  });
  return (
    <Card title="Preços por modelo (US$ por milhão de tokens)">
      <div className="small muted" style={{ marginBottom: 8 }}>Usados apenas para estimar custo quando o provedor não informa (OpenAI e Codex por chave de API). O Claude Code informa uma estimativa própria. Nada é estimado sem preço cadastrado — o custo aparece como “desconhecido”.</div>
      <table className="data">
        <thead><tr><th>Modelo</th><th>Entrada</th><th>Saída</th><th>Entrada em cache</th><th /></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {(['model', 'input', 'output', 'cached'] as const).map((k) => <td key={k}><input className="input" value={r[k]} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)))} /></td>)}
              <td><button className="btn ghost sm" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remover</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row" style={{ marginTop: 10 }}>
        <button className="btn sm" onClick={() => setRows([...rows, { model: '', input: '', output: '', cached: '' }])}>Adicionar modelo</button>
        <button className="btn primary sm" onClick={() => save.mutate()}>Salvar preços</button>
      </div>
      <ErrorNote error={save.error} />
    </Card>
  );
}
