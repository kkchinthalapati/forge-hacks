import React, { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { api } from '../lib/api.ts';
import { Button, Field } from './ui.tsx';

export const Wordmark: React.FC = () => (
  <div className="flex items-center gap-2.5">
    <span className="flex h-6 w-6 items-center justify-center rounded bg-fg mono text-[12px] font-bold text-canvas" aria-hidden="true">
      F
    </span>
    <span className="text-[14px] font-semibold tracking-[0.02em]">FORGE</span>
  </div>
);

export const FormError: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p role="alert" className="rounded-md border border-bad/25 bg-bad/[0.07] px-3 py-2 text-[12.5px] leading-relaxed text-bad">
    {children}
  </p>
);

interface AuthGateProps {
  /** Why the user landed here, e.g. an expired token. */
  notice: string | null;
  initialEmail?: string;
  onToken: (token: string) => void;
  onGoJoin: () => void;
}

/** Shown when this browser has no session: email login for returning users, host token as the way in for new ones. */
export const AuthGate: React.FC<AuthGateProps> = ({ notice, initialEmail = '', onToken, onGoJoin }) => {
  const [mode, setMode] = useState<'login' | 'token'>('login');
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const switchMode = (next: 'login' | 'token') => {
    setMode(next);
    setError(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'token') {
      if (token.trim()) onToken(token.trim());
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.login({ email: email.trim(), password });
      onToken(res.token);
    } catch (err) {
      setError((err as Error).message);
      setPassword('');
      setBusy(false);
    }
  };

  const shown = error ?? notice;

  return (
    <main className="flex h-full overflow-y-auto p-6">
      <div className="m-auto w-full max-w-sm">
        <Wordmark />
        <form key={mode} onSubmit={submit} className="mt-6 space-y-4">
          <div>
            <h1 className="text-[17px] font-semibold text-fg">{mode === 'login' ? 'Log in' : 'Connect with a host token'}</h1>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-fg-subtle">
              {mode === 'login' ? (
                <>
                  First time here? Open the link printed by <span className="mono text-fg-muted">npm start</span> to create your account.
                </>
              ) : (
                <>
                  Paste the token from the link printed by <span className="mono text-fg-muted">npm start</span> or{' '}
                  <span className="mono text-fg-muted">npm run dev</span>.
                </>
              )}
            </p>
          </div>

          {shown && <FormError>{shown}</FormError>}

          {mode === 'login' ? (
            <>
              <Field label="Email">
                {(id) => (
                  <input
                    id={id}
                    type="email"
                    autoComplete="username"
                    className="field"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoFocus={!initialEmail}
                    required
                  />
                )}
              </Field>
              <Field label="Password">
                {(id) => (
                  <input
                    id={id}
                    type="password"
                    autoComplete="current-password"
                    className="field"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoFocus={Boolean(initialEmail)}
                    required
                  />
                )}
              </Field>
              <Button type="submit" variant="primary" className="w-full" busy={busy} disabled={!email.trim() || !password}>
                Log in
              </Button>
            </>
          ) : (
            <>
              <Field label="Host token">
                {(id) => (
                  <div className="relative">
                    <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-faint" />
                    <input
                      id={id}
                      type="password"
                      autoComplete="off"
                      className="field pl-8 mono text-[12px]"
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      autoFocus
                    />
                  </div>
                )}
              </Field>
              <Button type="submit" variant="primary" className="w-full" disabled={!token.trim()}>
                Connect as host
              </Button>
            </>
          )}
        </form>

        <div className="mt-5 flex flex-col gap-1 border-t border-line pt-4">
          <Button variant="ghost" onClick={() => switchMode(mode === 'login' ? 'token' : 'login')}>
            {mode === 'login' ? 'Use a host token instead' : 'Log in with email instead'}
          </Button>
          <Button variant="ghost" onClick={onGoJoin}>
            Join a teammate&apos;s room
          </Button>
        </div>
      </div>
    </main>
  );
};
