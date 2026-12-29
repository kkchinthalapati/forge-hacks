import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MissionEvent, MissionRecord } from '@forge/protocol';
import { FileText, Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import { api } from '../lib/api.ts';
import { openEvidenceReport } from '../lib/evidence.ts';
import { buildTimeline, laneStateAt } from '../lib/missionTimeline.ts';
import { Button, EmptyState, IconButton, Spinner, cx } from './ui.tsx';

export interface MissionReplayProps {
  missionId: string;
  /** Jump to a task in Review. */
  onOpenTask?: (taskId: string) => void;
}

type Outcome = MissionEvent['outcome'];

const TEXT: Record<Outcome, string> = {
  neutral: 'text-fg-subtle',
  running: 'text-run',
  waiting: 'text-needs',
  good: 'text-ok',
  bad: 'text-bad',
};
const FILL: Record<Outcome, string> = {
  neutral: 'bg-fg-faint',
  running: 'bg-run',
  waiting: 'bg-needs',
  good: 'bg-ok',
  bad: 'bg-bad',
};

const SPEEDS = [1, 2, 4] as const;
const LIVE_REFRESH_MS = 4_000;

function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}:${pad(s % 60)}` : `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

export const MissionReplay: React.FC<MissionReplayProps> = ({ missionId, onOpenTask }) => {
  const [record, setRecord] = useState<MissionRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Null means "at the latest moment", so a running mission keeps growing in view. */
  const [seek, setSeek] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const listRef = useRef<HTMLOListElement>(null);

  const load = useCallback(async () => {
    try {
      setRecord(await api.getMissionRecord(missionId));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [missionId]);

  useEffect(() => {
    setRecord(null);
    setSeek(null);
    setPlaying(false);
    void load();
  }, [load]);

  const finished = record?.mission.status === 'completed' || record?.mission.status === 'cancelled';
  useEffect(() => {
    if (finished) return;
    const timer = window.setInterval(() => void load(), LIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [finished, load]);

  const timeline = useMemo(() => buildTimeline(record?.events ?? []), [record]);
  const pos = Math.min(seek ?? timeline.length, timeline.length);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let previous = performance.now();
    const step = (now: number) => {
      const delta = (now - previous) * speed;
      previous = now;
      setSeek((current) => {
        const next = (current ?? 0) + delta;
        return next >= timeline.length ? null : next;
      });
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, timeline.length]);

  useEffect(() => {
    if (playing && seek === null) setPlaying(false);
  }, [playing, seek]);

  const currentIndex = timeline.events.findLastIndex((e) => e.pos <= pos);
  const current = timeline.events[currentIndex];

  useEffect(() => {
    const list = listRef.current;
    const row = list?.children[currentIndex] as HTMLElement | undefined;
    // Scrolls only the list, never the page.
    if (list && row) list.scrollTop = row.offsetTop - list.offsetTop - list.clientHeight / 2;
  }, [currentIndex]);

  if (error && !record) {
    return (
      <EmptyState
        title="The replay could not be loaded"
        body={error}
        action={
          <Button size="sm" onClick={() => void load()}>
            Try again
          </Button>
        }
      />
    );
  }
  if (!record) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-fg-subtle">
        <Spinner /> Loading the mission record
      </div>
    );
  }

  const pct = (value: number) => `${(value / timeline.length) * 100}%`;
  const jump = (index: number) => {
    const target = timeline.events[index];
    if (!target) return;
    setPlaying(false);
    setSeek(index === timeline.events.length - 1 ? null : target.pos);
  };
  const togglePlay = () => {
    if (!playing && seek === null) setSeek(0);
    setPlaying((v) => !v);
  };
  const lanes = [
    { id: null, title: 'Mission', simulated: false },
    ...record.tasks.map((t) => ({ id: t.id, title: t.title, simulated: t.simulated })),
  ];
  const taskTitle = (id: string | null) => record.tasks.find((t) => t.id === id)?.title ?? null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h2 className="headline text-[22px] font-semibold leading-tight text-fg">{record.mission.title}</h2>
          <p className="text-[13px] text-fg-subtle">
            {timeline.events.length} recorded moments over {elapsed((record.events.at(-1)?.at ?? 0) - (record.events[0]?.at ?? 0))}.
            {timeline.shortened && ' Long waits are shortened.'}
          </p>
        </div>
        <Button
          icon={<FileText className="h-4 w-4" />}
          onClick={() => void openEvidenceReport(missionId).catch((err: Error) => setError(err.message))}
        >
          Evidence report
        </Button>
      </div>

      {error && (
        <p role="alert" className="text-[13px] text-bad">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          icon={playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          onClick={togglePlay}
        >
          {playing ? 'Pause' : 'Play'}
        </Button>
        <IconButton label="Previous moment" disabled={currentIndex <= 0} onClick={() => jump(currentIndex - 1)}>
          <SkipBack className="h-4 w-4" />
        </IconButton>
        <IconButton
          label="Next moment"
          disabled={currentIndex >= timeline.events.length - 1}
          onClick={() => jump(currentIndex + 1)}
        >
          <SkipForward className="h-4 w-4" />
        </IconButton>
        <div role="group" aria-label="Playback speed" className="ml-1 flex">
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={speed === s}
              onClick={() => setSpeed(s)}
              className={cx(
                'h-8 px-2.5 text-[13px] tabular-nums',
                speed === s ? 'font-semibold text-fg underline underline-offset-4' : 'text-fg-subtle hover:text-fg',
              )}
            >
              {s}x
            </button>
          ))}
        </div>
        <span className="ml-auto mono text-[13px] tabular-nums text-fg-subtle">
          {elapsed((current?.at ?? 0) - (record.events[0]?.at ?? 0))}
        </span>
      </div>

      <div className="grid grid-cols-1 border-y border-line-strong sm:grid-cols-[minmax(180px,240px)_1fr]">
        {lanes.map((lane) => {
          const state = lane.id ? laneStateAt(timeline.events, lane.id, pos) : null;
          return (
            <React.Fragment key={lane.id ?? 'mission'}>
              <div className="min-w-0 border-line pt-2.5 sm:border-b sm:py-2.5 sm:pr-4">
                <div className="truncate text-[13px] font-medium text-fg" title={lane.title}>
                  {lane.title}
                </div>
                <div className={cx('text-[12px]', state ? TEXT[state.outcome] : 'text-fg-subtle')}>
                  {state ? state.label : 'Plan, conflicts and messages'}
                  {lane.simulated && <span className="text-fg-faint"> (simulated)</span>}
                </div>
              </div>
              <div className="relative mx-2 h-11 border-b border-line sm:h-auto sm:min-h-[54px]">
                {timeline.runs
                  .filter((run) => run.taskId === lane.id && run.from <= pos)
                  .map((run) => (
                    <div
                      key={run.id}
                      aria-hidden="true"
                      className="absolute top-1/2 h-2 -translate-y-1/2 rounded-full bg-run/25"
                      style={{ left: pct(run.from), width: pct(Math.min(run.to, pos) - run.from) }}
                    />
                  ))}
                {timeline.events.map((e, i) =>
                  e.taskId === lane.id ? (
                    <button
                      key={e.id}
                      type="button"
                      tabIndex={-1}
                      aria-hidden="true"
                      title={e.title}
                      onClick={() => jump(i)}
                      className="absolute top-1/2 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center"
                      style={{ left: pct(e.pos) }}
                    >
                      <span
                        className={cx(
                          'block transition-transform motion-reduce:transition-none',
                          e.actorKind === 'human' ? 'h-3 w-3 rotate-45' : 'h-2.5 w-2.5 rounded-full',
                          e.pos <= pos ? FILL[e.outcome] : 'bg-line-strong',
                          i === currentIndex && 'scale-150',
                        )}
                      />
                    </button>
                  ) : null,
                )}
                <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-px bg-fg" style={{ left: pct(pos) }} />
              </div>
            </React.Fragment>
          );
        })}
        <div className="hidden text-[12px] text-fg-subtle sm:block sm:py-2">Diamonds are human decisions</div>
        <div className="px-0 py-2">
          <input
            type="range"
            aria-label="Position in the mission"
            aria-valuetext={current ? `${current.title}. ${taskTitle(current.taskId) ?? 'Mission'}` : undefined}
            min={0}
            max={timeline.events.length - 1}
            step={1}
            value={Math.max(0, currentIndex)}
            onChange={(e) => jump(Number(e.target.value))}
            className="block w-full accent-brand"
          />
        </div>
      </div>

      <div className="grid gap-8 lg:grid-cols-[1fr_minmax(300px,400px)]">
        {current && (
          <section aria-label="Selected moment" className="min-w-0 space-y-2">
            <p className="text-[13px] text-fg-subtle">
              {new Date(current.at).toLocaleTimeString()} {taskTitle(current.taskId) && `in ${taskTitle(current.taskId)}`}
            </p>
            <h3 className={cx('headline text-[26px] font-semibold leading-tight', current.outcome === 'neutral' ? 'text-fg' : TEXT[current.outcome])}>
              {current.title}
            </h3>
            {current.detail && (
              <p className="max-w-[65ch] whitespace-pre-wrap break-words text-[15px] leading-relaxed text-fg-muted">{current.detail}</p>
            )}
            <p className="text-[13px] text-fg-subtle">
              {current.actorKind === 'human' ? `By ${current.actor}` : `Recorded from ${current.actor}`}
            </p>
            {current.taskId && onOpenTask && (
              <Button size="sm" onClick={() => onOpenTask(current.taskId!)}>
                Open task
              </Button>
            )}
          </section>
        )}
        <ol ref={listRef} aria-label="All moments" className="max-h-[320px] overflow-y-auto border-t border-line">
          {timeline.events.map((e, i) => (
            <li key={e.id}>
              <button
                type="button"
                aria-current={i === currentIndex ? 'step' : undefined}
                onClick={() => jump(i)}
                className={cx(
                  'grid w-full grid-cols-[52px_10px_1fr] items-baseline gap-2 border-b border-line px-1.5 py-2 text-left text-[13px]',
                  i === currentIndex ? 'bg-raised font-medium text-fg' : 'text-fg-muted hover:bg-hover',
                )}
              >
                <span className="mono text-[11px] tabular-nums text-fg-subtle">{elapsed(e.at - record.events[0]!.at)}</span>
                <span className={cx('h-2 w-2 rounded-full', FILL[e.outcome])} />
                <span className="truncate">{e.title}</span>
              </button>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
};
