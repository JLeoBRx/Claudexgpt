import { useEffect, useState } from 'react';
import { NavLink, Route, Routes, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Brain, ClipboardList, Gauge, MessagesSquare, Moon, ScrollText, Server, Settings as SettingsIcon, ShieldCheck, Sun, LogOut } from 'lucide-react';
import { api, post, type Approval } from './api';
import { LiveProvider, useLive } from './live';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { TasksPage } from './pages/Tasks';
import { TaskDetailPage } from './pages/TaskDetail';
import { ConversationsPage } from './pages/Conversations';
import { ProvidersPage } from './pages/Providers';
import { MemoryPage } from './pages/Memory';
import { ApprovalsPage } from './pages/Approvals';
import { SettingsPage } from './pages/Settings';
import { AuditPage } from './pages/Audit';

export function App() {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<{ username: string | null }>('/auth/me'), retry: false });
  useEffect(() => {
    const onUnauth = () => qc.setQueryData(['me'], { username: null });
    window.addEventListener('aicc:unauthenticated', onUnauth);
    return () => window.removeEventListener('aicc:unauthenticated', onUnauth);
  }, [qc]);
  if (me.isLoading) return <div className="empty">Carregando…</div>;
  if (!me.data?.username) return <LoginPage onLogin={() => void qc.invalidateQueries()} />;
  return (
    <LiveProvider>
      <Shell username={me.data.username} />
    </LiveProvider>
  );
}

function Shell({ username }: { username: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { connected } = useLive();
  const approvals = useQuery({ queryKey: ['approvals', 'pending'], queryFn: () => api<Approval[]>('/approvals?status=pending'), refetchInterval: 15_000 });
  const [theme, setTheme] = useState<string>(document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('aicc-theme', next);
    setTheme(next);
  };
  const logout = async () => {
    await post('/auth/logout').catch(() => {});
    qc.setQueryData(['me'], { username: null });
    navigate('/');
  };
  const nav = [
    { to: '/', label: 'Dashboard', Icon: Gauge, end: true },
    { to: '/tasks', label: 'Tarefas', Icon: ClipboardList },
    { to: '/conversations', label: 'Conversas', Icon: MessagesSquare },
    { to: '/providers', label: 'Provedores', Icon: Server },
    { to: '/memory', label: 'Memória', Icon: Brain },
    { to: '/approvals', label: 'Aprovações', Icon: ShieldCheck, count: approvals.data?.length ?? 0 },
    { to: '/settings', label: 'Configurações', Icon: SettingsIcon },
    { to: '/audit', label: 'Auditoria', Icon: ScrollText },
  ];
  return (
    <div className="shell">
      <aside className="sidebar" aria-label="Navegação">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <span style={{ background: 'var(--agent-claude)' }} />
            <span style={{ background: 'var(--agent-chatgpt)' }} />
            <span style={{ background: 'var(--agent-codex)' }} />
          </span>
          AI Command Center
        </div>
        {nav.map(({ to, label, Icon, end, count }) => (
          <NavLink key={to} to={to} end={end} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
            <Icon size={16} aria-hidden /> {label}
            {count ? <span className="count" aria-label={`${count} pendentes`}>{count}</span> : null}
          </NavLink>
        ))}
        <div className="sidebar-footer">
          <span className="row"><span className={`live-dot${connected ? ' on' : ''}`} aria-hidden /> {connected ? 'Tempo real conectado' : 'Reconectando…'}</span>
          <span className="row"><Bot size={13} aria-hidden /> {username}</span>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="spacer" />
          <button className="btn ghost sm" onClick={toggleTheme} aria-label="Alternar tema">{theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}</button>
          <button className="btn ghost sm" onClick={() => void logout()}><LogOut size={15} aria-hidden /> Sair</button>
        </header>
        <main className="content">
          <Routes>
            <Route path="/" element={<DashboardPage />} />
            <Route path="/tasks" element={<TasksPage />} />
            <Route path="/tasks/:id" element={<TaskDetailPage />} />
            <Route path="/conversations" element={<ConversationsPage />} />
            <Route path="/conversations/:id" element={<ConversationsPage />} />
            <Route path="/providers" element={<ProvidersPage />} />
            <Route path="/memory" element={<MemoryPage />} />
            <Route path="/approvals" element={<ApprovalsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/audit" element={<AuditPage />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}
