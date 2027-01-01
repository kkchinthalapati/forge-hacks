import React, { useCallback, useState } from 'react';
import type { AcceptCollabInviteResponse } from '../../../../packages/protocol/src/collabIde.ts';
import { CollabIdePanel } from './CollabIdePanel.tsx';
import { ForgeMark } from './ForgeMark.tsx';
import { Button } from './ui.tsx';

const SESSION_KEY = 'forge.collab.guest';

interface GuestSession {
  token: string;
  roomId: string;
  roomName: string;
  displayName: string;
}

/** Takes the one-time invite out of the address bar so it is not left in history or shared by accident. */
function takeInviteFromHash(): string | null {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
  if (token) window.history.replaceState(null, '', window.location.pathname);
  return token;
}

function readSession(): GuestSession | null {
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as GuestSession) : null;
  } catch {
    return null;
  }
}

/** Full-page guest view for /collab/join: redeem an invite, then the shared editor. */
export const CollabJoinView: React.FC = () => {
  const [invite, setInvite] = useState(() => takeInviteFromHash() ?? '');
  const [fromLink] = useState(invite !== '');
  // A fresh link always wins over a session left in this tab.
  const [session, setSession] = useState<GuestSession | null>(() => (fromLink ? null : readSession()));
  const [name, setName] = useState('');
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const leave = useCallback((reason: string | null) => {
    window.sessionStorage.removeItem(SESSION_KEY);
    setSession(null);
    setInvite('');
    setError(reason);
  }, []);

  const token = session?.token ?? null;
  const getToken = useCallback(() => token, [token]);
  const guestFetch = useCallback(
    async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${token}`);
      const res = await fetch(input, { ...init, headers });
      if (res.status === 401) leave('Your access to this room has ended. Ask the host for a new link.');
      return res;
    },
    [token, leave],
  );

  const join = async (e: React.FormEvent) => {
    e.preventDefault();
    setJoining(true);
    setError(null);
    try {
      const res = await fetch('/api/collab/invites/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: invite.trim(), displayName: name.trim() }),
      });
      const body = (await res.json()) as AcceptCollabInviteResponse & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `The host refused the invite (${res.status}).`);
      const next: GuestSession = {
        token: body.sessionToken,
        roomId: body.room.id,
        roomName: body.room.name,
        displayName: body.member.displayName,
      };
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
      setSession(next);
    } catch (err) {
      setError(err instanceof TypeError ? 'Cannot reach the host. Check that FORGE is still running there.' : (err as Error).message);
    } finally {
      setJoining(false);
    }
  };

  if (session) {
    return (
      <div className="flex h-full flex-col bg-canvas">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-3 py-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <ForgeMark className="h-6 w-6 shrink-0" />
            <h1 className="headline truncate text-[16px] font-semibold text-fg">{session.roomName}</h1>
          </div>
          <div className="flex shrink-0 items-center gap-3 text-[13px] text-fg-subtle">
            <span className="max-sm:hidden">Editing as {session.displayName}</span>
            <Button size="sm" variant="secondary" onClick={() => leave(null)}>
              Leave room
            </Button>
          </div>
        </header>
        <main className="flex min-h-0 flex-1 flex-col">
          <CollabIdePanel roomId={session.roomId} apiFetch={guestFetch} authTokenProvider={getToken} />
        </main>
      </div>
    );
  }

  return (
    <div className="flex h-full items-center justify-center overflow-y-auto bg-canvas p-6">
      <form onSubmit={(e) => void join(e)} className="w-full max-w-sm space-y-5">
        <ForgeMark className="h-10 w-10" />
        <div className="space-y-1.5">
          <h1 className="headline text-[26px] font-semibold leading-tight text-fg">Join the shared editor</h1>
          <p className="text-[14px] text-fg-subtle">
            You will edit files on the host&rsquo;s machine together. No account or install.
          </p>
        </div>
        {!fromLink && (
          <label className="block space-y-1.5 text-[13px] text-fg-muted">
            Invite
            <input className="field mono" value={invite} onChange={(e) => setInvite(e.target.value)} autoComplete="off" />
          </label>
        )}
        <label className="block space-y-1.5 text-[13px] text-fg-muted">
          Your name
          <input
            className="field"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={48}
            autoComplete="name"
            autoFocus
          />
        </label>
        {error && (
          <p role="alert" className="text-[13px] text-bad">
            {error}
          </p>
        )}
        <Button type="submit" variant="primary" busy={joining} disabled={!name.trim() || !invite.trim()}>
          Join room
        </Button>
      </form>
    </div>
  );
};
