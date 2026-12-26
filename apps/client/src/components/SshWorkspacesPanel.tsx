import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  KeyRound,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import type {
  SshAuditEntry,
  SshAuthMode,
  SshBinaryStatus,
  SshConnectionState,
  SshConnectResult,
  SshExecRecord,
  SshHostKeyPolicy,
  SshWorkspaceProfile,
} from '../../../../packages/protocol/src/sshWorkspaces.ts';
import { Badge, Button, Dot, Spinner, cx } from './ui.tsx';

function stateBadgeMeta(state: SshConnectionState): { label: string; tone: 'ok' | 'run' | 'warn' | 'bad' | 'faint'; live?: boolean } {
  switch (state) {
    case 'connected':
      return { label: 'Connected', tone: 'ok' };
    case 'connecting':
      return { label: 'Connecting', tone: 'run', live: true };
    case 'degraded':
      return { label: 'Degraded', tone: 'warn' };
    case 'host-key-error':
      return { label: 'Host key error', tone: 'bad' };
    case 'auth-failed':
      return { label: 'Auth failed', tone: 'bad' };
    default:
      return { label: 'Disconnected', tone: 'faint' };
  }
}

export interface SshWorkspacesPanelProps {
  projectId?: string | null;
  apiFetch: <T = unknown>(url: string, init?: RequestInit) => Promise<T>;
  role: 'host' | 'editor' | 'viewer' | string;
}

interface ProfileFormState {
  id: string | null;
  name: string;
  host: string;
  port: string;
  username: string;
  remoteRepoPath: string;
  authMode: SshAuthMode;
  keyEnvOrPathRef: string;
  hostKeyPolicy: SshHostKeyPolicy;
  hostKeyFingerprint: string;
  allowRead: boolean;
  allowWrite: boolean;
  allowExec: boolean;
  allowedRemotePathsText: string;
}

const EMPTY_FORM: ProfileFormState = {
  id: null,
  name: '',
  host: '',
  port: '22',
  username: '',
  remoteRepoPath: '/workspace/repo',
  authMode: 'ssh-agent',
  keyEnvOrPathRef: '',
  hostKeyPolicy: 'strict-pin',
  hostKeyFingerprint: '',
  allowRead: true,
  allowWrite: false,
  allowExec: false,
  allowedRemotePathsText: '/workspace/repo',
};

export const SshWorkspacesPanel: React.FC<SshWorkspacesPanelProps> = ({
  projectId = null,
  apiFetch,
  role,
}) => {
  const isViewer = role === 'viewer';

  const [binaryStatus, setBinaryStatus] = useState<SshBinaryStatus | null>(null);
  const [profiles, setProfiles] = useState<SshWorkspaceProfile[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Modal / edit profile state
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ProfileFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  // Host-key pin inline state
  const [pinInput, setPinInput] = useState('');
  const [pinBusy, setPinBusy] = useState(false);

  // Connect / exec state
  const [connectBusy, setConnectBusy] = useState(false);
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [execBusy, setExecBusy] = useState(false);
  const [activeExecId, setActiveExecId] = useState<string | null>(null);
  const [history, setHistory] = useState<SshExecRecord[]>([]);
  const [audit, setAudit] = useState<SshAuditEntry[]>([]);
  const [auditOpen, setAuditOpen] = useState(false);

  const selected = useMemo(
    () => profiles.find((p) => p.id === selectedId) ?? profiles[0] ?? null,
    [profiles, selectedId],
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
      const [statusRes, listRes] = await Promise.all([
        apiFetch<{ ssh: SshBinaryStatus }>('/api/ssh/status').catch(() => null),
        apiFetch<{ profiles: SshWorkspaceProfile[] }>(`/api/ssh/profiles${qs}`),
      ]);
      if (statusRes?.ssh) setBinaryStatus(statusRes.ssh);
      const nextProfiles = listRes.profiles ?? [];
      setProfiles(nextProfiles);
      if (nextProfiles.length > 0 && !nextProfiles.some((p) => p.id === selectedId)) {
        setSelectedId(nextProfiles[0]!.id);
      }
    } catch (err) {
      setError((err as Error).message || 'Could not load SSH workspace profiles.');
    } finally {
      setLoading(false);
    }
  }, [apiFetch, projectId, selectedId]);

  const loadProfileDetails = useCallback(
    async (profileId: string) => {
      try {
        const [histRes, auditRes] = await Promise.all([
          apiFetch<{ history: SshExecRecord[] }>(`/api/ssh/profiles/${encodeURIComponent(profileId)}/history?limit=25`),
          apiFetch<{ entries: SshAuditEntry[] }>(`/api/ssh/profiles/${encodeURIComponent(profileId)}/audit?limit=40`),
        ]);
        setHistory(histRes.history ?? []);
        setAudit(auditRes.entries ?? []);
      } catch {
        setHistory([]);
        setAudit([]);
      }
    },
    [apiFetch],
  );

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!selected) {
      setHistory([]);
      setAudit([]);
      return;
    }
    setCwd(selected.remoteRepoPath);
    setPinInput(selected.hostKeyFingerprint ?? '');
    setConfirmed(false);
    void loadProfileDetails(selected.id);
  }, [selected?.id, loadProfileDetails]);

  const openCreateModal = () => {
    setForm({ ...EMPTY_FORM });
    setFormOpen(true);
    setError(null);
  };

  const openEditModal = (profile: SshWorkspaceProfile) => {
    setForm({
      id: profile.id,
      name: profile.name,
      host: profile.host,
      port: String(profile.port),
      username: profile.username,
      remoteRepoPath: profile.remoteRepoPath,
      authMode: profile.authMode,
      keyEnvOrPathRef: profile.keyEnvOrPathRef ?? '',
      hostKeyPolicy: profile.hostKeyPolicy,
      hostKeyFingerprint: profile.hostKeyFingerprint ?? '',
      allowRead: profile.permissions.allowRead,
      allowWrite: profile.permissions.allowWrite,
      allowExec: profile.permissions.allowExec,
      allowedRemotePathsText: profile.permissions.allowedRemotePaths.join('\n'),
    });
    setFormOpen(true);
    setError(null);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isViewer) return;
    setSaving(true);
    setError(null);
    const allowedRemotePaths = form.allowedRemotePathsText
      .split(/\r?\n|,/)
      .map((s) => s.trim())
      .filter(Boolean);

    const payload = {
      projectId,
      name: form.name.trim(),
      host: form.host.trim(),
      port: Number(form.port || 22),
      username: form.username.trim(),
      remoteRepoPath: form.remoteRepoPath.trim(),
      authMode: form.authMode,
      keyEnvOrPathRef: form.authMode === 'key-ref' ? form.keyEnvOrPathRef.trim() : null,
      hostKeyPolicy: form.hostKeyPolicy,
      hostKeyFingerprint: form.hostKeyFingerprint.trim() || null,
      permissions: {
        allowRead: form.allowRead,
        allowWrite: form.allowWrite,
        allowExec: form.allowExec,
        allowedRemotePaths: allowedRemotePaths.length > 0 ? allowedRemotePaths : [form.remoteRepoPath.trim()],
      },
    };

    try {
      const saved = form.id
        ? await apiFetch<SshWorkspaceProfile>(`/api/ssh/profiles/${encodeURIComponent(form.id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await apiFetch<SshWorkspaceProfile>('/api/ssh/profiles', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
      setFormOpen(false);
      setSelectedId(saved.id);
      setNotice({ tone: 'ok', text: form.id ? 'SSH profile updated.' : 'SSH profile added.' });
      await loadAll();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteProfile = async (profile: SshWorkspaceProfile) => {
    if (isViewer) return;
    try {
      await apiFetch(`/api/ssh/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' });
      setNotice({ tone: 'ok', text: `Removed profile "${profile.name}".` });
      if (selectedId === profile.id) setSelectedId(null);
      await loadAll();
    } catch (err) {
      setNotice({ tone: 'err', text: (err as Error).message });
    }
  };

  const handlePinHostKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || isViewer || !pinInput.trim()) return;
    setPinBusy(true);
    setNotice(null);
    try {
      const updated = await apiFetch<SshWorkspaceProfile>(
        `/api/ssh/profiles/${encodeURIComponent(selected.id)}/pin-host-key`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fingerprint: pinInput.trim() }),
        },
      );
      setProfiles((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setNotice({ tone: 'ok', text: 'Host key SHA-256 fingerprint pinned.' });
      void loadProfileDetails(updated.id);
    } catch (err) {
      setNotice({ tone: 'err', text: (err as Error).message });
    } finally {
      setPinBusy(false);
    }
  };

  const handleConnection = async (action: 'connect' | 'reconnect' | 'disconnect') => {
    if (!selected || isViewer) return;
    setConnectBusy(true);
    setNotice(null);
    try {
      if (action === 'disconnect') {
        const updated = await apiFetch<SshWorkspaceProfile>(
          `/api/ssh/profiles/${encodeURIComponent(selected.id)}/disconnect`,
          { method: 'POST' },
        );
        setProfiles((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        setNotice({ tone: 'ok', text: 'Disconnected.' });
      } else {
        const res = await apiFetch<SshConnectResult>(
          `/api/ssh/profiles/${encodeURIComponent(selected.id)}/${action}`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) },
        );
        setProfiles((prev) => prev.map((p) => (p.id === res.profile.id ? res.profile : p)));
        setNotice({ tone: res.connected ? 'ok' : 'err', text: res.message });
      }
      void loadProfileDetails(selected.id);
    } catch (err) {
      setNotice({ tone: 'err', text: (err as Error).message });
      await loadAll();
    } finally {
      setConnectBusy(false);
    }
  };

  const handleExec = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || isViewer || !command.trim() || !confirmed) return;
    setExecBusy(true);
    setNotice(null);
    try {
      const rec = await apiFetch<SshExecRecord>(
        `/api/ssh/profiles/${encodeURIComponent(selected.id)}/exec`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            command: command.trim(),
            cwd: cwd.trim() || selected.remoteRepoPath,
            confirmed: true,
          }),
        },
      );
      setActiveExecId(rec.id);
      setHistory((prev) => [rec, ...prev]);
      setCommand('');
      setConfirmed(false);
      setNotice({
        tone: rec.status === 'completed' ? 'ok' : 'err',
        text: rec.error || `Command ${rec.status} (exit ${rec.exitCode ?? '—'}).`,
      });
      void loadProfileDetails(selected.id);
    } catch (err) {
      setNotice({ tone: 'err', text: (err as Error).message });
    } finally {
      setExecBusy(false);
      setActiveExecId(null);
    }
  };

  const handleCancelExec = async () => {
    if (!activeExecId) return;
    try {
      await apiFetch(`/api/ssh/exec/${encodeURIComponent(activeExecId)}/cancel`, { method: 'POST' });
    } catch {
      // ignore cancel errors
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto text-fg">
      {/* Header & SSH CLI status */}
      <section className="rounded-lg border border-line bg-surface">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Server className="h-4 w-4 text-brand-light" aria-hidden="true" />
            <h2 className="text-[13px] font-semibold text-fg">Remote SSH Workspaces</h2>
            {binaryStatus && (
              <Badge tone={binaryStatus.available ? 'ok' : 'warn'} title={binaryStatus.detail}>
                <Dot tone={binaryStatus.available ? 'ok' : 'warn'} />
                {binaryStatus.available ? 'SSH CLI available' : 'SSH CLI unavailable'}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" icon={<RefreshCw className={cx('h-3 w-3', loading && 'animate-spin')} />} onClick={() => void loadAll()}>
              Refresh
            </Button>
            {!isViewer && (
              <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={openCreateModal}>
                Add workspace
              </Button>
            )}
          </div>
        </header>

        {binaryStatus && !binaryStatus.available && (
          <div role="alert" className="flex items-start gap-2 border-b border-warn/30 bg-warn/[0.08] px-4 py-2 text-[12px] text-fg-muted">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden="true" />
            <span>{binaryStatus.detail} Connections will report an honest offline error until OpenSSH is installed.</span>
          </div>
        )}

        {notice && (
          <div
            role="status"
            className={cx(
              'flex items-center justify-between gap-2 border-b px-4 py-1.5 text-[12px]',
              notice.tone === 'ok' ? 'border-ok/25 bg-ok/10 text-ok' : 'border-bad/25 bg-bad/10 text-bad',
            )}
          >
            <span>{notice.text}</span>
            <button type="button" aria-label="Dismiss notice" onClick={() => setNotice(null)}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {error && !formOpen && (
          <p role="alert" className="border-b border-bad/30 bg-bad/[0.08] px-4 py-2 text-[12px] text-bad">
            {error}
          </p>
        )}

        <div className="grid gap-0 lg:grid-cols-[280px_minmax(0,1fr)]">
          {/* Profile list */}
          <aside className="border-b border-line lg:border-b-0 lg:border-r">
            {loading && profiles.length === 0 ? (
              <p className="flex items-center gap-2 px-4 py-6 text-[12px] text-fg-subtle">
                <Spinner /> Loading profiles…
              </p>
            ) : profiles.length === 0 ? (
              <div className="px-4 py-8 text-center text-[12px] text-fg-subtle">
                <p className="font-medium text-fg">No SSH workspaces configured</p>
                <p className="mt-1">Add an authenticated profile with strict host-key pinning to work against a remote repository.</p>
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {profiles.map((p) => {
                  const meta = stateBadgeMeta(p.connectionState);
                  const active = selected?.id === p.id;
                  return (
                    <li key={p.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(p.id)}
                        className={cx(
                          'w-full px-3.5 py-2.5 text-left transition-colors',
                          active ? 'bg-raised' : 'hover:bg-hover/60',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[12.5px] font-medium text-fg">{p.name}</span>
                          <Badge tone={meta.tone} className="h-[18px] text-[10px]">
                            <Dot tone={meta.tone} live={meta.live} />
                            {meta.label}
                          </Badge>
                        </div>
                        <p className="mt-0.5 truncate mono text-[11px] text-fg-subtle">
                          {p.username}@{p.host}:{p.port}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-faint">
                          <span>{p.hostKeyPolicy === 'strict-pin' ? (p.hostKeyFingerprint ? 'Pinned key' : 'Pin missing') : 'known_hosts'}</span>
                          <span>·</span>
                          <span>{p.authMode}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>

          {/* Selected profile detail */}
          <div className="min-w-0 space-y-3 p-4">
            {!selected ? (
              <div className="py-10 text-center text-[12.5px] text-fg-subtle">
                Select or add an SSH workspace profile to manage host-key pinning, permissions, and remote execution.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[14px] font-semibold text-fg">{selected.name}</h3>
                      {(() => {
                        const meta = stateBadgeMeta(selected.connectionState);
                        return (
                          <Badge tone={meta.tone}>
                            <Dot tone={meta.tone} live={meta.live} />
                            {meta.label}
                          </Badge>
                        );
                      })()}
                      <Badge tone={selected.hostKeyPolicy === 'strict-pin' && selected.hostKeyFingerprint ? 'ok' : 'warn'}>
                        {selected.hostKeyFingerprint ? <ShieldCheck className="h-3 w-3" /> : <ShieldAlert className="h-3 w-3" />}
                        {selected.hostKeyPolicy}
                      </Badge>
                    </div>
                    <p className="mt-1 mono text-[11.5px] text-fg-subtle">
                      {selected.username}@{selected.host}:{selected.port} · {selected.remoteRepoPath}
                    </p>
                    {selected.keyEnvOrPathRef && (
                      <p className="mt-0.5 mono text-[11px] text-fg-faint">
                        key ref: {selected.keyEnvOrPathRef} (reference only — raw key never stored)
                      </p>
                    )}
                  </div>

                  {!isViewer && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button size="sm" variant="primary" busy={connectBusy} onClick={() => void handleConnection(selected.connectionState === 'degraded' ? 'reconnect' : 'connect')}>
                        {selected.connectionState === 'degraded' ? 'Reconnect' : 'Connect'}
                      </Button>
                      <Button size="sm" variant="secondary" icon={<Unplug className="h-3 w-3" />} onClick={() => void handleConnection('disconnect')}>
                        Disconnect
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => openEditModal(selected)}>
                        Edit
                      </Button>
                      <Button size="sm" variant="danger" icon={<Trash2 className="h-3 w-3" />} onClick={() => void handleDeleteProfile(selected)}>
                        Remove
                      </Button>
                    </div>
                  )}
                </div>

                {selected.lastError && (
                  <div role="alert" className="rounded-md border border-bad/30 bg-bad/[0.08] px-3 py-2 text-[12px] text-bad">
                    <strong>{selected.lastErrorCode ?? 'error'}:</strong> {selected.lastError}
                    {selected.backoffMs > 0 && (
                      <span className="ml-2 text-fg-subtle">
                        (attempt {selected.reconnectAttempts}, next backoff {Math.round(selected.backoffMs / 1000)}s)
                      </span>
                    )}
                  </div>
                )}

                {/* Permissions overview */}
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-canvas/50 px-3 py-2 text-[11.5px]">
                  <Lock className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
                  <span className="text-fg-subtle">Scopes:</span>
                  <Badge tone={selected.permissions.allowRead ? 'ok' : 'faint'}>read {selected.permissions.allowRead ? 'on' : 'off'}</Badge>
                  <Badge tone={selected.permissions.allowWrite ? 'warn' : 'faint'}>write {selected.permissions.allowWrite ? 'on' : 'off'}</Badge>
                  <Badge tone={selected.permissions.allowExec ? 'needs' : 'faint'}>exec {selected.permissions.allowExec ? 'on' : 'off'}</Badge>
                  <span className="mono text-[11px] text-fg-faint">
                    paths: {selected.permissions.allowedRemotePaths.join(', ')}
                  </span>
                </div>

                {/* Host key fingerprint pin */}
                <form onSubmit={handlePinHostKey} className="space-y-2 rounded-md border border-line bg-canvas/40 p-3">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-fg">
                    <KeyRound className="h-3.5 w-3.5 text-brand-light" aria-hidden="true" />
                    Host-key SHA-256 fingerprint pin
                    <span className="ml-auto text-[11px] font-normal text-fg-faint">StrictHostKeyChecking=yes enforced</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <input
                      type="text"
                      value={pinInput}
                      onChange={(e) => setPinInput(e.target.value)}
                      placeholder="SHA256:43-char-base64-fingerprint"
                      className="field h-8 min-w-[240px] flex-1 mono text-[12px]"
                      disabled={isViewer}
                    />
                    {!isViewer && (
                      <Button type="submit" size="sm" variant="secondary" busy={pinBusy} disabled={!pinInput.trim()}>
                        Pin fingerprint
                      </Button>
                    )}
                  </div>
                </form>

                {/* Guarded remote command runner */}
                {!isViewer && (
                  <form onSubmit={handleExec} className="space-y-2.5 rounded-md border border-line bg-canvas/40 p-3">
                    <div className="flex items-center gap-2 text-[12px] font-medium text-fg">
                      <Terminal className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
                      Remote command runner
                      {!selected.permissions.allowExec && (
                        <Badge tone="faint" className="ml-auto text-[10px]">allowExec disabled</Badge>
                      )}
                    </div>
                    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_200px]">
                      <input
                        type="text"
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                        placeholder="git status --short"
                        className="field h-8 mono text-[12px]"
                        disabled={!selected.permissions.allowExec}
                      />
                      <input
                        type="text"
                        value={cwd}
                        onChange={(e) => setCwd(e.target.value)}
                        placeholder={selected.remoteRepoPath}
                        className="field h-8 mono text-[12px]"
                        disabled={!selected.permissions.allowExec}
                      />
                    </div>
                    <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-fg-muted">
                      <input
                        type="checkbox"
                        checked={confirmed}
                        onChange={(e) => setConfirmed(e.target.checked)}
                        className="accent-[#eb8544]"
                        disabled={!selected.permissions.allowExec}
                      />
                      <span>I confirm running this command on <code className="mono text-fg">{selected.host}</code> inside the permitted path scope.</span>
                    </label>
                    <div className="flex items-center gap-2">
                      <Button
                        type="submit"
                        size="sm"
                        variant="needs"
                        icon={<Play className="h-3 w-3" />}
                        busy={execBusy}
                        disabled={!selected.permissions.allowExec || !command.trim() || !confirmed}
                      >
                        Run remote command
                      </Button>
                      {activeExecId && (
                        <Button size="sm" variant="danger" icon={<Square className="h-3 w-3" />} onClick={() => void handleCancelExec()}>
                          Cancel
                        </Button>
                      )}
                    </div>
                  </form>
                )}

                {/* Bounded redacted execution log */}
                <div className="space-y-1.5">
                  <h4 className="text-[12px] font-semibold text-fg">Recent output log ({history.length})</h4>
                  {history.length === 0 ? (
                    <p className="rounded border border-line bg-canvas/30 px-3 py-3 text-[11.5px] text-fg-faint">
                      No remote command executions recorded yet.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {history.slice(0, 6).map((item) => (
                        <div key={item.id} className="overflow-hidden rounded-md border border-line bg-canvas">
                          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface/60 px-3 py-1.5 text-[11px]">
                            <Badge tone={item.status === 'completed' ? 'ok' : item.status === 'running' ? 'run' : 'bad'} className="h-[16px] text-[9.5px]">
                              {item.status}
                            </Badge>
                            <code className="mono text-fg">{item.command}</code>
                            <span className="mono text-fg-faint">{item.cwd}</span>
                            {item.redacted && <Badge tone="warn" className="h-[16px] text-[9.5px]">redacted</Badge>}
                            {item.truncated && <Badge tone="faint" className="h-[16px] text-[9.5px]">truncated</Badge>}
                            <span className="ml-auto mono text-fg-faint">
                              exit {item.exitCode ?? '—'}{item.durationMs !== null ? ` · ${item.durationMs}ms` : ''}
                            </span>
                          </div>
                          {(item.stdout || item.stderr || item.error) && (
                            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words px-3 py-2 mono text-[11px] leading-relaxed text-fg-muted">
                              {item.stdout}
                              {item.stderr ? `\n[stderr]\n${item.stderr}` : ''}
                              {item.error && !item.stderr ? `\n[error] ${item.error}` : ''}
                            </pre>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Audit log toggle */}
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setAuditOpen((v) => !v)}
                    className="text-[11.5px] font-medium text-brand-light hover:underline"
                  >
                    {auditOpen ? 'Hide' : 'Show'} audit trail ({audit.length})
                  </button>
                  {auditOpen && (
                    <ul className="mt-2 max-h-44 divide-y divide-line overflow-y-auto rounded-md border border-line bg-canvas/50 text-[11px]">
                      {audit.map((entry) => (
                        <li key={entry.id} className="flex flex-wrap items-center gap-2 px-3 py-1.5">
                          <span className="mono text-fg-subtle">{entry.action}</span>
                          <span className="text-fg-muted">{entry.detail}</span>
                          <span className="ml-auto text-fg-faint">{entry.actor}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </section>

      {/* Add / Edit profile modal */}
      {formOpen && !isViewer && (
        <div role="dialog" aria-modal="true" aria-label={form.id ? 'Edit SSH profile' : 'Add SSH workspace'} className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form onSubmit={handleSaveProfile} className="max-h-[90vh] w-full max-w-lg space-y-3 overflow-y-auto rounded-lg border border-line-strong bg-surface p-4 shadow-xl">
            <div className="flex items-center justify-between border-b border-line pb-2">
              <h3 className="text-[14px] font-semibold text-fg">{form.id ? 'Edit SSH workspace' : 'Add SSH workspace'}</h3>
              <button type="button" aria-label="Close modal" onClick={() => setFormOpen(false)}>
                <X className="h-4 w-4 text-fg-subtle" />
              </button>
            </div>

            {error && <p role="alert" className="text-[12px] text-bad">{error}</p>}

            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="block text-[11.5px] text-fg-muted sm:col-span-2">
                Profile name *
                <input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Staging GPU box" className="field mt-1 h-8 text-[12px]" />
              </label>
              <label className="block text-[11.5px] text-fg-muted">
                Host *
                <input required value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder="dev.internal.example" className="field mt-1 h-8 mono text-[12px]" />
              </label>
              <label className="block text-[11.5px] text-fg-muted">
                Port
                <input type="number" min={1} max={65535} value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} className="field mt-1 h-8 mono text-[12px]" />
              </label>
              <label className="block text-[11.5px] text-fg-muted">
                Username *
                <input required value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} placeholder="ubuntu" className="field mt-1 h-8 mono text-[12px]" />
              </label>
              <label className="block text-[11.5px] text-fg-muted">
                Remote repo path *
                <input required value={form.remoteRepoPath} onChange={(e) => setForm({ ...form, remoteRepoPath: e.target.value })} placeholder="/workspace/repo" className="field mt-1 h-8 mono text-[12px]" />
              </label>
              <label className="block text-[11.5px] text-fg-muted">
                Auth mode
                <select value={form.authMode} onChange={(e) => setForm({ ...form, authMode: e.target.value as SshAuthMode })} className="field mt-1 h-8 text-[12px]">
                  <option value="ssh-agent">ssh-agent</option>
                  <option value="key-ref">key-ref (reference only)</option>
                </select>
              </label>
              <label className="block text-[11.5px] text-fg-muted">
                Host-key policy
                <select value={form.hostKeyPolicy} onChange={(e) => setForm({ ...form, hostKeyPolicy: e.target.value as SshHostKeyPolicy })} className="field mt-1 h-8 text-[12px]">
                  <option value="strict-pin">strict-pin (default)</option>
                  <option value="known-hosts">known-hosts</option>
                </select>
              </label>
            </div>

            {form.authMode === 'key-ref' && (
              <label className="block text-[11.5px] text-fg-muted">
                Key reference (env:VAR or path — NEVER raw private keys)
                <input required value={form.keyEnvOrPathRef} onChange={(e) => setForm({ ...form, keyEnvOrPathRef: e.target.value })} placeholder="env:MY_SSH_KEY_PATH" className="field mt-1 h-8 mono text-[12px]" />
              </label>
            )}

            <label className="block text-[11.5px] text-fg-muted">
              Expected SHA-256 host key fingerprint
              <input value={form.hostKeyFingerprint} onChange={(e) => setForm({ ...form, hostKeyFingerprint: e.target.value })} placeholder="SHA256:..." className="field mt-1 h-8 mono text-[12px]" />
            </label>

            <div className="space-y-2 rounded-md border border-line bg-canvas/50 p-2.5 text-[12px]">
              <span className="font-medium text-fg">Scoped permissions</span>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-1.5 text-fg-muted">
                  <input type="checkbox" checked={form.allowRead} onChange={(e) => setForm({ ...form, allowRead: e.target.checked })} /> Read
                </label>
                <label className="flex items-center gap-1.5 text-fg-muted">
                  <input type="checkbox" checked={form.allowWrite} onChange={(e) => setForm({ ...form, allowWrite: e.target.checked })} /> Write
                </label>
                <label className="flex items-center gap-1.5 text-fg-muted">
                  <input type="checkbox" checked={form.allowExec} onChange={(e) => setForm({ ...form, allowExec: e.target.checked })} /> Execute commands
                </label>
              </div>
              <label className="block text-[11px] text-fg-subtle">
                Allowed remote paths (one per line)
                <textarea rows={2} value={form.allowedRemotePathsText} onChange={(e) => setForm({ ...form, allowedRemotePathsText: e.target.value })} className="field mt-1 mono text-[11.5px]" />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button size="sm" variant="ghost" onClick={() => setFormOpen(false)}>Cancel</Button>
              <Button type="submit" size="sm" variant="primary" busy={saving}>
                {form.id ? 'Save changes' : 'Create profile'}
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
