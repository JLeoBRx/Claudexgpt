import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';

export interface LiveEvent {
  type: string;
  payload: Record<string, unknown>;
  at: string;
}

interface LiveState {
  connected: boolean;
  events: LiveEvent[];
}

const LiveContext = createContext<LiveState>({ connected: false, events: [] });

/** Maps server events to the query caches they invalidate. */
function keysFor(type: string): string[][] {
  if (type.startsWith('task.') || type === 'checkpoint.created' || type.startsWith('handoff.')) return [['tasks'], ['task'], ['dashboard']];
  if (type.startsWith('message.') || type.startsWith('conversation.')) return [['conversations'], ['conversation'], ['task']];
  if (type.startsWith('provider.') || type.startsWith('coordinator.')) return [['providers'], ['dashboard'], ['provider'], ['projects']];
  if (type.startsWith('approval.')) return [['approvals'], ['dashboard'], ['task']];
  if (type.startsWith('research.') || type.startsWith('memory.')) return [['research'], ['memory']];
  if (type.startsWith('agent.') || type === 'settings.updated') return [['agents'], ['settings'], ['dashboard']];
  return [];
}

export function LiveProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<LiveState>({ connected: false, events: [] });
  const pending = useRef(new Set<string>());
  const timer = useRef<number | null>(null);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let retry = 1000;
    const flush = () => {
      timer.current = null;
      for (const k of pending.current) void qc.invalidateQueries({ queryKey: JSON.parse(k) as string[] });
      pending.current.clear();
    };
    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.onopen = () => {
        retry = 1000;
        setState((s) => ({ ...s, connected: true }));
      };
      ws.onmessage = (msg) => {
        const ev = JSON.parse(String(msg.data)) as LiveEvent;
        if (ev.type === 'hello') return;
        setState((s) => ({ ...s, events: [ev, ...s.events].slice(0, 80) }));
        for (const k of keysFor(ev.type)) pending.current.add(JSON.stringify(k));
        if (timer.current === null) timer.current = window.setTimeout(flush, 400);
      };
      ws.onclose = () => {
        setState((s) => ({ ...s, connected: false }));
        if (!closed) window.setTimeout(connect, (retry = Math.min(retry * 2, 15_000)));
      };
    };
    connect();
    return () => {
      closed = true;
      ws?.close();
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [qc]);

  return <LiveContext.Provider value={state}>{children}</LiveContext.Provider>;
}

export const useLive = () => useContext(LiveContext);
