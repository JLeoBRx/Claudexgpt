import { useState, type FormEvent } from 'react';
import { post } from '../api';
import { ErrorNote } from '../components/ui';

export function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post('/auth/login', { username, password });
      onLogin();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="login">
      <form className="card" onSubmit={(e) => void submit(e)}>
        <div className="card-head"><h1>AI Command Center</h1></div>
        <div className="card-body stack">
          <p className="muted" style={{ margin: 0 }}>Painel de orquestração de agentes. Entre com o usuário administrador configurado no servidor.</p>
          <label className="field"><span>Usuário</span><input className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required /></label>
          <label className="field"><span>Senha</span><input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></label>
          <ErrorNote error={error} />
          <button className="btn primary" type="submit" disabled={busy}>{busy ? 'Entrando…' : 'Entrar'}</button>
        </div>
      </form>
    </div>
  );
}
