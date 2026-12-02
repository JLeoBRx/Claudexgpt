import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, patch, post, type Provider, type ProviderError, type UsageDay } from '../api';
import { Empty, ErrorNote, fmtCompact, fmtDateTime, fmtInt, fmtTime, fmtUsd, HealthBadge, MeterRow, MiniBars, SimTag, timeAgo, Tone } from '../components/ui';

const AUTH_LABELS: Record<string, { tone: 'good' | 'critical' | 'warning' | 'neutral'; label: string }> = {
  configured: { tone: 'good', label: 'Credencial configurada' },
  logged_in: { tone: 'good', label: 'Login ativo' },
  not_required: { tone: 'neutral', label: 'Não requer credencial' },
  missing: { tone: 'critical', label: 'Credencial ausente' },
  not_logged_in: { tone: 'critical', label: 'Não logado' },
  invalid: { tone: 'critical', label: 'Credencial inválida' },
  unknown: { tone: 'neutral', label: 'Não verificado' },
};
const WINDOW_LABELS: Record<string, string> = { five_hour: 'Janela de 5 h', seven_day: 'Semanal', seven_day_opus: 'Semanal (Opus)', seven_day_sonnet: 'Semanal (Sonnet)', overage: 'Excedente' };

function resetLabel(epochSec: number): string {
  const iso = new Date(epochSec * 1000).toISOString();
  return epochSec * 1000 - Date.now() > 20 * 3600_000 ? fmtDateTime(iso) : fmtTime(iso).slice(0, 5);
}

export function ProvidersPage() {
  const providers = useQuery({ queryKey: ['providers'], queryFn: () => api<Provider[]>('/providers'), refetchInterval: 15_000 });
  return (
    <>
      <div className="page-head"><div><h1>Monitor de provedores</h1><div className="sub">Disponibilidade, autenticação, erros recentes, limites reportados e consumo</div></div></div>
      <div className="callout info small">
        Credenciais ficam apenas no arquivo <span className="kbd">.env</span> do servidor; aqui aparece só o <strong>nome</strong> da variável e se ela está configurada. A assinatura ChatGPT e a API da OpenAI têm faturamento separado; o Codex pode usar login ChatGPT ou chave de API, com limites próprios.
      </div>
      {(providers.data ?? []).map((p) => <ProviderCard key={p.id} p={p} />)}
      {providers.data?.length === 0 ? <Empty>Nenhum provedor.</Empty> : null}
    </>
  );
}

function ProviderCard({ p }: { p: Provider }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const monitor = useQuery({ queryKey: ['provider', p.id], queryFn: () => api<{ errors: ProviderError[]; usage: UsageDay[]; limits: Array<{ source: string; data: Record<string, unknown>; created_at: string }> }>(`/providers/${p.id}/monitor`), enabled: open, refetchInterval: open ? 20_000 : false });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['providers'] });
    void qc.invalidateQueries({ queryKey: ['provider', p.id] });
  };
  const check = useMutation({ mutationFn: () => post(`/providers/${p.id}/check`), onSuccess: refresh });
  const reset = useMutation({ mutationFn: () => post(`/providers/${p.id}/reset`), onSuccess: refresh });
  const toggle = useMutation({ mutationFn: () => patch(`/providers/${p.id}`, { enabled: !p.enabled }), onSuccess: refresh });
  const auth = AUTH_LABELS[p.authStatus] ?? AUTH_LABELS['unknown']!;
  const limits = p.limits as { status?: string; limitType?: string; utilization?: number; resetsAt?: string; windows?: Record<string, { utilization?: number; resetsAt?: number; status?: string }>; remaining?: Record<string, number>; source?: string; observedAt?: string };
  const windows = Object.entries(limits.windows ?? {});
  const usage = (monitor.data?.usage ?? []).slice().sort((a, b) => a.day.localeCompare(b.day));
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="row">{p.displayName} {p.isSimulated ? <SimTag /> : null}</h2>
          <div className="small muted">{p.id} · {p.kind} · modo de autenticação: {p.authMode}</div>
        </div>
        <div className="meta">
          <HealthBadge state={p.enabled ? p.healthState : 'disabled'} />
          <Tone tone={auth.tone}>{auth.label}</Tone>
        </div>
      </div>
      <div className="card-body">
        <div className="grid cols-2">
          <dl className="kv">
            <dt>Credencial</dt><dd>{p.credentialRef ? <><span className="kbd">{p.credentialRef}</span> · {p.credentialStatus}</> : p.credentialStatus}</dd>
            <dt>Detalhe</dt><dd className="small">{p.authDetail ?? p.healthReason ?? '—'}</dd>
            <dt>Disponível em</dt><dd>{p.availableAt ? `${fmtDateTime(p.availableAt)} (${timeAgo(p.availableAt)})` : 'agora'}</dd>
            <dt>Falhas seguidas</dt><dd>{p.consecutiveFailures}</dd>
            <dt>Último sucesso</dt><dd>{timeAgo(p.lastSuccessAt)}</dd>
            <dt>Último erro</dt><dd>{p.lastErrorAt ? `${p.lastErrorCategory ?? ''} · ${timeAgo(p.lastErrorAt)}` : '—'}</dd>
            <dt>Verificado</dt><dd>{timeAgo(p.lastHealthCheckAt)}</dd>
          </dl>
          <div className="stack">
            <h3>Limites reportados pelo provedor</h3>
            {windows.length ? (
              <div className="meters">
                {windows.map(([k, w]) => (
                  <MeterRow key={k} name={WINDOW_LABELS[k] ?? k} ratio={w.utilization ?? 0} figure={`${Math.round((w.utilization ?? 0) * 100)}%${w.resetsAt ? ` · reset ${resetLabel(w.resetsAt)}` : ''}`} title={w.resetsAt ? `reinicia em ${new Date(w.resetsAt * 1000).toLocaleString('pt-BR')}` : undefined} />
                ))}
              </div>
            ) : typeof limits.utilization === 'number' ? (
              <div className="meters"><MeterRow name={limits.limitType ?? 'Uso'} ratio={limits.utilization} /></div>
            ) : null}
            {limits.remaining ? (
              <div className="small muted">Restante: {Object.entries(limits.remaining).map(([k, v]) => `${k} ${fmtCompact(Number(v))}`).join(' · ')}</div>
            ) : null}
            {limits.source ? <div className="small tertiary">Fonte: {limits.source}{limits.observedAt ? ` · ${timeAgo(limits.observedAt)}` : ''}{limits.status ? ` · estado ${limits.status}` : ''}</div> : <div className="small tertiary">{p.kind === 'codex_cli' ? 'O Codex não expõe uso restante a programas (somente /status no CLI interativo).' : 'Nenhum limite reportado ainda.'}</div>}
          </div>
        </div>
        <div className="row wrap" style={{ marginTop: 12 }}>
          <button className="btn sm" onClick={() => check.mutate()} disabled={check.isPending}>{check.isPending ? 'Verificando…' : 'Verificar agora (sem custo)'}</button>
          <button className="btn sm" onClick={() => reset.mutate()}>Reiniciar estado</button>
          <button className="btn sm" onClick={() => toggle.mutate()}>{p.enabled ? 'Desativar' : 'Ativar'}</button>
          <button className="btn ghost sm" style={{ marginLeft: 'auto' }} onClick={() => setOpen((o) => !o)} aria-expanded={open}>{open ? 'Ocultar consumo e erros' : 'Consumo e erros recentes'}</button>
        </div>
        <ErrorNote error={check.error ?? reset.error ?? toggle.error} />
        {open ? (
          <div className="grid cols-2" style={{ marginTop: 12 }}>
            <div className="stack">
              <h3>Tokens por dia (14 dias)</h3>
              <MiniBars label="Tokens" data={usage.map((u) => ({ key: u.day, value: u.inputTokens + u.outputTokens, detail: `entrada ${fmtInt(u.inputTokens)} · saída ${fmtInt(u.outputTokens)} · custo ${fmtUsd(u.costUsd)} (${u.costSources.join(', ')}) · ${u.attempts} execuções` }))} />
            </div>
            <div className="stack">
              <h3>Erros recentes</h3>
              {monitor.data?.errors.length ? (
                <div className="table-wrap" style={{ maxHeight: 260, overflow: 'auto' }}>
                  <table className="data">
                    <thead><tr><th>Quando</th><th>Categoria</th><th>Mensagem</th></tr></thead>
                    <tbody>{monitor.data.errors.map((e) => <tr key={e.id}><td className="muted">{fmtTime(e.createdAt)}</td><td><strong>{e.category}</strong>{e.httpStatus ? ` · ${e.httpStatus}` : ''}{e.isSimulated ? ' (sim.)' : ''}</td><td className="small truncate" title={e.message}>{e.message}</td></tr>)}</tbody>
                  </table>
                </div>
              ) : <Empty>Sem erros registrados.</Empty>}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

