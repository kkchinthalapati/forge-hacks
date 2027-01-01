import { describe, expect, it } from 'vitest';
import type { CollabPresence } from '../../../packages/protocol/src/collabIde.ts';
import { memberColors, uniquePeople } from '../src/lib/presence.ts';

describe('presence', () => {
  it('gives the first eight people in a room different colours, the same for every viewer', () => {
    const members = Array.from({ length: 8 }, (_, i) => ({ id: `m${i}`, joinedAt: 100 + i }));
    const color = memberColors(members);
    expect(new Set(members.map((m) => color(m.id))).size).toBe(8);
    const shuffled = memberColors([...members].reverse());
    expect(members.map((m) => shuffled(m.id))).toEqual(members.map((m) => color(m.id)));
  });

  it('shows someone with two windows once, where they were last active', () => {
    const at = (memberId: string, clientId: string, updatedAt: number) =>
      ({ memberId, clientId, updatedAt, displayName: memberId }) as CollabPresence;
    expect(uniquePeople([at('omar', 'a', 1), at('hana', 'b', 5), at('omar', 'c', 9)]).map((p) => p.clientId)).toEqual(['b', 'c']);
  });
});
