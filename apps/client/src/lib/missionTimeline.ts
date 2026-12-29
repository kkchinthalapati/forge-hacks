import type { MissionEvent } from '@forge/protocol';

/** Waits longer than this are drawn at this length, so an hour at lunch does not hide the work. */
const LONGEST_GAP_MS = 6_000;
/** Keeps moments recorded in the same instant apart on screen. */
const SHORTEST_GAP_MS = 350;

export interface PlacedEvent extends MissionEvent {
  /** Position in compressed time, in ms from the start. */
  pos: number;
}

export interface AgentRun {
  id: string;
  taskId: string | null;
  from: number;
  to: number;
  ended: boolean;
}

export interface Timeline {
  events: PlacedEvent[];
  runs: AgentRun[];
  length: number;
  shortened: boolean;
}

export function buildTimeline(events: readonly MissionEvent[]): Timeline {
  let pos = 0;
  let shortened = false;
  const placed = events.map((event, i): PlacedEvent => {
    if (i > 0) {
      const gap = event.at - events[i - 1]!.at;
      if (gap > LONGEST_GAP_MS) shortened = true;
      pos += Math.min(LONGEST_GAP_MS, Math.max(SHORTEST_GAP_MS, gap));
    }
    return { ...event, pos };
  });
  const runs = placed
    .filter((e) => e.kind === 'agent-started')
    .map((start): AgentRun => {
      const id = start.id.replace(/:start$/, '');
      const end = placed.find((e) => e.id === `${id}:end`);
      return { id, taskId: start.taskId, from: start.pos, to: end?.pos ?? pos, ended: Boolean(end) };
    });
  return { events: placed, runs, length: Math.max(pos, 1), shortened };
}

export interface LaneState {
  label: string;
  outcome: MissionEvent['outcome'];
}

/** What a task was doing at a given moment. */
export function laneStateAt(events: readonly PlacedEvent[], taskId: string, pos: number): LaneState {
  let state: LaneState = { label: 'Not started', outcome: 'neutral' };
  for (const e of events) {
    if (e.pos > pos) break;
    if (e.taskId !== taskId) continue;
    switch (e.kind) {
      case 'agent-started':
        state = { label: 'Working', outcome: 'running' };
        break;
      case 'approval-requested':
        state = { label: 'Waiting for a person', outcome: 'waiting' };
        break;
      case 'approval-decided':
        state = e.outcome === 'good' ? { label: 'Working', outcome: 'running' } : { label: 'Request denied', outcome: 'bad' };
        break;
      case 'agent-finished':
        state = e.outcome === 'bad' ? { label: 'Stopped with an error', outcome: 'bad' } : { label: 'Being checked', outcome: 'running' };
        break;
      case 'verification':
        state =
          e.outcome === 'good'
            ? { label: 'Passed checks', outcome: 'good' }
            : e.outcome === 'bad'
              ? { label: 'Failed checks', outcome: 'bad' }
              : { label: 'Needs sign-off', outcome: 'waiting' };
        break;
      case 'signed-off':
        state = { label: 'Signed off', outcome: 'good' };
        break;
      case 'merged':
        state = { label: 'Merged', outcome: 'good' };
        break;
      default:
        break;
    }
  }
  return state;
}
