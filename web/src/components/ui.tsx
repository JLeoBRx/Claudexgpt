import { useState, type ReactNode } from 'react';
import {
  AlertTriangle, Ban, CheckCircle2, CircleDashed, Clock, Hourglass, KeyRound, Loader2, PauseCircle, PlayCircle, ShieldAlert, XCircle,
} from 'lucide-react';
import type { HealthState, TaskStatus } from '../api';

// ---------------------------------------------------------------- formatting
export const fmtInt = (n: number) => new Intl.NumberFormat('pt-BR').format(n);
export const fmtCompact = (n: number) => new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
export const fmtUsd = (n: number) => (n === 0 ? 'US$ 0' : n < 0.01 ? `US$ ${n.toFixed(4)}` : `US$ ${n.toFixed(2)}`);
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) return `em ${humanDuration(-s)}`;
  if (s < 45) return 'agora';
  return `há ${humanDuration(s)}`;
}
export function humanDuration(sec: number): string {
  if (sec < 90) return `${Math.max(1, Math.round(sec))}s`;
  const m = Math.round(sec / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}min` : ''}`;
  return `${Math.round(h / 24)} dias`;
}

// ---------------------------------------------------------------- agent identity
const AGENT_VARS: Record<string, string> = { claude: 'var(--agent-claude)', chatgpt: 'var(--agent-chatgpt)', codex: 'var(--agent-codex)' };
export const agentColor = (id: string | null | undefined) => (id && AGENT_VARS[id]) || 'var(--agent-other)';
const AGENT_NAMES: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT', codex: 'Codex', user: 'Você', orchestrator: 'Orquestrador' };
export const agentName = (id: string | null | undefined) => (id ? (AGENT_NAMES[id] ?? id) : '—');

export function AgentLabel({ id, muted }: { id: string | null | undefined; muted?: boolean }) {
  if (!id) return <span className="tertiary">—</span>;
  return (
    <span className={`agent${muted ? ' muted' : ''}`}>
      <span className="agent-dot" style={{ background: agentColor(id) }} aria-hidden />
      {agentName(id)}
    </span>
  );
}

export function AgentAvatar({ id }: { id: string }) {
  return (
    <span className="agent-avatar" style={{ background: agentColor(id) }} aria-hidden>
      {agentName(id).slice(0, 1)}
    </span>
  );
}

// ---------------------------------------------------------------- status (icon + label, never color alone)
type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'neutral' | 'accent';
const HEALTH: Record<HealthState, { tone: Tone; label: string; Icon: typeof CheckCircle2 }> = {
  available: { tone: 'good', label: 'Disponível', Icon: CheckCircle2 },
  unknown: { tone: 'neutral', label: 'Não verificado', Icon: CircleDashed },
  degraded: { tone: 'warning', label: 'Degradado', Icon: AlertTriangle },
  rate_limited: { tone: 'serious', label: 'Limite de taxa', Icon: Clock },
  usage_limited: { tone: 'serious', label: 'Limite de uso', Icon: Hourglass },
  quota_exhausted: { tone: 'critical', label: 'Cota esgotada', Icon: Ban },
  auth_error: { tone: 'critical', label: 'Erro de autenticação', Icon: KeyRound },
  unavailable: { tone: 'critical', label: 'Indisponível', Icon: XCircle },
  disabled: { tone: 'neutral', label: 'Desativado', Icon: PauseCircle },
};
export function HealthBadge({ state }: { state: HealthState }) {
  const h = HEALTH[state] ?? HEALTH.unknown;
  return (
    <span className="badge" title={state}>
      <h.Icon size={13} className={`ico-${h.tone}`} aria-hidden />
      {h.label}
    </span>
  );
}

const TASK: Record<TaskStatus, { tone: Tone; label: string; Icon: typeof CheckCircle2 }> = {
  pending: { tone: 'neutral', label: 'Pendente', Icon: CircleDashed },
  queued: { tone: 'neutral', label: 'Na fila', Icon: Clock },
  running: { tone: 'accent', label: 'Executando', Icon: PlayCircle },
  waiting: { tone: 'neutral', label: 'Aguardando', Icon: Hourglass },
  waiting_approval: { tone: 'warning', label: 'Aguardando aprovação', Icon: ShieldAlert },
  interrupted: { tone: 'serious', label: 'Interrompida', Icon: AlertTriangle },
  paused: { tone: 'warning', label: 'Pausada', Icon: PauseCircle },
  completed: { tone: 'good', label: 'Concluída', Icon: CheckCircle2 },
  failed: { tone: 'critical', label: 'Falhou', Icon: XCircle },
  cancelled: { tone: 'neutral', label: 'Cancelada', Icon: Ban },
};
export function TaskBadge({ status }: { status: TaskStatus }) {
  const t = TASK[status] ?? TASK.queued;
  return (
    <span className="badge">
      {status === 'running' ? <Loader2 size={13} className="ico-accent spin" aria-hidden /> : <t.Icon size={13} className={`ico-${t.tone}`} aria-hidden />}
      {t.label}
    </span>
  );
}
export const taskStatusLabel = (s: TaskStatus) => TASK[s]?.label ?? s;

export function Tone({ tone, children }: { tone: Tone; children: ReactNode }) {
  const Icon = tone === 'good' ? CheckCircle2 : tone === 'critical' ? XCircle : tone === 'neutral' ? CircleDashed : AlertTriangle;
  return (
    <span className="badge">
      <Icon size={13} className={`ico-${tone}`} aria-hidden />
      {children}
    </span>
  );
}

export const SimTag = () => <span className="tag-sim" title="Provedor simulado: apenas testes/demonstração — não é um modelo real">Simulado</span>;

// ---------------------------------------------------------------- figures
export function StatTile({ label, value, note }: { label: string; value: number | string; note?: string }) {
  return (
    <div className="card stat">
      <div className="label">{label}</div>
      <div className="value">{typeof value === 'number' ? fmtCompact(value) : value}</div>
      {note ? <div className="note">{note}</div> : null}
    </div>
  );
}

/** Meter: fill carries severity, track is a lighter step of the same ramp; severity also has icon + text. */
export function MeterRow({ name, ratio, figure, title }: { name: string; ratio: number; figure?: string; title?: string }) {
  const r = Math.max(0, Math.min(1, ratio));
  const sev = r >= 0.95 ? 'critical' : r >= 0.8 ? 'warning' : '';
  const pct = `${Math.round(r * 100)}%`;
  return (
    <div className="meter-row" title={title}>
      <span className="name">{name}</span>
      <div className={`meter ${sev}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(r * 100)} aria-label={`${name}: ${pct}`}>
        <span style={{ width: pct }} />
      </div>
      <span className="figure">
        {sev ? <AlertTriangle size={12} className={sev === 'critical' ? 'ico-critical' : 'ico-warning'} aria-label={sev === 'critical' ? 'crítico' : 'atenção'} /> : null}
        {figure ?? pct}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- small column chart (single series, hover + table twin)
export function MiniBars({ data, label, format = fmtCompact, height = 120 }: { data: Array<{ key: string; value: number; detail?: string }>; label: string; format?: (n: number) => string; height?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  if (data.length === 0) return <div className="empty small">Sem dados no período.</div>;
  const max = Math.max(...data.map((d) => d.value), 1);
  const nice = niceMax(max);
  const width = 560;
  const padL = 40;
  const padB = 22;
  const plotH = height - padB - 8;
  const band = (width - padL) / data.length;
  const barW = Math.min(24, band * 0.6);
  return (
    <div style={{ position: 'relative' }}>
      <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 4 }}>
        <button className="btn ghost sm" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>{asTable ? 'Ver gráfico' : 'Ver tabela'}</button>
      </div>
      {asTable ? (
        <table className="data">
          <thead><tr><th>Dia</th><th className="num">{label}</th><th>Detalhe</th></tr></thead>
          <tbody>{data.map((d) => <tr key={d.key}><td>{d.key}</td><td className="num">{format(d.value)}</td><td className="muted">{d.detail ?? ''}</td></tr>)}</tbody>
        </table>
      ) : (
        <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${label} por dia`}>
          {[0, 0.5, 1].map((f) => {
            const y = 8 + plotH - f * plotH;
            return (
              <g key={f}>
                {f > 0 ? <line className="gridline" x1={padL} x2={width} y1={y} y2={y} /> : null}
                <text className="tick" x={padL - 6} y={y + 3} textAnchor="end">{format(nice * f)}</text>
              </g>
            );
          })}
          <line className="baseline" x1={padL} x2={width} y1={8 + plotH} y2={8 + plotH} />
          {data.map((d, i) => {
            const h = (d.value / nice) * plotH;
            const x = padL + i * band + (band - barW) / 2;
            const y = 8 + plotH - h;
            const r = Math.min(4, h, barW / 2);
            const path = h <= 0 ? '' : `M${x},${8 + plotH} V${y + r} Q${x},${y} ${x + r},${y} H${x + barW - r} Q${x + barW},${y} ${x + barW},${y + r} V${8 + plotH} Z`;
            return (
              <g key={d.key} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                <rect className="hit" x={padL + i * band} y={8} width={band} height={plotH} />
                {path ? <path className={`bar${hover === i ? ' active' : ''}`} d={path} /> : null}
                {data.length <= 14 && (i === 0 || i === data.length - 1 || hover === i) ? (
                  <text className="tick" x={x + barW / 2} y={height - 6} textAnchor="middle">{d.key.slice(5)}</text>
                ) : null}
              </g>
            );
          })}
        </svg>
      )}
      {!asTable && hover !== null && data[hover] ? (
        <div className="tooltip" style={{ left: `${((padL + hover * band + band / 2) / width) * 100}%`, top: 0, transform: 'translateX(-50%)' }}>
          <strong>{data[hover]!.key}</strong> · {label}: {format(data[hover]!.value)}
          {data[hover]!.detail ? <div className="muted">{data[hover]!.detail}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function niceMax(v: number): number {
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
}

// ---------------------------------------------------------------- containers
export function Card({ title, meta, children, flush, actions }: { title?: ReactNode; meta?: ReactNode; children: ReactNode; flush?: boolean; actions?: ReactNode }) {
  return (
    <section className="card">
      {title || meta || actions ? (
        <div className="card-head">
          {typeof title === 'string' ? <h2>{title}</h2> : title}
          <div className="meta">{meta}{actions}</div>
        </div>
      ) : null}
      <div className={`card-body${flush ? ' flush' : ''}`}>{children}</div>
    </section>
  );
}

export function Modal({ title, onClose, children, footer }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={title} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="card-head"><h2>{title}</h2><div className="meta"><button className="btn ghost sm" onClick={onClose} aria-label="Fechar">✕</button></div></div>
        <div className="card-body" style={{ paddingTop: 14 }}>{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  const e = error as { message?: string; issues?: Array<{ path: string; message: string }> };
  return (
    <div className="callout critical small">
      {e.message ?? 'Erro'}
      {e.issues?.length ? <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>{e.issues.map((i) => <li key={i.path}>{i.path}: {i.message}</li>)}</ul> : null}
    </div>
  );
}
