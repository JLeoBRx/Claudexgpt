import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, post, type Agent, type Conversation, type Message } from '../api';
import { AgentLabel, agentColor, Empty, ErrorNote, fmtTime, timeAgo } from '../components/ui';

const KIND_LABELS: Record<string, string> = {
  user_request: 'solicitação', message: 'mensagem', request_analysis: 'pedido de análise', question: 'pergunta', challenge: 'questionamento',
  second_opinion: 'segunda opinião', review_request: 'pedido de revisão', review: 'revisão', delegation: 'delegação', result: 'resultado',
  answer: 'resposta', error_report: 'erro', handoff: 'transferência', handback: 'retorno', conclusion: 'conclusão', system: 'sistema',
};

export function ConversationsPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [status, setStatus] = useState<'' | 'open' | 'closed'>('');
  const list = useQuery({ queryKey: ['conversations', status], queryFn: () => api<Conversation[]>(`/conversations${status ? `?status=${status}` : ''}`), refetchInterval: 15_000 });
  const selected = id ?? list.data?.[0]?.id;
  return (
    <>
      <div className="page-head">
        <div><h1>Conversas</h1><div className="sub">Mensagens entre Claude, ChatGPT, Codex, você e o orquestrador — registradas e consultáveis</div></div>
        <div className="actions chips">
          {(['', 'open', 'closed'] as const).map((s) => <button key={s} className={`chip${status === s ? ' active' : ''}`} onClick={() => setStatus(s)}>{s === '' ? 'Todas' : s === 'open' ? 'Abertas' : 'Encerradas'}</button>)}
        </div>
      </div>
      <section className="card split">
        <div className="list">
          {list.data?.length ? list.data.map((c) => (
            <div key={c.id} className={`list-item${c.id === selected ? ' active' : ''}`} onClick={() => navigate(`/conversations/${c.id}`)} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && navigate(`/conversations/${c.id}`)}>
              <div style={{ fontWeight: 500 }} className="truncate">{c.topic}</div>
              <div className="row small muted" style={{ marginTop: 4 }}>
                <span className="row" style={{ gap: 3 }} aria-label="participantes">{(c.participants ?? []).map((p) => <span key={p} className="agent-dot" title={p} style={{ background: agentColor(p) }} />)}</span>
                <span>{c.messageCount} msg</span>
                <span style={{ marginLeft: 'auto' }}>{c.status === 'closed' ? 'encerrada' : timeAgo(c.lastMessageAt ?? c.updatedAt)}</span>
              </div>
            </div>
          )) : <Empty>{list.isLoading ? 'Carregando…' : 'Nenhuma conversa.'}</Empty>}
        </div>
        <div className="detail">{selected ? <Thread id={selected} /> : <Empty>Selecione uma conversa.</Empty>}</div>
      </section>
    </>
  );
}

function Thread({ id }: { id: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['conversation', id], queryFn: () => api<{ conversation: Conversation; messages: Message[] }>(`/conversations/${id}`), refetchInterval: 8_000 });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<Agent[]>('/agents') });
  const [to, setTo] = useState('');
  const [content, setContent] = useState('');
  const [expectsReply, setExpectsReply] = useState(true);
  const end = useRef<HTMLDivElement>(null);
  const send = useMutation({
    mutationFn: () => post<{ limited: string | null; replyTask: { id: string } | null }>(`/conversations/${id}/messages`, { to: to || null, content, expectsReply }),
    onSuccess: () => {
      setContent('');
      void qc.invalidateQueries({ queryKey: ['conversation', id] });
    },
  });
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [q.data?.messages.length]);
  if (!q.data) return <Empty>Carregando…</Empty>;
  const { conversation, messages } = q.data;
  const byId = new Map(messages.map((m) => [m.id, m]));
  return (
    <>
      <div className="card-head" style={{ borderBottom: '1px solid var(--border)', paddingBottom: 12 }}>
        <div>
          <h2>{conversation.topic}</h2>
          <div className="small muted">{conversation.messageCount}/{conversation.maxMessages} mensagens · {conversation.status === 'closed' ? `encerrada (${conversation.closedReason ?? ''})` : 'aberta'}{conversation.rootTaskId ? <> · <Link to={`/tasks/${conversation.rootTaskId}`}>tarefa</Link></> : null}</div>
        </div>
      </div>
      <div className="thread" style={{ overflow: 'auto', flex: 1 }}>
        {messages.map((m) => {
          const replyTo = m.inReplyTo ? byId.get(m.inReplyTo) : null;
          const limited = typeof m.payload['limited'] === 'string' ? (m.payload['limited'] as string) : null;
          return (
            <article key={m.id} className={`msg${m.fromAgentId === 'user' ? ' user' : ''}${m.kind === 'system' ? ' system' : ''}`} style={{ borderLeftColor: agentColor(m.fromAgentId) }}>
              <div className="msg-head">
                <AgentLabel id={m.fromAgentId} />
                {m.toAgentId ? <>→ <AgentLabel id={m.toAgentId} /></> : null}
                <span className="kbd">{KIND_LABELS[m.kind] ?? m.kind}</span>
                {m.expectsReply ? <span className="small muted">aguarda resposta{m.replyTaskId ? <> · <Link to={`/tasks/${m.replyTaskId}`}>tarefa</Link></> : null}</span> : null}
                {m.isSimulated ? <span className="tag-sim">Simulado</span> : null}
                <time>{fmtTime(m.createdAt)}</time>
              </div>
              {replyTo ? <div className="small tertiary" style={{ marginBottom: 4 }}>em resposta a {replyTo.fromAgentId}: “{replyTo.content.slice(0, 90)}{replyTo.content.length > 90 ? '…' : ''}”</div> : null}
              <div className="msg-body">{m.content}</div>
              {limited ? <div className="small" style={{ marginTop: 4 }}>⚠ {limited}</div> : null}
            </article>
          );
        })}
        <div ref={end} />
      </div>
      <form className="stack" style={{ padding: 12, borderTop: '1px solid var(--border)' }} onSubmit={(e) => { e.preventDefault(); send.mutate(); }}>
        <div className="row">
          <select className="select" style={{ width: 200 }} value={to} onChange={(e) => setTo(e.target.value)} aria-label="Destinatário">
            <option value="">Para: todos (nota)</option>
            {(agents.data ?? []).filter((a) => a.enabled).map((a) => <option key={a.id} value={a.id}>Para: {a.name}</option>)}
          </select>
          <label className="check small"><input type="checkbox" checked={expectsReply} disabled={!to} onChange={(e) => setExpectsReply(e.target.checked)} /> Esperar resposta (cria tarefa)</label>
        </div>
        <div className="row">
          <textarea className="textarea" style={{ minHeight: 44 }} value={content} onChange={(e) => setContent(e.target.value)} placeholder="Escreva uma mensagem para um agente…" aria-label="Mensagem" />
          <button className="btn primary" type="submit" disabled={!content.trim() || send.isPending}>Enviar</button>
        </div>
        <ErrorNote error={send.error} />
        {send.data?.limited ? <div className="callout small">{send.data.limited}</div> : null}
      </form>
    </>
  );
}
