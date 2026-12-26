import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  History,
  Play,
  Plus,
  Power,
  Puzzle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  ALL_PLUGIN_CAPABILITIES,
  PLUGIN_API_VERSION,
  type InvokePluginResponse,
  type PluginAuditEntry,
  type PluginCapability,
  type PluginRecord,
  type PluginRole,
} from '../../../../packages/protocol/src/plugins.ts';
import {
  Badge,
  Button,
  Dot,
  EmptyState,
  IconButton,
  Modal,
  Panel,
  RoleBadge,
  Spinner,
  cx,
  onRovingKeyDown,
} from './ui.tsx';

export interface PluginsPanelProps {
  projectId?: string | null;
  apiFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  role?: PluginRole;
}

type TabKey = 'installed' | 'audit';

const DEFAULT_ENTRYPOINT = `module.exports = {
  run: async (input, forge) => {
    return { echo: input, apiVersion: forge.apiVersion };
  },
};`;

function defaultApiFetch(input: string, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

function statusTone(status: PluginRecord['status']): 'ok' | 'run' | 'warn' | 'needs' | 'bad' | 'neutral' {
  switch (status) {
    case 'enabled':
      return 'ok';
    case 'approved':
      return 'run';
    case 'pending-approval':
      return 'needs';
    case 'denied':
    case 'error':
      return 'bad';
    default:
      return 'neutral';
  }
}

function healthTone(health: PluginRecord['health']): 'ok' | 'warn' | 'bad' | 'faint' {
  switch (health) {
    case 'healthy':
      return 'ok';
    case 'degraded':
      return 'warn';
    case 'error':
      return 'bad';
    default:
      return 'faint';
  }
}

function fmtRelative(ts: number | null): string {
  if (!ts) return 'never';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 10) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  return `${Math.floor(sec / 3600)}h ago`;
}

export const PluginsPanel: React.FC<PluginsPanelProps> = ({
  projectId = null,
  apiFetch = defaultApiFetch,
  role = 'host',
}) => {
  const isHost = role === 'host';
  const [tab, setTab] = useState<TabKey>('installed');
  const [plugins, setPlugins] = useState<PluginRecord[]>([]);
  const [audit, setAudit] = useState<PluginAuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Install modal state
  const [showInstall, setShowInstall] = useState(false);
  const [installId, setInstallId] = useState('');
  const [installName, setInstallName] = useState('');
  const [installVersion, setInstallVersion] = useState('1.0.0');
  const [installApiVersion, setInstallApiVersion] = useState(`^${PLUGIN_API_VERSION}`);
  const [installDescription, setInstallDescription] = useState('');
  const [installCaps, setInstallCaps] = useState<PluginCapability[]>([]);
  const [installPaths, setInstallPaths] = useState('');
  const [installHosts, setInstallHosts] = useState('');
  const [installCommands, setInstallCommands] = useState('');
  const [installCode, setInstallCode] = useState(DEFAULT_ENTRYPOINT);

  // Approval modal state
  const [approvalTarget, setApprovalTarget] = useState<PluginRecord | null>(null);
  const [approvedSubset, setApprovedSubset] = useState<PluginCapability[]>([]);
  const [approvalNote, setApprovalNote] = useState('');

  // Invoke modal state
  const [invokeTarget, setInvokeTarget] = useState<PluginRecord | null>(null);
  const [invokeHandler, setInvokeHandler] = useState('run');
  const [invokeInput, setInvokeInput] = useState('{}');
  const [invokeOutput, setInvokeOutput] = useState<InvokePluginResponse | null>(null);

  const notify = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((cur) => (cur === msg ? null : cur)), 3200);
  }, []);

  const fetchJson = useCallback(
    async <T,>(url: string, init?: RequestInit): Promise<T> => {
      const headers = new Headers(init?.headers);
      if (init?.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      const res = await apiFetch(url, { ...init, headers });
      const text = await res.text();
      let payload: unknown = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = { error: text };
      }
      if (!res.ok) {
        const msg = (payload as { error?: string } | null)?.error ?? `Request failed (${res.status})`;
        throw new Error(msg);
      }
      return payload as T;
    },
    [apiFetch],
  );

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
        const [pluginList, auditList] = await Promise.all([
          fetchJson<PluginRecord[]>(`/api/plugins${query}`),
          fetchJson<PluginAuditEntry[]>('/api/plugins/audit?limit=100'),
        ]);
        setPlugins(pluginList);
        setAudit(auditList);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load plugins');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [fetchJson, projectId],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const handleInstall = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const splitList = (raw: string) =>
        raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      await fetchJson('/api/plugins/install', {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          manifest: {
            id: installId.trim(),
            name: installName.trim(),
            version: installVersion.trim(),
            apiVersion: installApiVersion.trim(),
            description: installDescription.trim(),
            capabilities: installCaps,
            scope: {
              allowedPaths: splitList(installPaths),
              allowedHosts: splitList(installHosts),
              allowedCommands: splitList(installCommands),
            },
            handlers: ['run'],
          },
          entrypointCode: installCode,
        }),
      });
      setShowInstall(false);
      setInstallId('');
      setInstallName('');
      setInstallDescription('');
      setInstallCaps([]);
      setInstallPaths('');
      setInstallHosts('');
      setInstallCommands('');
      setInstallCode(DEFAULT_ENTRYPOINT);
      await loadData(true);
      notify('Plugin installed in pending-approval state');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Install failed');
    } finally {
      setBusy(false);
    }
  };

  const openApproval = (plugin: PluginRecord) => {
    setApprovalTarget(plugin);
    setApprovedSubset([...plugin.requestedCapabilities]);
    setApprovalNote('');
  };

  const handleApproveDecision = async (decision: 'approve' | 'deny') => {
    if (!approvalTarget) return;
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/plugins/${encodeURIComponent(approvalTarget.id)}/approve`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          capabilities: decision === 'approve' ? approvedSubset : [],
          note: approvalNote.trim() || null,
        }),
      });
      const id = approvalTarget.id;
      setApprovalTarget(null);
      await loadData(true);
      notify(decision === 'approve' ? `Approved permissions for ${id}` : `Denied ${id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update approval');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async (plugin: PluginRecord) => {
    setBusy(true);
    setError(null);
    try {
      const action = plugin.enabled ? 'disable' : 'enable';
      await fetchJson(`/api/plugins/${encodeURIComponent(plugin.id)}/${action}`, { method: 'POST' });
      await loadData(true);
      notify(`${action === 'enable' ? 'Enabled' : 'Disabled'} ${plugin.manifest.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to change plugin state');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAll = async (plugin: PluginRecord) => {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/plugins/${encodeURIComponent(plugin.id)}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Revoked by host from Plugins panel' }),
      });
      await loadData(true);
      notify(`Revoked permissions for ${plugin.manifest.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke permissions');
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (plugin: PluginRecord) => {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/plugins/${encodeURIComponent(plugin.id)}`, { method: 'DELETE' });
      await loadData(true);
      notify(`Removed ${plugin.manifest.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove plugin');
    } finally {
      setBusy(false);
    }
  };

  const handleInvoke = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!invokeTarget) return;
    setBusy(true);
    setError(null);
    setInvokeOutput(null);
    try {
      let parsedInput: unknown = {};
      if (invokeInput.trim()) {
        parsedInput = JSON.parse(invokeInput);
      }
      const res = await apiFetch(`/api/plugins/${encodeURIComponent(invokeTarget.id)}/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handler: invokeHandler.trim(), input: parsedInput }),
      });
      const data = (await res.json()) as InvokePluginResponse;
      setInvokeOutput(data);
      await loadData(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invocation failed');
    } finally {
      setBusy(false);
    }
  };

  const toggleCap = (list: PluginCapability[], cap: PluginCapability, setter: (next: PluginCapability[]) => void) => {
    setter(list.includes(cap) ? list.filter((c) => c !== cap) : [...list, cap]);
  };

  const pendingCount = plugins.filter((p) => p.status === 'pending-approval').length;

  if (loading) {
    return (
      <Panel title="Plugins & Sandboxed Extensions">
        <div className="flex h-48 items-center justify-center gap-2 text-fg-subtle">
          <Spinner />
          <span>Loading installed extensions…</span>
        </div>
      </Panel>
    );
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Puzzle className="h-4 w-4 text-run" />
          <span className="text-[13px] font-semibold text-fg">Plugins</span>
          <Badge tone="neutral" className="mono">
            API v{PLUGIN_API_VERSION}
          </Badge>
          <Badge tone="ok">worker_threads + VM sandbox</Badge>
          <RoleBadge role={role} />
          {pendingCount > 0 && <Badge tone="needs">{pendingCount} pending approval</Badge>}
        </div>
        <div className="flex items-center gap-2">
          {notice && <span className="rounded border border-ok/30 bg-ok/10 px-2 py-0.5 text-[11.5px] text-ok">{notice}</span>}
          <IconButton label="Refresh plugins" onClick={() => void loadData(true)}>
            <RefreshCw className="h-3.5 w-3.5" />
          </IconButton>
          {isHost && (
            <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setShowInstall(true)}>
              Install manifest
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-bad/35 bg-bad/10 px-3 py-2 text-[12px] text-bad">
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            {error}
          </span>
          <button type="button" className="text-[11px] underline" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Tabs */}
      <div
        role="tablist"
        aria-label="Plugins sections"
        onKeyDown={onRovingKeyDown}
        className="flex items-center gap-1 rounded-lg border border-line bg-canvas p-1"
      >
        {(
          [
            { key: 'installed', label: 'Installed', icon: Puzzle, count: plugins.length },
            { key: 'audit', label: 'Audit History', icon: History, count: audit.length },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => setTab(item.key)}
              className={cx(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium transition-colors',
                active ? 'border border-line-strong bg-raised text-fg' : 'border border-transparent text-fg-subtle hover:bg-hover hover:text-fg-muted',
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
              <span className="mono text-[10px] text-fg-faint">{item.count}</span>
            </button>
          );
        })}
      </div>

      {tab === 'installed' && (
        <Panel title={`Installed Extensions (${plugins.length})`}>
          {plugins.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Puzzle className="h-7 w-7" />}
                title="No plugins installed"
                body="Extensions run in isolated worker_threads VM sandboxes with explicit least-privilege capabilities. Install a validated local manifest to get started."
                action={
                  isHost ? (
                    <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setShowInstall(true)}>
                      Install manifest
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <ul className="divide-y divide-line">
              {plugins.map((p) => (
                <li key={p.id} className="space-y-2.5 px-4 py-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-semibold text-fg">{p.manifest.name}</span>
                        <span className="mono text-[11px] text-fg-faint">
                          {p.id}@{p.manifest.version}
                        </span>
                        <Badge tone={statusTone(p.status)}>{p.status}</Badge>
                        <Badge tone={healthTone(p.health)}>
                          <Dot tone={healthTone(p.health)} />
                          {p.health}
                        </Badge>
                        <Badge tone="neutral" className="mono">
                          api {p.manifest.apiVersion}
                        </Badge>
                      </div>
                      {p.manifest.description && <p className="text-[12px] text-fg-subtle">{p.manifest.description}</p>}
                    </div>

                    {isHost && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {p.status === 'pending-approval' && (
                          <Button size="sm" variant="needs" icon={<ShieldAlert className="h-3.5 w-3.5" />} onClick={() => openApproval(p)}>
                            Review permissions
                          </Button>
                        )}
                        {p.status !== 'pending-approval' && p.status !== 'denied' && (
                          <Button
                            size="sm"
                            variant={p.enabled ? 'secondary' : 'success'}
                            icon={<Power className="h-3.5 w-3.5" />}
                            busy={busy}
                            onClick={() => void handleToggleEnabled(p)}
                          >
                            {p.enabled ? 'Disable' : 'Enable'}
                          </Button>
                        )}
                        {p.enabled && (
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={<Play className="h-3.5 w-3.5" />}
                            onClick={() => {
                              setInvokeTarget(p);
                              setInvokeHandler(p.manifest.handlers?.[0] ?? 'run');
                              setInvokeOutput(null);
                            }}
                          >
                            Invoke
                          </Button>
                        )}
                        {p.approvedCapabilities.length > 0 && (
                          <Button size="sm" variant="ghost" onClick={() => void handleRevokeAll(p)}>
                            Revoke perms
                          </Button>
                        )}
                        <IconButton label="Remove plugin" className="hover:text-bad" onClick={() => void handleRemove(p)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </IconButton>
                      </div>
                    )}
                  </div>

                  {/* Capabilities */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="text-fg-faint">Capabilities:</span>
                    {p.requestedCapabilities.length === 0 ? (
                      <span className="text-fg-faint">none (pure compute)</span>
                    ) : (
                      p.requestedCapabilities.map((cap) => {
                        const granted = p.approvedCapabilities.includes(cap);
                        return (
                          <Badge key={cap} tone={granted ? 'ok' : 'warn'}>
                            {granted ? <ShieldCheck className="h-3 w-3" /> : <ShieldAlert className="h-3 w-3" />}
                            {cap}
                          </Badge>
                        );
                      })
                    )}
                    <span className="pl-2 mono text-[10.5px] text-fg-faint">
                      runs: {p.invocationCount} · errors: {p.errorCount} · timeouts: {p.timeoutCount} · last: {fmtRelative(p.lastInvokedAt)}
                    </span>
                  </div>

                  {p.lastError && (
                    <div className="rounded border border-bad/30 bg-bad/10 px-2.5 py-1.5 mono text-[11px] text-bad">
                      Last error: {p.lastError}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}

      {tab === 'audit' && (
        <Panel title={`Plugin Audit History (${audit.length})`}>
          {audit.length === 0 ? (
            <p className="py-10 text-center text-[12px] text-fg-faint">No plugin lifecycle or invocation events recorded yet.</p>
          ) : (
            <ul className="divide-y divide-line">
              {audit.map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-start justify-between gap-2 px-3.5 py-2.5 text-[12px]">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={entry.status === 'ok' ? 'ok' : entry.status === 'timeout' ? 'warn' : 'bad'}>{entry.status}</Badge>
                      <span className="mono font-medium text-fg">{entry.action}</span>
                      <span className="mono text-[11px] text-fg-faint">{entry.pluginId}</span>
                      {entry.capability && <Badge tone="neutral">{entry.capability}</Badge>}
                    </div>
                    <p className="text-fg-muted">{entry.detail}</p>
                  </div>
                  <div className="shrink-0 text-right mono text-[10.5px] text-fg-faint">
                    <div>{entry.actor}</div>
                    <div>
                      {entry.durationMs !== null ? `${entry.durationMs}ms · ` : ''}
                      {fmtRelative(entry.createdAt)}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}

      {/* Install Manifest Modal */}
      {showInstall && (
        <Modal
          title="Install Plugin Manifest"
          description={`Compatible with host PLUGIN_API_VERSION ${PLUGIN_API_VERSION}. Plugins install in pending-approval state until permissions are reviewed.`}
          width="lg"
          onClose={() => setShowInstall(false)}
          onSubmit={handleInstall}
          footer={
            <>
              <Button variant="ghost" onClick={() => setShowInstall(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" busy={busy} disabled={!installId.trim() || !installName.trim()}>
                Install (pending approval)
              </Button>
            </>
          }
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11.5px] text-fg-muted">Plugin ID</label>
              <input
                className="field mono"
                placeholder="docs-summarizer"
                value={installId}
                onChange={(e) => setInstallId(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-fg-muted">Display Name</label>
              <input
                className="field"
                placeholder="Docs Summarizer"
                value={installName}
                onChange={(e) => setInstallName(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-fg-muted">Version (semver)</label>
              <input className="field mono" value={installVersion} onChange={(e) => setInstallVersion(e.target.value)} required />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-fg-muted">Required API Version</label>
              <input className="field mono" value={installApiVersion} onChange={(e) => setInstallApiVersion(e.target.value)} required />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[11.5px] text-fg-muted">Description</label>
            <input
              className="field"
              placeholder="What this extension does"
              value={installDescription}
              onChange={(e) => setInstallDescription(e.target.value)}
            />
          </div>

          <div>
            <span className="mb-1.5 block text-[11.5px] text-fg-muted">Requested Capabilities</span>
            <div className="flex flex-wrap gap-1.5">
              {ALL_PLUGIN_CAPABILITIES.map((cap) => {
                const selected = installCaps.includes(cap);
                return (
                  <button
                    key={cap}
                    type="button"
                    onClick={() => toggleCap(installCaps, cap, setInstallCaps)}
                    className={cx(
                      'rounded border px-2 py-1 mono text-[11px] transition-colors',
                      selected
                        ? 'border-brand/60 bg-brand/20 text-fg'
                        : 'border-line-strong bg-canvas text-fg-subtle hover:text-fg',
                    )}
                  >
                    {cap}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] text-fg-faint">Allowed paths (comma-sep)</label>
              <input className="field mono text-[11.5px]" placeholder="docs,src" value={installPaths} onChange={(e) => setInstallPaths(e.target.value)} />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-fg-faint">Allowed hosts (comma-sep)</label>
              <input className="field mono text-[11.5px]" placeholder="api.example.com" value={installHosts} onChange={(e) => setInstallHosts(e.target.value)} />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-fg-faint">Allowed commands (comma-sep)</label>
              <input className="field mono text-[11.5px]" placeholder="git" value={installCommands} onChange={(e) => setInstallCommands(e.target.value)} />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[11.5px] text-fg-muted">Entrypoint Code (CommonJS module.exports)</label>
            <textarea
              rows={6}
              className="field mono text-[11.5px]"
              value={installCode}
              onChange={(e) => setInstallCode(e.target.value)}
              spellCheck={false}
            />
          </div>
        </Modal>
      )}

      {/* Pending Permission Approval Modal */}
      {approvalTarget && (
        <Modal
          title={`Review Permissions · ${approvalTarget.manifest.name}`}
          description="Grant least-privilege access by checking only the capabilities you trust. Unchecked capabilities will be denied by the host bridge."
          onClose={() => setApprovalTarget(null)}
          footer={
            <>
              <Button variant="danger" icon={<XCircle className="h-3.5 w-3.5" />} busy={busy} onClick={() => void handleApproveDecision('deny')}>
                Deny plugin
              </Button>
              <Button
                variant="success"
                icon={<CheckCircle2 className="h-3.5 w-3.5" />}
                busy={busy}
                onClick={() => void handleApproveDecision('approve')}
              >
                Approve selected ({approvedSubset.length})
              </Button>
            </>
          }
        >
          <div className="space-y-2">
            {approvalTarget.requestedCapabilities.length === 0 ? (
              <p className="text-[12px] text-fg-subtle">This plugin requests zero external capabilities (pure isolated compute).</p>
            ) : (
              approvalTarget.requestedCapabilities.map((cap) => {
                const checked = approvedSubset.includes(cap);
                return (
                  <label
                    key={cap}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-line-strong bg-canvas px-3 py-2 text-[12px]"
                  >
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCap(approvedSubset, cap, setApprovedSubset)}
                      />
                      <span className="mono text-fg">{cap}</span>
                    </span>
                    <Badge tone={checked ? 'ok' : 'neutral'}>{checked ? 'Grant' : 'Withhold'}</Badge>
                  </label>
                );
              })
            )}
          </div>
          <div>
            <label className="mb-1 block text-[11.5px] text-fg-muted">Decision note (recorded in audit log)</label>
            <input
              className="field"
              placeholder="Optional rationale…"
              value={approvalNote}
              onChange={(e) => setApprovalNote(e.target.value)}
            />
          </div>
        </Modal>
      )}

      {/* Invoke Modal */}
      {invokeTarget && (
        <Modal
          title={`Invoke · ${invokeTarget.manifest.name}`}
          description="Runs inside an isolated worker_threads VM with no access to host environment secrets."
          width="lg"
          onClose={() => setInvokeTarget(null)}
          onSubmit={handleInvoke}
          footer={
            <>
              <Button variant="ghost" onClick={() => setInvokeTarget(null)}>
                Close
              </Button>
              <Button type="submit" variant="primary" busy={busy} icon={<Play className="h-3.5 w-3.5" />}>
                Run handler
              </Button>
            </>
          }
        >
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-[11.5px] text-fg-muted">Handler name</label>
              <input className="field mono" value={invokeHandler} onChange={(e) => setInvokeHandler(e.target.value)} required />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-fg-muted">JSON Input</label>
              <textarea rows={3} className="field mono text-[12px]" value={invokeInput} onChange={(e) => setInvokeInput(e.target.value)} />
            </div>
            {invokeOutput && (
              <div
                className={cx(
                  'rounded-md border p-3 mono text-[11.5px]',
                  invokeOutput.ok ? 'border-ok/35 bg-ok/10 text-ok' : 'border-bad/35 bg-bad/10 text-bad',
                )}
              >
                <div className="mb-1 flex items-center justify-between">
                  <span>{invokeOutput.ok ? 'OK' : invokeOutput.code ?? 'ERROR'}</span>
                  <span>{invokeOutput.durationMs}ms</span>
                </div>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap text-fg">
                  {JSON.stringify(invokeOutput.ok ? invokeOutput.result : invokeOutput.error, null, 2)}
                </pre>
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
};
