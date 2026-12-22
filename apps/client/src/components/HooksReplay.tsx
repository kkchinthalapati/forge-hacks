import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { HandoffRecord, HookEvent, Task } from '@forge/protocol';
import {
  ArrowRightLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Link2,
  Pause,
  Play,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type { AuditVerifyResponse } from '../lib/api.ts';
import {
  GENESIS_HASH,
  computeClientAuditChain,
  supportsSubtleSha256,
  type ClientChainedHook,
} from '../lib/crypto.ts';
import { duration, hookDecisionMeta, hookEventTone, relativeTime } from '../lib/status.ts';
import { Badge, Button, Dot, EmptyState, PathChip, cx } from './ui.tsx';

interface HooksReplayProps {
  events: HookEvent[];
  handoffs: HandoffRecord[];
  tasks: Task[];
  auditState: AuditVerifyResponse | null;
  verifyingAudit: boolean;
  onVerifyAudit: () => void;
  onSelectTask: (id: string) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

export const HooksReplay: React.FC<HooksReplayProps> = ({
  events,
  handoffs,
  tasks,
  auditState,
  verifyingAudit,
  onVerifyAudit,
  onSelectTask,
  notify,
}) => {
  // Oldest -> newest chronological order to mirror host buildAuditChain().
  const chronological = useMemo(
    () => [...events].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    [events],
  );

  const [cursor, setCursor] = useState(() => Math.max(0, chronological.length - 1));
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<1 | 2>(1);
  const [chain, setChain] = useState<ClientChainedHook[]>([]);
  const [showJson, setShowJson] = useState(false);
  const [copiedHash, setCopiedHash] = useState(false);
  const stripRef = useRef<HTMLDivElement>(null);

  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  // Keep cursor in bounds as events arrive.
  useEffect(() => {
    setCursor((cur) => {
      if (chronological.length === 0) return 0;
      if (cur >= chronological.length) return chronological.length - 1;
      return cur;
    });
  }, [chronological.length]);

  // Compute genuine SHA-256 link hashes client-side via Web Crypto.
  useEffect(() => {
    let active = true;
    computeClientAuditChain(chronological)
      .then((res) => {
        if (active) setChain(res);
      })
      .catch(() => {
        if (active) setChain([]);
      });
    return () => {
      active = false;
    };
  }, [chronological]);

  // Auto-advance playback timer.
  useEffect(() => {
    if (!playing || chronological.length <= 1) return;
    const intervalMs = speed === 2 ? 650 : 1300;
    const id = window.setInterval(() => {
      setCursor((cur) => {
        const next = Math.min(chronological.length - 1, cur + 1);
        if (next >= chronological.length - 1) {
          setPlaying(false);
        }
        return next;
      });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [playing, speed, chronological.length]);

  // Scroll active chain node into view.
  useEffect(() => {
    const el = stripRef.current?.querySelector<HTMLElement>(`[data-seq-idx="${cursor}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  }, [cursor]);

  if (chronological.length === 0) {
    return (
      <div className="rounded-lg border border-line bg-surface p-6">
        <EmptyState
          icon={<Shield className="h-6 w-6" />}
          title="Nothing to replay yet"
          body="Once agents emit hook events (or you trigger a Test Approval Gate), scrub through the chronological SHA-256 flight recorder here."
        />
      </div>
    );
  }

  const safeCursor = Math.min(cursor, chronological.length - 1);
  const currentEvent = chronological[safeCursor]!;
  const currentLink = chain[safeCursor] ?? null;
  const currentTask = currentEvent.taskId ? taskById.get(currentEvent.taskId) : undefined;
  const decision = hookDecisionMeta(currentEvent.decision);
  const prevTimestamp = safeCursor > 0 ? chronological[safeCursor - 1]!.createdAt : currentEvent.createdAt;
  const deltaMs = currentEvent.createdAt - prevTimestamp;
  const progressPct = chronological.length > 1 ? (safeCursor / (chronological.length - 1)) * 100 : 100;

  // Match real handoffs occurring near this event (same task, or between previous event and this event + 30s).
  const linkedHandoffs = handoffs.filter((h) => {
    if (currentEvent.eventType === 'Handoff' && currentEvent.taskId && h.taskId === currentEvent.taskId) {
      return Math.abs(h.createdAt - currentEvent.createdAt) < 120_000;
    }
    if (safeCursor > 0 && h.createdAt >= prevTimestamp && h.createdAt <= currentEvent.createdAt + 2_000) {
      return true;
    }
    if (safeCursor === 0 && h.createdAt <= currentEvent.createdAt + 2_000) {
      return true;
    }
    return false;
  });

  const headLink = chain[chain.length - 1] ?? null;
  const hasSubtle = supportsSubtleSha256();
  const isTruncated = Boolean(auditState && auditState.total > chronological.length);
  const clientMatchesServer =
    Boolean(auditState?.valid && headLink?.entryHash) &&
    !isTruncated &&
    auditState!.headHash === headLink!.entryHash;

  const formattedJson = (() => {
    if (!currentEvent.payloadJson) return null;
    try {
      return JSON.stringify(JSON.parse(currentEvent.payloadJson), null, 2);
    } catch {
      return currentEvent.payloadJson;
    }
  })();

  const copyEntryHash = () => {
    const hash = currentLink?.entryHash;
    if (!hash) return;
    navigator.clipboard
      .writeText(hash)
      .then(() => {
        setCopiedHash(true);
        window.setTimeout(() => setCopiedHash(false), 1500);
        notify('ok', 'Copied SHA-256 entry hash.');
      })
      .catch(() => notify('err', 'Clipboard unavailable.'));
  };

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    // Restart from #1 if already at the end.
    if (safeCursor >= chronological.length - 1) {
      setCursor(0);
    }
    setPlaying(true);
  };

  const stepPrev = () => {
    setPlaying(false);
    setCursor((c) => Math.max(0, c - 1));
  };

  const stepNext = () => {
    setPlaying(false);
    setCursor((c) => Math.min(chronological.length - 1, c + 1));
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface">
      {/* Header & Integrity Status */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Link2 className="h-3.5 w-3.5 text-fg-faint" aria-hidden="true" />
          <h3 className="text-[12px] font-medium text-fg-muted">Mission Flight Recorder</h3>
          <span className="mono text-[11px] tabular-nums text-fg-faint">
            #{safeCursor + 1} / {chronological.length}
          </span>
          {auditState ? (
            <Badge tone={auditState.valid ? 'ok' : 'bad'} className="h-[18px] mono text-[10px]">
              {auditState.valid ? (
                <>
                  <ShieldCheck className="h-3 w-3" />
                  {clientMatchesServer ? 'SHA-256 match' : `Host verified (${auditState.total})`}
                </>
              ) : (
                <>
                  <ShieldAlert className="h-3 w-3" />
                  Chain broken{auditState.brokenAtSeq ? ` #${auditState.brokenAtSeq}` : ''}
                </>
              )}
            </Badge>
          ) : (
            <Badge tone="faint" className="h-[18px] text-[10px]">
              Not yet host-verified
            </Badge>
          )}
        </div>

        <Button size="sm" variant="ghost" busy={verifyingAudit} icon={<Shield className="h-3.5 w-3.5" />} onClick={onVerifyAudit}>
          {auditState ? 'Re-verify SHA-256' : 'Verify chain'}
        </Button>
      </header>

      {/* Scrubber & Playback Controls */}
      <div className="space-y-3 px-4 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="secondary"
              aria-label="Previous event"
              disabled={safeCursor === 0}
              onClick={stepPrev}
              className="h-7 w-7 px-0"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </Button>
            <Button
              size="sm"
              variant={playing ? 'needs' : 'primary'}
              onClick={togglePlay}
              disabled={chronological.length <= 1}
              icon={playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              className="min-w-[78px]"
            >
              {playing ? 'Pause' : safeCursor >= chronological.length - 1 ? 'Replay' : 'Play'}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              aria-label="Next event"
              disabled={safeCursor >= chronological.length - 1}
              onClick={stepNext}
              className="h-7 w-7 px-0"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          <div className="min-w-[160px] flex-1 px-1">
            <input
              type="range"
              min={0}
              max={Math.max(0, chronological.length - 1)}
              step={1}
              value={safeCursor}
              onChange={(e) => {
                setPlaying(false);
                setCursor(Number(e.target.value));
              }}
              aria-label="Replay event timeline position"
              aria-valuetext={`Event ${safeCursor + 1} of ${chronological.length}: ${currentEvent.eventType} ${currentEvent.decision}`}
              style={{ '--scrubber-progress': `${progressPct}%` } as React.CSSProperties}
              className="replay-scrubber"
            />
          </div>

          <button
            type="button"
            onClick={() => setSpeed((s) => (s === 1 ? 2 : 1))}
            aria-label={`Playback speed ${speed}x. Click to toggle.`}
            className="inline-flex h-7 items-center rounded-md border border-line-strong bg-canvas px-2 mono text-[11px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            {speed}×
          </button>
        </div>

        {/* Visual SHA-256 Chain Link Strip */}
        <div
          ref={stripRef}
          role="group"
          aria-label="SHA-256 audit chain links"
          className="flex items-center gap-1 overflow-x-auto pb-2 pt-0.5"
        >
          {chronological.map((ev, idx) => {
            const isActive = idx === safeCursor;
            const isPast = idx < safeCursor;
            const isBroken = auditState?.valid === false && auditState.brokenAtSeq === idx + 1;
            const tone = hookDecisionMeta(ev.decision).tone;
            return (
              <React.Fragment key={ev.id}>
                <button
                  type="button"
                  data-seq-idx={idx}
                  onClick={() => {
                    setPlaying(false);
                    setCursor(idx);
                  }}
                  aria-current={isActive ? 'step' : undefined}
                  title={`#${idx + 1} ${ev.eventType} (${ev.decision}) — ${ev.summary}`}
                  className={cx(
                    'inline-flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 mono text-[10.5px] tabular-nums transition-colors',
                    isBroken
                      ? 'border-bad/60 bg-bad/15 text-bad'
                      : isActive
                        ? 'border-fg bg-hover text-fg'
                        : isPast
                          ? 'border-line-strong bg-raised text-fg-muted hover:text-fg'
                          : 'border-line bg-canvas text-fg-faint hover:border-line-strong hover:text-fg-subtle',
                  )}
                >
                  <Dot tone={isBroken ? 'bad' : tone} className="h-1.5 w-1.5" />
                  #{idx + 1}
                </button>
                {idx < chronological.length - 1 && (
                  <span
                    aria-hidden="true"
                    className={cx(
                      'shrink-0 text-[10px] select-none',
                      isPast ? 'text-fg-subtle' : 'text-line-strong',
                    )}
                  >
                    →
                  </span>
                )}
              </React.Fragment>
            );
          })}
          <span aria-hidden="true" className="shrink-0 text-[10px] text-line-strong select-none">
            →
          </span>
          <span
            title={
              auditState
                ? `Head SHA-256: ${auditState.headHash}`
                : headLink?.entryHash
                  ? `Local SHA-256 head: ${headLink.entryHash}`
                  : 'SHA-256 chain tail'
            }
            className={cx(
              'inline-flex h-6 shrink-0 items-center gap-1 rounded border px-2 mono text-[10.5px]',
              auditState?.valid === false
                ? 'border-bad/40 bg-bad/10 text-bad'
                : auditState?.valid
                  ? 'border-ok/35 bg-ok/10 text-ok'
                  : 'border-line-strong bg-canvas text-fg-subtle',
            )}
          >
            {auditState?.valid === false ? '✕' : '✓'} SHA-256
          </span>
        </div>
      </div>

      {/* Active Event Snapshot */}
      <div className="mx-4 mb-4 space-y-3 rounded-lg border border-line-strong bg-canvas p-4">
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className="rounded border border-line-strong bg-surface px-1.5 py-0.5 mono text-[10.5px] font-medium tabular-nums text-fg-subtle">
            seq #{safeCursor + 1}
          </span>
          <Dot tone={hookEventTone(currentEvent.eventType)} />
          <span className="font-semibold text-fg">{currentEvent.eventType}</span>
          <Badge tone={decision.tone} className="h-[18px] mono text-[10px] uppercase">
            {decision.label}
          </Badge>
          {currentEvent.toolName && <span className="mono text-[11px] text-fg-muted">{currentEvent.toolName}</span>}
          {currentEvent.agentName && <span className="text-[11.5px] text-fg-subtle">{currentEvent.agentName}</span>}
          {currentEvent.durationMs !== null && (
            <span className="mono text-[10.5px] tabular-nums text-fg-faint">{duration(currentEvent.durationMs)}</span>
          )}
          <span className="ml-auto shrink-0 mono text-[10.5px] tabular-nums text-fg-faint">
            {safeCursor > 0 ? `+${duration(deltaMs)} · ` : ''}
            {relativeTime(currentEvent.createdAt)}
          </span>
        </div>

        <p className="text-[13px] leading-relaxed text-fg">{currentEvent.summary}</p>

        {(currentEvent.targetPath || currentEvent.command || currentTask || currentEvent.approvalId) && (
          <div className="flex flex-wrap items-center gap-2">
            {currentEvent.targetPath && (
              <PathChip path={currentEvent.targetPath} tone={currentEvent.decision === 'deny' ? 'bad' : 'default'} />
            )}
            {currentEvent.command && (
              <code className="inline-flex max-w-full items-center gap-1.5 truncate rounded border border-line-strong bg-surface px-2 py-0.5 mono text-[11px] text-fg-muted">
                <Terminal className="h-3 w-3 shrink-0 text-fg-faint" />
                <span className="truncate">{currentEvent.command}</span>
              </code>
            )}
            {currentEvent.approvalId && (
              <Badge tone="needs" className="h-[19px] mono text-[10px]">
                approval {currentEvent.approvalId.slice(0, 8)}
              </Badge>
            )}
            {currentTask && (
              <button
                type="button"
                onClick={() => onSelectTask(currentTask.id)}
                className="text-[11.5px] text-fg-subtle underline decoration-line-strong underline-offset-2 hover:text-fg"
              >
                {currentTask.title}
              </button>
            )}
          </div>
        )}

        {/* SHA-256 Hash Link Metadata */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2 text-[11px]">
          {hasSubtle && currentLink?.entryHash ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 mono text-[10.5px]">
              <span className="text-fg-faint">prev</span>
              <span className="text-fg-subtle" title={currentLink.prevHash}>
                {currentLink.prevHash === GENESIS_HASH ? 'GENESIS' : `${currentLink.prevHash.slice(0, 10)}…`}
              </span>
              <span className="text-fg-faint">→</span>
              <span className="text-fg-faint">hash</span>
              <span className="text-fg" title={currentLink.entryHash}>
                {currentLink.entryHash.slice(0, 16)}…
              </span>
            </div>
          ) : (
            <span className="text-fg-faint">
              {hasSubtle ? 'Computing SHA-256 link…' : 'Local SHA-256 hashing requires HTTPS or localhost; use Verify chain above.'}
            </span>
          )}

          <div className="flex items-center gap-1.5">
            {currentLink?.entryHash && (
              <button
                type="button"
                onClick={copyEntryHash}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-fg-subtle transition-colors hover:bg-hover hover:text-fg"
              >
                {copiedHash ? <Check className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3" />}
                {copiedHash ? 'Copied' : 'Copy hash'}
              </button>
            )}
            {formattedJson && (
              <button
                type="button"
                onClick={() => setShowJson((v) => !v)}
                className="rounded px-1.5 py-0.5 text-[10.5px] text-fg-subtle transition-colors hover:bg-hover hover:text-fg"
              >
                {showJson ? 'Hide JSON' : 'Show JSON'}
              </button>
            )}
          </div>
        </div>

        {showJson && formattedJson && (
          <pre className="max-h-48 overflow-auto rounded-md border border-line bg-surface p-3 mono text-[11px] leading-relaxed text-fg-muted">
            {formattedJson}
          </pre>
        )}

        {isTruncated && (
          <p className="text-[11px] text-fg-faint">
            Showing latest {chronological.length} of {auditState!.total} events in the host audit chain.
          </p>
        )}

        {/* Linked handoffs near this moment */}
        {linkedHandoffs.length > 0 && (
          <div className="space-y-1.5 border-t border-line pt-2.5">
            <div className="text-[10.5px] font-medium uppercase tracking-[0.06em] text-fg-faint">Linked handoffs</div>
            {linkedHandoffs.map((h) => (
              <div key={h.id} className="flex items-start gap-2 rounded-md border border-run/25 bg-run/[0.04] px-2.5 py-2 text-[12px]">
                <ArrowRightLeft className="mt-0.5 h-3.5 w-3.5 shrink-0 text-run" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                    <span className="font-medium text-fg">{h.fromName}</span>
                    <span className="text-fg-faint">→</span>
                    <span className="font-medium text-fg">{h.toName}</span>
                    {h.branchName && <span className="mono text-[10.5px] text-fg-faint">{h.branchName}</span>}
                  </div>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-fg-muted">{h.summary}</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
