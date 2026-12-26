import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  PreviewCommandDiscovery,
  PreviewFeedbackResponse,
  PreviewSession,
  PreviewStatus,
  Task,
} from '@forge/protocol';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Globe,
  MessageSquarePlus,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Square,
  Terminal,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import { relativeTime, truncateHash } from '../lib/status.ts';
import { Badge, Button, Dot, EmptyState, Spinner, WorktreeNotice, cx } from './ui.tsx';

const LOOPBACK_URL_RE = /^http:\/\/(127\.0\.0\.1|localhost):\d+(\/|$)/;

function isSafeLoopbackUrl(url: string | null | undefined): url is string {
  return Boolean(url && LOOPBACK_URL_RE.test(url));
}

function previewStatusMeta(status: PreviewStatus): { label: string; tone: 'ok' | 'run' | 'bad' | 'faint'; live?: boolean } {
  switch (status) {
    case 'running':
      return { label: 'Running', tone: 'ok', live: true };
    case 'starting':
      return { label: 'Starting', tone: 'run', live: true };
    case 'failed':
      return { label: 'Failed', tone: 'bad' };
    default:
      return { label: 'Stopped', tone: 'faint' };
  }
}

interface PreviewPanelProps {
  task: Task;
  isViewer: boolean;
  onRefresh?: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

export const PreviewPanel: React.FC<PreviewPanelProps> = ({
  task,
  isViewer,
  onRefresh,
  notify,
}) => {
  const [discovery, setDiscovery] = useState<PreviewCommandDiscovery | null>(null);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewSession | null>(null);
  const [loading, setLoading] = useState(true);

  const [selectedCommandId, setSelectedCommandId] = useState<string>('__custom__');
  const [customCommand, setCustomCommand] = useState('');
  const [portInput, setPortInput] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  const [busy, setBusy] = useState<'start' | 'stop' | 'restart' | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);

  // Feedback form state
  const [note, setNote] = useState('');
  const [route, setRoute] = useState('');
  const [selector, setSelector] = useState('');
  const [triggerRepair, setTriggerRepair] = useState(false);
  const [sendingFeedback, setSendingFeedback] = useState(false);
  const [lastFeedback, setLastFeedback] = useState<PreviewFeedbackResponse | null>(null);

  const iframeRef = useRef<HTMLIFrameElement>(null);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setDiscoveryError(null);
    try {
      const [cmdRes, prevRes] = await Promise.all([
        api.previewCommands(task.id).catch((err: Error) => {
          setDiscoveryError(err.message || 'Could not inspect preview commands.');
          return null;
        }),
        api.getPreview(task.id).catch(() => null),
      ]);
      if (cmdRes) {
        setDiscovery(cmdRes);
        const firstWeb = cmdRes.candidates.find((c) => c.kind === 'web') ?? cmdRes.candidates[0];
        if (firstWeb) setSelectedCommandId(firstWeb.id);
        else setSelectedCommandId('__custom__');
      }
      setPreview(prevRes);
    } finally {
      setLoading(false);
    }
  }, [task.id]);

  useEffect(() => {
    setConfirmed(false);
    setLastFeedback(null);
    void loadInitial();
  }, [loadInitial]);

  // Poll preview state while active so stale detection, logs, and startup readiness stay live.
  useEffect(() => {
    if (!preview || (preview.status !== 'starting' && preview.status !== 'running')) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      api
        .getPreview(task.id)
        .then((next) => {
          if (!cancelled && next) setPreview(next);
        })
        .catch(() => {});
    }, preview.status === 'starting' ? 500 : 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [task.id, preview?.id, preview?.status]);

  const selectedCandidate = useMemo(
    () => discovery?.candidates.find((c) => c.id === selectedCommandId) ?? null,
    [discovery, selectedCommandId],
  );

  const isCustom = selectedCommandId === '__custom__';
  const canStart =
    !isViewer &&
    confirmed &&
    busy === null &&
    (isCustom ? customCommand.trim().length > 0 : Boolean(selectedCandidate));

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canStart) return;
    setBusy('start');
    try {
      const parsedPort = portInput.trim() ? Number(portInput.trim()) : undefined;
      if (parsedPort !== undefined && (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535)) {
        throw new Error('Port must be an integer between 1024 and 65535.');
      }
      const next = await api.startPreview(task.id, {
        confirmed: true,
        ...(isCustom ? { customCommand: customCommand.trim() } : { commandId: selectedCandidate!.id }),
        ...(parsedPort !== undefined ? { port: parsedPort } : {}),
      });
      setPreview(next);
      if (next.status === 'failed') setLogsOpen(true);
      notify('ok', `Preview started for "${task.title}" on localhost.`);
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
      setLogsOpen(true);
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setBusy('stop');
    try {
      const next = await api.stopPreview(task.id);
      setPreview(next);
      notify('ok', 'Preview stopped.');
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const restart = async () => {
    setBusy('restart');
    try {
      const next = await api.restartPreview(task.id);
      setPreview(next);
      if (iframeRef.current && isSafeLoopbackUrl(next.url)) {
        iframeRef.current.src = next.url;
      }
      notify('ok', 'Preview restarted against latest worktree revision.');
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
      setLogsOpen(true);
    } finally {
      setBusy(null);
    }
  };

  const submitFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!note.trim()) return;
    setSendingFeedback(true);
    try {
      const res = await api.submitPreviewFeedback(task.id, {
        note: note.trim(),
        route: route.trim() || null,
        selector: selector.trim() || null,
        triggerRepair,
      });
      setLastFeedback(res);
      setNote('');
      setRoute('');
      setSelector('');
      setTriggerRepair(false);
      if (res.preview) setPreview(res.preview);
      notify(
        'ok',
        res.repairTriggered
          ? 'Feedback attached and repair triggered (prior verification invalidated).'
          : 'Preview feedback attached to task revision.',
      );
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setSendingFeedback(false);
    }
  };

  const safeUrl = isSafeLoopbackUrl(preview?.url) ? preview!.url : null;
  const statusMeta = preview ? previewStatusMeta(preview.status) : null;

  if (!task.worktreeName) {
    return (
      <EmptyState
        icon={<Globe className="h-6 w-6" />}
        title="No worktree for preview"
        body="Start the task first so FORGE can detect runnable preview commands inside its isolated worktree."
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
      {/* Launch / Configuration */}
      <section className="rounded-lg border border-line bg-surface">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-brand-light" aria-hidden="true" />
            <h3 className="text-[13px] font-semibold text-fg">Local app preview</h3>
            {discovery && (
              <Badge tone={discovery.projectKind === 'web' ? 'run' : 'neutral'} className="h-[18px] text-[10px]">
                {discovery.projectKind === 'web'
                  ? 'Web app detected'
                  : discovery.projectKind === 'non-web'
                    ? 'Non-web repo'
                    : 'Unknown type'}
              </Badge>
            )}
          </div>
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className={cx('h-3 w-3', loading && 'animate-spin')} />}
            onClick={() => void loadInitial()}
            disabled={loading}
          >
            Rescan
          </Button>
        </header>

        {loading && !discovery ? (
          <p className="flex items-center gap-2 px-4 py-5 text-[12.5px] text-fg-subtle">
            <Spinner /> Inspecting worktree for runnable preview commands…
          </p>
        ) : (
          <form onSubmit={start} className="space-y-3 px-4 py-3.5">
            {discoveryError && (
              <p role="alert" className="flex items-start gap-2 rounded-md border border-bad/30 bg-bad/[0.08] px-3 py-2 text-[12px] text-fg-muted">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" />
                <span>{discoveryError}</span>
              </p>
            )}

            {discovery?.projectKind === 'non-web' && (
              <div className="rounded-md border border-line-strong bg-canvas/50 px-3 py-2.5 text-[12px] text-fg-muted">
                <p className="font-medium text-fg">No web server detected in this worktree</p>
                <p className="mt-0.5 text-fg-subtle">
                  {discovery.fallbackMessage ?? 'This repository appears to be a library, CLI, or backend without a detected HTML/web entry point.'}
                </p>
              </div>
            )}

            {!isViewer && (
              <>
                <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_140px]">
                  <div>
                    <label htmlFor="preview-cmd-select" className="mb-1 block text-[12px] font-medium text-fg-muted">
                      Preview command
                    </label>
                    <select
                      id="preview-cmd-select"
                      className="field h-8 py-1 mono text-[12px]"
                      value={selectedCommandId}
                      onChange={(e) => setSelectedCommandId(e.target.value)}
                    >
                      {(discovery?.candidates ?? []).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label} — {c.command} {c.args.join(' ')} ({c.source})
                        </option>
                      ))}
                      <option value="__custom__">Custom loopback command…</option>
                    </select>
                    {selectedCandidate && (
                      <p className="mt-1 text-[11.5px] text-fg-subtle">{selectedCandidate.description}</p>
                    )}
                  </div>

                  <div>
                    <label htmlFor="preview-port" className="mb-1 block text-[12px] font-medium text-fg-muted">
                      Port (optional)
                    </label>
                    <input
                      id="preview-port"
                      type="text"
                      inputMode="numeric"
                      value={portInput}
                      onChange={(e) => setPortInput(e.target.value.replace(/[^\d]/g, ''))}
                      placeholder={selectedCandidate?.defaultPort ? String(selectedCandidate.defaultPort) : 'Auto'}
                      className="field h-8 mono text-[12px]"
                    />
                  </div>
                </div>

                {isCustom && (
                  <div>
                    <label htmlFor="preview-custom-cmd" className="mb-1 block text-[12px] font-medium text-fg-muted">
                      Custom command
                    </label>
                    <input
                      id="preview-custom-cmd"
                      type="text"
                      value={customCommand}
                      onChange={(e) => setCustomCommand(e.target.value)}
                      placeholder="e.g. node server.js --port 4173"
                      className="field mono text-[12px]"
                      spellCheck={false}
                    />
                    <p className="mt-1 text-[11.5px] text-fg-subtle">
                      Security rule: binds strictly to loopback (<span className="mono">127.0.0.1</span>). Shell chaining (<span className="mono">; &amp;&amp; || | ` $( )</span>) and public bindings (<span className="mono">0.0.0.0</span>, <span className="mono">::</span>) are rejected by the host.
                    </p>
                  </div>
                )}

                <label className="flex cursor-pointer items-start gap-2 rounded-md border border-line-strong bg-canvas/50 px-3 py-2 text-[12px] text-fg-muted">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                    className="mt-0.5 accent-[#3456d9]"
                  />
                  <span>
                    I approve running this command inside this task&apos;s worktree on localhost (<span className="mono text-fg">127.0.0.1</span>).
                  </span>
                </label>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    icon={<Play className="h-3.5 w-3.5" />}
                    busy={busy === 'start'}
                    disabled={!canStart}
                  >
                    {preview?.status === 'running' ? 'Start replacement preview' : 'Start preview'}
                  </Button>
                  {preview && (preview.status === 'running' || preview.status === 'starting') && (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<RotateCcw className="h-3.5 w-3.5" />}
                        busy={busy === 'restart'}
                        disabled={busy !== null}
                        onClick={restart}
                      >
                        Restart
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        icon={<Square className="h-3 w-3" />}
                        busy={busy === 'stop'}
                        disabled={busy !== null}
                        onClick={stop}
                      >
                        Stop
                      </Button>
                    </>
                  )}
                </div>
              </>
            )}

            {isViewer && (
              <p className="text-[12px] text-fg-subtle">
                Viewer mode — only Editors or Hosts can start, restart, stop, or submit feedback on local previews.
              </p>
            )}
          </form>
        )}
      </section>

      {/* Live Preview Status & Guarded Frame */}
      {preview && statusMeta && (
        <section className="overflow-hidden rounded-lg border border-line bg-surface">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={statusMeta.tone}>
                <Dot tone={statusMeta.tone} live={statusMeta.live} />
                {statusMeta.label}
              </Badge>
              {preview.stale && (
                <Badge tone="bad">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  STALE
                </Badge>
              )}
              {preview.branchName && (
                <span className="mono text-[11px] text-fg-muted">{preview.branchName}</span>
              )}
              <span className="mono text-[11px] text-fg-subtle" title={preview.contentDigest ?? undefined}>
                digest {truncateHash(preview.contentDigest, 10)}
              </span>
              {preview.port && (
                <span className="mono text-[11px] text-fg-subtle">127.0.0.1:{preview.port}</span>
              )}
              {preview.exitCode !== null && (
                <span className={cx('mono text-[11px]', preview.exitCode === 0 ? 'text-ok' : 'text-bad')}>
                  exit {preview.exitCode}
                </span>
              )}
              <span className="text-[11px] text-fg-faint">started {relativeTime(preview.startedAt)}</span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {safeUrl && (
                <a
                  href={safeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-raised px-2.5 text-[12px] text-fg hover:bg-hover"
                >
                  Open in browser <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              )}
              {!isViewer && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<RotateCcw className="h-3 w-3" />}
                    busy={busy === 'restart'}
                    disabled={busy !== null}
                    onClick={restart}
                  >
                    Restart
                  </Button>
                  {(preview.status === 'running' || preview.status === 'starting') && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Square className="h-3 w-3" />}
                      busy={busy === 'stop'}
                      disabled={busy !== null}
                      onClick={stop}
                    >
                      Stop
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>

          {preview.stale && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b border-bad/30 bg-bad/[0.08] px-4 py-2 text-[12px]">
              <p className="flex items-center gap-2 text-fg-muted">
                <ShieldAlert className="h-4 w-4 shrink-0 text-bad" aria-hidden="true" />
                <span>
                  <strong className="text-bad">Code changed since preview started</strong> —{' '}
                  {preview.staleReason ?? 'restart to inspect the latest revision.'}
                </span>
              </p>
              {!isViewer && (
                <Button size="sm" variant="secondary" icon={<RotateCcw className="h-3 w-3" />} onClick={restart} busy={busy === 'restart'}>
                  Restart to refresh
                </Button>
              )}
            </div>
          )}

          {preview.error && (
            <div role="alert" className="flex items-start gap-2 border-b border-bad/30 bg-bad/[0.08] px-4 py-2 text-[12px] text-fg-muted">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-bad" aria-hidden="true" />
              <span className="break-words">{preview.error}</span>
            </div>
          )}

          {/* Guarded localhost iframe */}
          {preview.status === 'running' && safeUrl ? (
            <div className="bg-canvas">
              <div className="flex items-center justify-between gap-2 border-b border-line bg-surface/60 px-3 py-1.5 text-[11px] text-fg-subtle">
                <span className="truncate mono">{safeUrl}</span>
                <span>Sandboxed loopback iframe</span>
              </div>
              <iframe
                ref={iframeRef}
                title={`Local preview for ${task.title}`}
                src={safeUrl}
                sandbox="allow-scripts allow-same-origin allow-forms"
                referrerPolicy="no-referrer"
                className="h-[420px] w-full border-0 bg-white"
              />
            </div>
          ) : preview.status === 'starting' ? (
            <div className="flex h-40 items-center justify-center gap-2 bg-canvas text-[12.5px] text-fg-subtle">
              <Spinner /> Waiting for loopback server to respond…
            </div>
          ) : (
            <div className="px-4 py-6 text-center text-[12.5px] text-fg-subtle">
              {preview.status === 'failed'
                ? 'Preview process exited with an error. Inspect the logs below.'
                : 'Preview is stopped. Start or restart to inspect the app.'}
            </div>
          )}

          {/* Bounded logs viewer */}
          <details
            className="group border-t border-line"
            open={logsOpen}
            onToggle={(e) => setLogsOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary className="flex items-center gap-2 px-4 py-2 text-[12px] text-fg-subtle hover:bg-raised/40 hover:text-fg">
              <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
              <Terminal className="h-3.5 w-3.5" />
              Process logs
              <span className="ml-auto mono text-[11px] text-fg-faint">
                {preview.command} {preview.args.join(' ')}
              </span>
            </summary>
            <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words border-t border-line bg-canvas px-4 py-3 mono text-[11.5px] leading-relaxed text-fg-muted">
              {preview.logs || 'No log output captured yet.'}
            </pre>
          </details>
        </section>
      )}

      {/* Feedback tied to revision */}
      {!isViewer && (
        <section className="rounded-lg border border-line bg-surface">
          <header className="flex items-center gap-2 border-b border-line px-4 py-2.5">
            <MessageSquarePlus className="h-4 w-4 text-fg-subtle" aria-hidden="true" />
            <h3 className="text-[12.5px] font-semibold text-fg">Preview feedback (tied to revision)</h3>
            {preview?.contentDigest && (
              <span className="ml-auto mono text-[11px] text-fg-faint">
                digest {truncateHash(preview.contentDigest, 10)}
              </span>
            )}
          </header>

          <form onSubmit={submitFeedback} className="space-y-3 px-4 py-3.5">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="fb-route" className="mb-1 block text-[11.5px] font-medium text-fg-muted">
                  Route / URL path (optional)
                </label>
                <input
                  id="fb-route"
                  value={route}
                  onChange={(e) => setRoute(e.target.value)}
                  placeholder="/settings or /search?q=test"
                  className="field h-8 mono text-[12px]"
                />
              </div>
              <div>
                <label htmlFor="fb-selector" className="mb-1 block text-[11.5px] font-medium text-fg-muted">
                  Element / selector (optional)
                </label>
                <input
                  id="fb-selector"
                  value={selector}
                  onChange={(e) => setSelector(e.target.value)}
                  placeholder="button[type=submit] or .header"
                  className="field h-8 mono text-[12px]"
                />
              </div>
            </div>

            <div>
              <label htmlFor="fb-note" className="mb-1 block text-[11.5px] font-medium text-fg-muted">
                Observed issue or requested change
              </label>
              <textarea
                id="fb-note"
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Describe what looks broken or needs adjustment in the preview…"
                className="field min-h-[68px] text-[12.5px]"
                required
              />
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-fg-muted">
              <input
                type="checkbox"
                checked={triggerRepair}
                onChange={(e) => setTriggerRepair(e.target.checked)}
                className="accent-[#eb8544]"
              />
              <span>
                Trigger repair attempt <span className="text-fg-subtle">(invalidates current verification and clears manual sign-off)</span>
              </span>
            </label>

            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                size="sm"
                variant={triggerRepair ? 'needs' : 'secondary'}
                busy={sendingFeedback}
                disabled={!note.trim()}
              >
                {triggerRepair ? 'Send feedback & trigger repair' : 'Save feedback to task'}
              </Button>

              {lastFeedback && (
                <span className="inline-flex items-center gap-1.5 text-[12px] text-ok">
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Saved (status: <span className="mono">{lastFeedback.taskStatus}</span>
                  {lastFeedback.verificationInvalidated ? ' · verification invalidated' : ''}
                  {lastFeedback.repairTriggered ? ' · repair started' : ''})
                </span>
              )}
            </div>
          </form>
        </section>
      )}

      <WorktreeNotice />
    </div>
  );
};
