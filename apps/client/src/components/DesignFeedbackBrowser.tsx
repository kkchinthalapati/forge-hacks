import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Crosshair,
  Globe,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  DesignFeedbackAnnotation,
  DesktopDiagnosticsReport,
  ElementBoundingRect,
  PreviewBrowserTab,
  PreviewLogsPollResponse,
  ReadinessProbeResult,
  RedactedLogEntry,
  TriggerRepairResponse,
} from '../../../../packages/protocol/src/previewDesign.ts';
import { Badge, Button, Dot, Spinner, cx } from './ui.tsx';

const SAFE_LOCAL_URL_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::(\d{1,5}))?(?:\/|$|\?|#)/i;
const MAX_SCREENSHOT_BYTES = 1_500_000;
const ALLOWED_SCREENSHOT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function isSafeLocalUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  const match = SAFE_LOCAL_URL_RE.exec(trimmed);
  if (!match) return false;
  if (match[1]) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  try {
    const u = new URL(trimmed);
    return (
      u.protocol === 'http:' &&
      !u.username &&
      !u.password &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
    );
  } catch {
    return false;
  }
}

function shortDigest(digest: string | null | undefined): string {
  if (!digest) return '—';
  const clean = digest.replace(/^sha256:/i, '');
  return clean.length > 10 ? clean.slice(0, 10) : clean;
}

function statusTone(status: DesignFeedbackAnnotation['status']): 'ok' | 'warn' | 'run' | 'faint' {
  switch (status) {
    case 'resolved':
      return 'ok';
    case 'sent-to-repair':
      return 'warn';
    case 'superseded':
      return 'faint';
    default:
      return 'run';
  }
}

export interface DesignFeedbackBrowserProps {
  projectId: string;
  missionId: string;
  taskId: string;
  worktreePath: string;
  branchName?: string | null;
  commitHash?: string | null;
  previewUrl?: string | null;
  previewDigest?: string | null;
  currentDigest?: string | null;
  apiFetch: <T = unknown>(url: string, init?: RequestInit) => Promise<T>;
  role: 'host' | 'editor' | 'viewer' | string;
  onRestartPreview?: () => Promise<void> | void;
  onStopPreview?: () => Promise<void> | void;
  onRepairTriggered?: (feedback: DesignFeedbackAnnotation) => void;
}

export const DesignFeedbackBrowser: React.FC<DesignFeedbackBrowserProps> = ({
  projectId,
  missionId,
  taskId,
  worktreePath,
  branchName = null,
  commitHash = null,
  previewUrl = null,
  previewDigest = null,
  currentDigest = null,
  apiFetch,
  role,
  onRestartPreview,
  onStopPreview,
  onRepairTriggered,
}) => {
  const isViewer = role === 'viewer';
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const [tabs, setTabs] = useState<PreviewBrowserTab[]>([]);
  const [tabsLoading, setTabsLoading] = useState(true);
  const [tabsError, setTabsError] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState(previewUrl && isSafeLocalUrl(previewUrl) ? previewUrl : 'http://127.0.0.1:4173');
  const [newTabTitle, setNewTabTitle] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);

  const [probe, setProbe] = useState<ReadinessProbeResult | null>(null);
  const [probing, setProbing] = useState(false);

  const [actionBusy, setActionBusy] = useState<'restart' | 'stop' | null>(null);
  const [actionNotice, setActionNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Live redacted log buffer state
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<RedactedLogEntry[]>([]);
  const [logSeq, setLogSeq] = useState(0);
  const [logTruncated, setLogTruncated] = useState(false);

  // Diagnostics drawer
  const [diagOpen, setDiagOpen] = useState(false);
  const [diag, setDiag] = useState<DesktopDiagnosticsReport | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);

  // Design feedback state
  const [annotations, setAnnotations] = useState<DesignFeedbackAnnotation[]>([]);
  const [feedbackLoading, setFeedbackLoading] = useState(true);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [pickerActive, setPickerActive] = useState(false);
  const [selector, setSelector] = useState('');
  const [tagName, setTagName] = useState('');
  const [domSnippet, setDomSnippet] = useState('');
  const [route, setRoute] = useState('/');
  const [note, setNote] = useState('');
  const [rectX, setRectX] = useState('');
  const [rectY, setRectY] = useState('');
  const [rectW, setRectW] = useState('');
  const [rectH, setRectH] = useState('');
  const [screenshotConsent, setScreenshotConsent] = useState(false);
  const [screenshotDataUrl, setScreenshotDataUrl] = useState<string | null>(null);
  const [screenshotInfo, setScreenshotInfo] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [repairBusyId, setRepairBusyId] = useState<string | null>(null);

  const activeTab = useMemo(
    () => tabs.find((t) => t.isActive) ?? tabs[0] ?? null,
    [tabs],
  );

  const effectiveUrl = activeTab?.url ?? (previewUrl && isSafeLocalUrl(previewUrl) ? previewUrl : null);
  const stale = Boolean(previewDigest && currentDigest && previewDigest !== currentDigest);

  const loadTabs = useCallback(async () => {
    setTabsLoading(true);
    setTabsError(null);
    try {
      const res = await apiFetch<{ tabs: PreviewBrowserTab[] }>(
        `/api/preview-design/tabs?worktreePath=${encodeURIComponent(worktreePath)}`,
      );
      setTabs(res.tabs ?? []);
      const active = (res.tabs ?? []).find((t) => t.isActive) ?? res.tabs?.[0];
      if (active) setUrlInput(active.url);
    } catch (err) {
      setTabsError((err as Error).message || 'Could not load persisted browser tabs.');
    } finally {
      setTabsLoading(false);
    }
  }, [apiFetch, worktreePath]);

  const loadAnnotations = useCallback(async () => {
    setFeedbackLoading(true);
    setFeedbackError(null);
    try {
      const params = new URLSearchParams({ taskId, missionId });
      if (currentDigest) params.set('currentDigest', currentDigest);
      const res = await apiFetch<{ annotations: DesignFeedbackAnnotation[] }>(
        `/api/preview-design/feedback?${params.toString()}`,
      );
      setAnnotations(res.annotations ?? []);
    } catch (err) {
      setFeedbackError((err as Error).message || 'Could not load design feedback annotations.');
    } finally {
      setFeedbackLoading(false);
    }
  }, [apiFetch, currentDigest, missionId, taskId]);

  useEffect(() => {
    void loadTabs();
    void loadAnnotations();
  }, [loadTabs, loadAnnotations]);

  // Poll redacted log buffer while log drawer is open
  useEffect(() => {
    if (!logsOpen) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await apiFetch<PreviewLogsPollResponse>(
          `/api/preview-design/logs/${encodeURIComponent(taskId)}?sinceSeq=${logSeq}&limit=200`,
        );
        if (cancelled) return;
        if (res.truncated) setLogTruncated(true);
        if (res.entries.length > 0) {
          setLogs((prev) => [...prev, ...res.entries].slice(-500));
          setLogSeq(res.nextSeq);
        }
      } catch {
        // leave current log entries visible if polling fails transiently
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [apiFetch, logSeq, logsOpen, taskId]);

  const runProbe = useCallback(
    async (targetUrl: string) => {
      if (!isSafeLocalUrl(targetUrl)) {
        setUrlError('Only http://localhost:* and http://127.0.0.1:* URLs are allowed.');
        return;
      }
      setUrlError(null);
      setProbing(true);
      try {
        const result = await apiFetch<ReadinessProbeResult>('/api/preview-design/probe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: targetUrl }),
        });
        setProbe(result);
      } catch (err) {
        setProbe({
          url: targetUrl,
          reachable: false,
          ready: false,
          statusCode: null,
          latencyMs: null,
          contentType: null,
          checkedAt: Date.now(),
          error: (err as Error).message,
        });
      } finally {
        setProbing(false);
      }
    },
    [apiFetch],
  );

  const handleAddTab = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isViewer) return;
    if (!isSafeLocalUrl(urlInput)) {
      setUrlError('Blocked URL: only http://localhost:* or http://127.0.0.1:* URLs are permitted.');
      return;
    }
    setUrlError(null);
    try {
      const created = await apiFetch<PreviewBrowserTab>('/api/preview-design/tabs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId,
          missionId,
          taskId,
          worktreePath,
          url: urlInput.trim(),
          title: newTabTitle.trim() || undefined,
          activate: true,
        }),
      });
      setNewTabTitle('');
      setTabs((prev) => [...prev.map((t) => ({ ...t, isActive: false })), created]);
      setUrlInput(created.url);
      try {
        const u = new URL(created.url);
        setRoute(u.pathname + u.search);
      } catch {
        // ignore URL parse error
      }
      void runProbe(created.url);
    } catch (err) {
      setUrlError((err as Error).message);
    }
  };

  const handleActivateTab = async (tab: PreviewBrowserTab) => {
    setTabs((prev) => prev.map((t) => ({ ...t, isActive: t.id === tab.id })));
    setUrlInput(tab.url);
    try {
      const u = new URL(tab.url);
      setRoute(u.pathname + u.search);
    } catch {
      // ignore
    }
    if (!isViewer) {
      try {
        await apiFetch<PreviewBrowserTab>(`/api/preview-design/tabs/${encodeURIComponent(tab.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ isActive: true }),
        });
      } catch {
        // keep local UI responsive
      }
    }
  };

  const handleCloseTab = async (tabId: string) => {
    if (isViewer) return;
    try {
      await apiFetch(`/api/preview-design/tabs/${encodeURIComponent(tabId)}`, { method: 'DELETE' });
      await loadTabs();
    } catch (err) {
      setTabsError((err as Error).message);
    }
  };

  const handlePreviewAction = async (action: 'restart' | 'stop') => {
    if (isViewer) return;
    setActionBusy(action);
    setActionNotice(null);
    try {
      if (action === 'restart' && onRestartPreview) {
        await onRestartPreview();
        setActionNotice({ tone: 'ok', text: 'Preview restart requested.' });
      } else if (action === 'stop' && onStopPreview) {
        await onStopPreview();
        setActionNotice({ tone: 'ok', text: 'Preview stop requested.' });
      } else {
        const res = await apiFetch<{ ok: boolean; message: string }>(`/api/preview-design/preview/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ taskId, confirmed: true }),
        });
        setActionNotice({ tone: res.ok ? 'ok' : 'err', text: res.message });
      }
      if (action === 'restart' && iframeRef.current && effectiveUrl && isSafeLocalUrl(effectiveUrl)) {
        iframeRef.current.src = effectiveUrl;
      }
    } catch (err) {
      setActionNotice({ tone: 'err', text: (err as Error).message });
    } finally {
      setActionBusy(null);
    }
  };

  const loadDiagnostics = async () => {
    setDiagLoading(true);
    try {
      const report = await apiFetch<DesktopDiagnosticsReport>('/api/preview-design/diagnostics');
      setDiag(report);
    } catch (err) {
      setActionNotice({ tone: 'err', text: (err as Error).message });
    } finally {
      setDiagLoading(false);
    }
  };

  const handleToggleDiagnostics = () => {
    const next = !diagOpen;
    setDiagOpen(next);
    if (next && !diag) void loadDiagnostics();
  };

  const handleScreenshotFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!screenshotConsent) {
      setFeedbackError('Check the screenshot consent box before attaching an image.');
      e.target.value = '';
      return;
    }
    if (!ALLOWED_SCREENSHOT_MIMES.has(file.type)) {
      setFeedbackError('Unsupported image type. Use PNG, JPEG, or WebP.');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_SCREENSHOT_BYTES) {
      setFeedbackError(`Screenshot exceeds ${Math.round(MAX_SCREENSHOT_BYTES / 1000)} KB limit.`);
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setScreenshotDataUrl(reader.result);
        setScreenshotInfo(`${file.name} · ${(file.size / 1024).toFixed(1)} KB (${file.type})`);
        setFeedbackError(null);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSubmitFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isViewer || !selector.trim() || !note.trim()) return;
    if (screenshotDataUrl && !screenshotConsent) {
      setFeedbackError('Screenshot attachment requires explicit consent.');
      return;
    }
    setSubmitting(true);
    setFeedbackError(null);

    let boundingRect: ElementBoundingRect | null = null;
    if (rectX !== '' || rectY !== '' || rectW !== '' || rectH !== '') {
      const parsed = {
        x: Number(rectX || 0),
        y: Number(rectY || 0),
        width: Number(rectW || 0),
        height: Number(rectH || 0),
      };
      if (Object.values(parsed).every((n) => Number.isFinite(n)) && parsed.width >= 0 && parsed.height >= 0) {
        boundingRect = parsed;
      }
    }

    try {
      const created = await apiFetch<DesignFeedbackAnnotation>('/api/preview-design/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId,
          missionId,
          taskId,
          worktreePath,
          route: route.trim() || null,
          selector: selector.trim(),
          tagName: tagName.trim() || null,
          boundingRect,
          domSnippet: domSnippet.trim() || null,
          note: note.trim(),
          screenshotDataUrl: screenshotConsent ? screenshotDataUrl : null,
          screenshotConsent,
          revisionDigest: previewDigest ?? currentDigest ?? null,
          currentDigest: currentDigest ?? previewDigest ?? null,
          branchName,
          commitHash,
        }),
      });
      setAnnotations((prev) => [created, ...prev]);
      setSelector('');
      setTagName('');
      setDomSnippet('');
      setNote('');
      setRectX('');
      setRectY('');
      setRectW('');
      setRectH('');
      setScreenshotDataUrl(null);
      setScreenshotInfo(null);
      setScreenshotConsent(false);
      setPickerActive(false);
      setActionNotice({ tone: 'ok', text: `Annotation bound to revision ${shortDigest(created.revisionDigest)}.` });
    } catch (err) {
      setFeedbackError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSendToRepair = async (annotation: DesignFeedbackAnnotation) => {
    if (isViewer) return;
    setRepairBusyId(annotation.id);
    setFeedbackError(null);
    try {
      const res = await apiFetch<TriggerRepairResponse>(
        `/api/preview-design/feedback/${encodeURIComponent(annotation.id)}/repair`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ note: annotation.note }),
        },
      );
      setAnnotations((prev) => prev.map((a) => (a.id === res.feedback.id ? res.feedback : a)));
      setActionNotice({
        tone: 'ok',
        text: res.verificationInvalidated
          ? 'Sent to repair — verification invalidated.'
          : res.message,
      });
      onRepairTriggered?.(res.feedback);
    } catch (err) {
      setFeedbackError((err as Error).message);
    } finally {
      setRepairBusyId(null);
    }
  };

  const handleDeleteAnnotation = async (id: string) => {
    if (isViewer) return;
    try {
      await apiFetch(`/api/preview-design/feedback/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setAnnotations((prev) => prev.filter((a) => a.id !== id));
    } catch (err) {
      setFeedbackError((err as Error).message);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto text-fg">
      {/* Header & controls */}
      <section className="overflow-hidden rounded-lg border border-line bg-surface">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Globe className="h-4 w-4 text-brand-light" aria-hidden="true" />
            <h3 className="text-[13px] font-semibold text-fg">Mission Browser</h3>
            {branchName && <span className="mono text-[11px] text-fg-muted">{branchName}</span>}
            {commitHash && <span className="mono text-[11px] text-fg-faint">@{shortDigest(commitHash)}</span>}
            {stale ? (
              <Badge tone="bad">
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                STALE
              </Badge>
            ) : (
              previewDigest && (
                <Badge tone="ok" title={previewDigest}>
                  digest {shortDigest(previewDigest)}
                </Badge>
              )
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              icon={<Activity className="h-3.5 w-3.5" />}
              onClick={handleToggleDiagnostics}
            >
              Diagnostics
            </Button>
            {!isViewer && (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<RotateCcw className="h-3 w-3" />}
                  busy={actionBusy === 'restart'}
                  disabled={actionBusy !== null}
                  onClick={() => void handlePreviewAction('restart')}
                >
                  Restart
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  icon={<Square className="h-3 w-3" />}
                  busy={actionBusy === 'stop'}
                  disabled={actionBusy !== null}
                  onClick={() => void handlePreviewAction('stop')}
                >
                  Stop
                </Button>
              </>
            )}
          </div>
        </header>

        {/* Stale preview alert */}
        {stale && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-bad/30 bg-bad/[0.08] px-3.5 py-2 text-[12px]"
          >
            <div className="flex items-start gap-2 text-fg-muted">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-bad" aria-hidden="true" />
              <span>
                <strong className="text-bad">Preview digest is stale</strong> — preview{' '}
                <code className="mono text-fg">{shortDigest(previewDigest)}</code> vs worktree{' '}
                <code className="mono text-fg">{shortDigest(currentDigest)}</code>
                {branchName ? ` on ${branchName}` : ''}
                {commitHash ? ` (${shortDigest(commitHash)})` : ''}.
              </span>
            </div>
            {!isViewer && (
              <Button
                size="sm"
                variant="secondary"
                icon={<RotateCcw className="h-3 w-3" />}
                busy={actionBusy === 'restart'}
                onClick={() => void handlePreviewAction('restart')}
              >
                Restart preview
              </Button>
            )}
          </div>
        )}

        {actionNotice && (
          <div
            role="status"
            className={cx(
              'flex items-center justify-between gap-2 border-b px-3.5 py-1.5 text-[12px]',
              actionNotice.tone === 'ok'
                ? 'border-ok/25 bg-ok/10 text-ok'
                : 'border-bad/25 bg-bad/10 text-bad',
            )}
          >
            <span>{actionNotice.text}</span>
            <button
              type="button"
              onClick={() => setActionNotice(null)}
              aria-label="Dismiss notice"
              className="opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Diagnostics drawer */}
        {diagOpen && (
          <div className="border-b border-line bg-canvas/70 px-3.5 py-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-semibold text-fg">Host &amp; Desktop Diagnostics</span>
              <Button size="sm" variant="ghost" icon={<RefreshCw className={cx('h-3 w-3', diagLoading && 'animate-spin')} />} onClick={() => void loadDiagnostics()} disabled={diagLoading}>
                Refresh
              </Button>
            </div>
            {diagLoading && !diag ? (
              <p className="flex items-center gap-2 text-[12px] text-fg-subtle"><Spinner /> Checking runtime prerequisites…</p>
            ) : diag ? (
              <div className="grid gap-2 sm:grid-cols-2">
                {diag.checks.map((c) => (
                  <div key={c.name} className="rounded-md border border-line bg-surface px-3 py-2 text-[11.5px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-fg">{c.name}</span>
                      <Badge tone={c.status === 'ok' ? 'ok' : c.status === 'warn' ? 'warn' : 'bad'} className="h-[18px] text-[10px]">
                        {c.status.toUpperCase()}
                      </Badge>
                    </div>
                    <p className="mt-1 text-fg-subtle">{c.detail}</p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[12px] text-fg-subtle">Diagnostics unavailable.</p>
            )}
          </div>
        )}

        {/* Persisted browser tabs */}
        <div className="flex flex-wrap items-center gap-1 border-b border-line bg-canvas/50 px-2.5 py-1.5" role="tablist" aria-label="Worktree preview tabs">
          {tabsLoading ? (
            <span className="flex items-center gap-1.5 px-2 py-1 text-[11.5px] text-fg-subtle">
              <Spinner /> Loading tabs…
            </span>
          ) : tabs.length === 0 ? (
            <span className="px-2 py-1 text-[11.5px] text-fg-faint">No saved tabs yet for this worktree.</span>
          ) : (
            tabs.map((tab) => (
              <div
                key={tab.id}
                role="tab"
                aria-selected={tab.id === activeTab?.id}
                className={cx(
                  'group flex max-w-[200px] items-center gap-1.5 rounded-md border px-2 py-1 text-[11.5px] transition-colors',
                  tab.id === activeTab?.id
                    ? 'border-brand/50 bg-raised text-fg'
                    : 'border-transparent text-fg-subtle hover:bg-hover hover:text-fg',
                )}
              >
                <button
                  type="button"
                  onClick={() => void handleActivateTab(tab)}
                  className="truncate text-left"
                  title={tab.url}
                >
                  {tab.title}
                </button>
                {!isViewer && (
                  <button
                    type="button"
                    aria-label={`Close tab ${tab.title}`}
                    onClick={() => void handleCloseTab(tab.id)}
                    className="shrink-0 opacity-60 hover:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            ))
          )}
        </div>

        {/* Guarded localhost URL bar + probe */}
        <form onSubmit={handleAddTab} className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
          <input
            type="text"
            aria-label="Localhost preview URL"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="http://127.0.0.1:4173"
            className="field h-8 min-w-[180px] flex-1 mono text-[12px]"
            disabled={isViewer}
          />
          {!isViewer && (
            <input
              type="text"
              aria-label="Tab label"
              value={newTabTitle}
              onChange={(e) => setNewTabTitle(e.target.value)}
              placeholder="Tab name (optional)"
              className="field h-8 w-36 text-[12px]"
            />
          )}
          {!isViewer && (
            <Button type="submit" size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />}>
              Open tab
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            icon={<RefreshCw className={cx('h-3 w-3', probing && 'animate-spin')} />}
            disabled={probing}
            onClick={() => void runProbe(urlInput)}
          >
            Probe
          </Button>
          {probe && (
            <Badge
              tone={probe.ready ? 'ok' : probe.reachable ? 'warn' : 'bad'}
              title={probe.error ?? `HTTP ${probe.statusCode ?? '—'}`}
            >
              <Dot tone={probe.ready ? 'ok' : probe.reachable ? 'warn' : 'bad'} />
              {probe.ready
                ? `Ready ${probe.statusCode}${probe.latencyMs !== null ? ` · ${probe.latencyMs}ms` : ''}`
                : probe.reachable
                  ? `HTTP ${probe.statusCode}`
                  : 'Unreachable'}
            </Badge>
          )}
        </form>

        {(urlError || tabsError) && (
          <p role="alert" className="border-b border-bad/30 bg-bad/[0.08] px-3.5 py-1.5 text-[12px] text-bad">
            {urlError || tabsError}
          </p>
        )}

        {/* Sandboxed localhost iframe */}
        {effectiveUrl && isSafeLocalUrl(effectiveUrl) ? (
          <div className="bg-canvas">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface/60 px-3 py-1 text-[11px] text-fg-subtle">
              <span className="truncate mono">{effectiveUrl}</span>
              <span>Loopback-only sandboxed iframe</span>
            </div>
            <iframe
              ref={iframeRef}
              title={`Mission preview for ${taskId}`}
              src={effectiveUrl}
              sandbox="allow-scripts allow-same-origin allow-forms"
              referrerPolicy="no-referrer"
              className="h-[340px] w-full border-0 bg-white"
            />
          </div>
        ) : (
          <div className="px-4 py-8 text-center text-[12.5px] text-fg-subtle">
            Open a <code className="mono text-fg">http://localhost:*</code> or{' '}
            <code className="mono text-fg">http://127.0.0.1:*</code> URL above to load a sandboxed preview.
          </div>
        )}

        {/* Live bounded redacted logs */}
        <details
          className="group border-t border-line"
          open={logsOpen}
          onToggle={(e) => setLogsOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary className="flex items-center gap-2 px-3.5 py-2 text-[12px] text-fg-subtle hover:bg-raised/40 hover:text-fg">
            <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
            <Terminal className="h-3.5 w-3.5" />
            <span>Live redacted logs</span>
            <span className="ml-auto mono text-[11px] text-fg-faint">
              seq {logSeq} · {logs.length} lines{logTruncated ? ' · truncated' : ''}
            </span>
          </summary>
          <div className="max-h-52 overflow-auto border-t border-line bg-canvas px-3.5 py-2 mono text-[11.5px] leading-relaxed">
            {logs.length === 0 ? (
              <p className="text-fg-faint">No log output captured yet.</p>
            ) : (
              logs.map((entry) => (
                <div key={entry.seq} className="flex gap-2">
                  <span className="shrink-0 text-fg-faint">{String(entry.seq).padStart(4, '0')}</span>
                  <span className={cx('min-w-0 break-words', entry.stream === 'stderr' ? 'text-bad' : 'text-fg-muted')}>
                    {entry.line}
                  </span>
                  {entry.redacted && (
                    <Badge tone="warn" className="h-[16px] shrink-0 text-[9px]">
                      redacted
                    </Badge>
                  )}
                </div>
              ))
            )}
          </div>
        </details>
      </section>

      {/* Design Feedback Composer */}
      {!isViewer && (
        <section className="rounded-lg border border-line bg-surface">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <MessageSquarePlus className="h-4 w-4 text-fg-subtle" aria-hidden="true" />
              <h3 className="text-[12.5px] font-semibold text-fg">Design Feedback Annotation</h3>
            </div>
            <div className="flex items-center gap-2">
              <span className="mono text-[11px] text-fg-faint">
                digest {shortDigest(previewDigest ?? currentDigest)}
              </span>
              <Button
                size="sm"
                variant={pickerActive ? 'primary' : 'secondary'}
                icon={<Crosshair className="h-3.5 w-3.5" />}
                onClick={() => setPickerActive((v) => !v)}
              >
                {pickerActive ? 'Capture active' : 'Element metadata'}
              </Button>
            </div>
          </header>

          <form onSubmit={handleSubmitFeedback} className="space-y-3 px-3.5 py-3">
            {pickerActive && (
              <p className="rounded-md border border-line-strong bg-canvas/60 px-3 py-2 text-[11.5px] text-fg-subtle">
                Sandboxed cross-origin iframes block direct DOM inspection. Enter or paste the target CSS selector, tag, bounding rect, and snippet from DevTools below to bind this annotation to revision <code className="mono text-fg">{shortDigest(previewDigest ?? currentDigest)}</code>.
              </p>
            )}

            <div className="grid gap-2.5 sm:grid-cols-3">
              <div>
                <label htmlFor="df-selector" className="mb-1 block text-[11.5px] font-medium text-fg-muted">
                  CSS selector *
                </label>
                <input
                  id="df-selector"
                  value={selector}
                  onChange={(e) => setSelector(e.target.value)}
                  placeholder="button.submit-btn"
                  className="field h-8 mono text-[12px]"
                  required
                />
              </div>
              <div>
                <label htmlFor="df-tag" className="mb-1 block text-[11.5px] font-medium text-fg-muted">
                  Tag name
                </label>
                <input
                  id="df-tag"
                  value={tagName}
                  onChange={(e) => setTagName(e.target.value)}
                  placeholder="button"
                  className="field h-8 mono text-[12px]"
                />
              </div>
              <div>
                <label htmlFor="df-route" className="mb-1 block text-[11.5px] font-medium text-fg-muted">
                  Route
                </label>
                <input
                  id="df-route"
                  value={route}
                  onChange={(e) => setRoute(e.target.value)}
                  placeholder="/settings"
                  className="field h-8 mono text-[12px]"
                />
              </div>
            </div>

            {pickerActive && (
              <div className="grid gap-2.5 sm:grid-cols-4">
                <input aria-label="Bounding rect X" type="number" value={rectX} onChange={(e) => setRectX(e.target.value)} placeholder="x (px)" className="field h-8 mono text-[12px]" />
                <input aria-label="Bounding rect Y" type="number" value={rectY} onChange={(e) => setRectY(e.target.value)} placeholder="y (px)" className="field h-8 mono text-[12px]" />
                <input aria-label="Bounding rect width" type="number" value={rectW} onChange={(e) => setRectW(e.target.value)} placeholder="width (px)" className="field h-8 mono text-[12px]" />
                <input aria-label="Bounding rect height" type="number" value={rectH} onChange={(e) => setRectH(e.target.value)} placeholder="height (px)" className="field h-8 mono text-[12px]" />
              </div>
            )}

            <div>
              <label htmlFor="df-snippet" className="mb-1 block text-[11.5px] font-medium text-fg-muted">
                DOM snippet (optional, auto-redacted)
              </label>
              <textarea
                id="df-snippet"
                rows={2}
                value={domSnippet}
                onChange={(e) => setDomSnippet(e.target.value)}
                placeholder="<button class=&quot;submit-btn&quot;>Save</button>"
                className="field min-h-[48px] mono text-[11.5px]"
              />
            </div>

            <div>
              <label htmlFor="df-note" className="mb-1 block text-[11.5px] font-medium text-fg-muted">
                Feedback note *
              </label>
              <textarea
                id="df-note"
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Describe the spacing, alignment, contrast, or behavior issue…"
                className="field min-h-[56px] text-[12.5px]"
                required
              />
            </div>

            <div className="space-y-2 rounded-md border border-line-strong bg-canvas/50 p-2.5">
              <label className="flex cursor-pointer items-start gap-2 text-[12px] text-fg-muted">
                <input
                  type="checkbox"
                  checked={screenshotConsent}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setScreenshotConsent(checked);
                    if (!checked) {
                      setScreenshotDataUrl(null);
                      setScreenshotInfo(null);
                    }
                  }}
                  className="mt-0.5 accent-[#3456d9]"
                />
                <span>
                  I consent to attaching an optional screenshot image (PNG, JPEG, or WebP, max 1.5 MB) to this task&apos;s local feedback record.
                </span>
              </label>
              {screenshotConsent && (
                <div className="flex flex-wrap items-center gap-2 pl-5">
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={handleScreenshotFile}
                    className="text-[11.5px] text-fg-subtle file:mr-2 file:rounded file:border file:border-line-strong file:bg-raised file:px-2 file:py-1 file:text-[11.5px] file:text-fg"
                  />
                  {screenshotInfo && <span className="text-[11px] text-ok">{screenshotInfo}</span>}
                </div>
              )}
            </div>

            {feedbackError && (
              <p role="alert" className="text-[12px] text-bad">
                {feedbackError}
              </p>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-fg-faint">
                Bound to task <span className="mono">{taskId}</span> · mission <span className="mono">{missionId}</span>
              </span>
              <Button type="submit" size="sm" variant="primary" busy={submitting} disabled={!selector.trim() || !note.trim()}>
                Save annotation
              </Button>
            </div>
          </form>
        </section>
      )}

      {/* Saved Annotations */}
      <section className="rounded-lg border border-line bg-surface">
        <header className="flex items-center justify-between border-b border-line px-3.5 py-2.5">
          <h3 className="text-[12.5px] font-semibold text-fg">Saved Annotations ({annotations.length})</h3>
          <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3 w-3" />} onClick={() => void loadAnnotations()}>
            Refresh
          </Button>
        </header>

        {feedbackLoading ? (
          <p className="flex items-center gap-2 px-3.5 py-4 text-[12px] text-fg-subtle">
            <Spinner /> Loading annotations…
          </p>
        ) : annotations.length === 0 ? (
          <p className="px-3.5 py-5 text-center text-[12px] text-fg-subtle">
            No design feedback annotations recorded for this task yet.
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {annotations.map((ann) => (
              <li key={ann.id} className="space-y-2 px-3.5 py-3 text-[12px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={statusTone(ann.status)}>{ann.status}</Badge>
                  {ann.stale && <Badge tone="bad">stale revision</Badge>}
                  {ann.verificationInvalidated && <Badge tone="warn">verification invalidated</Badge>}
                  {ann.repairTriggered && (
                    <Badge tone="ok">
                      <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                      repair triggered
                    </Badge>
                  )}
                  <code className="mono text-[11px] text-brand-light">{ann.selector}</code>
                  {ann.tagName && <span className="mono text-[11px] text-fg-faint">&lt;{ann.tagName}&gt;</span>}
                  {ann.route && <span className="mono text-[11px] text-fg-subtle">{ann.route}</span>}
                  <span className="ml-auto mono text-[10.5px] text-fg-faint" title={ann.revisionDigest ?? undefined}>
                    rev {shortDigest(ann.revisionDigest)}
                  </span>
                </div>

                <p className="text-fg">{ann.note}</p>

                {ann.domSnippet && (
                  <pre className="overflow-x-auto rounded border border-line bg-canvas px-2.5 py-1.5 mono text-[11px] text-fg-muted">
                    {ann.domSnippet}
                  </pre>
                )}

                {ann.screenshotDataUrl && (
                  <img
                    src={ann.screenshotDataUrl}
                    alt={`Attached screenshot for ${ann.selector}`}
                    className="max-h-40 rounded border border-line object-contain bg-canvas"
                  />
                )}

                {ann.repairResultSummary && (
                  <p className="text-[11px] text-fg-subtle">{ann.repairResultSummary}</p>
                )}

                {!isViewer && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <Button
                      size="sm"
                      variant="needs"
                      icon={<Wrench className="h-3 w-3" />}
                      busy={repairBusyId === ann.id}
                      disabled={repairBusyId !== null}
                      onClick={() => void handleSendToRepair(ann)}
                    >
                      Send to repair
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Trash2 className="h-3 w-3" />}
                      onClick={() => void handleDeleteAnnotation(ann.id)}
                    >
                      Delete
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};
