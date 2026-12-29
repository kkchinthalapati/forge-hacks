import type { MissionEvent, MissionEventKind, MissionEventOutcome } from '@forge/protocol';
import { describe, expect, it } from 'vitest';
import { buildTimeline, laneStateAt } from '../src/lib/missionTimeline.ts';

const event = (id: string, at: number, kind: MissionEventKind, outcome: MissionEventOutcome = 'neutral'): MissionEvent => ({
  id,
  at,
  kind,
  taskId: 't1',
  actor: 'a',
  actorKind: 'agent',
  title: id,
  detail: '',
  outcome,
});

describe('mission timeline', () => {
  const timeline = buildTimeline([
    event('s1:start', 0, 'agent-started'),
    event('s1:end', 2_000, 'agent-finished'),
    event('v1', 2_000, 'verification', 'bad'),
    event('s2:start', 3_602_000, 'agent-started'),
    event('v2', 3_604_000, 'verification', 'good'),
  ]);

  it('shortens long waits and separates simultaneous moments', () => {
    expect(timeline.shortened).toBe(true);
    expect(timeline.events.map((e) => e.pos)).toEqual([0, 2_000, 2_350, 8_350, 10_350]);
    expect(timeline.length).toBe(10_350);
  });

  it('draws a finished run to its end and an open one to the edge', () => {
    expect(timeline.runs).toMatchObject([
      { id: 's1', from: 0, to: 2_000, ended: true },
      { id: 's2', from: 8_350, to: 10_350, ended: false },
    ]);
  });

  it('reports what the task was doing at any moment', () => {
    const at = (pos: number) => laneStateAt(timeline.events, 't1', pos).label;
    expect([at(-1), at(0), at(2_000), at(2_400), at(9_000), at(10_350)]).toEqual([
      'Not started',
      'Working',
      'Being checked',
      'Failed checks',
      'Working',
      'Passed checks',
    ]);
  });

  it('copes with an empty mission', () => {
    expect(buildTimeline([])).toMatchObject({ events: [], runs: [], length: 1 });
  });
});
