import type { CollabMember, CollabPresence } from '../../../../packages/protocol/src/collabIde.ts';

/** White text reads on every one of these, and neighbours are easy to tell apart. */
const PEOPLE = ['#1d4ed8', '#c2410c', '#0f766e', '#a21caf', '#be123c', '#4d7c0f', '#6d28d9', '#92400e'];

/** One colour each, by join order, so two people in a room never look the same. */
export function memberColors(members: readonly Pick<CollabMember, 'id' | 'joinedAt'>[]): (memberId: string) => string {
  const order = [...members].sort((a, b) => a.joinedAt - b.joinedAt || a.id.localeCompare(b.id));
  const byId = new Map(order.map((m, i) => [m.id, PEOPLE[i % PEOPLE.length]!]));
  return (memberId) => byId.get(memberId) ?? PEOPLE[0]!;
}

/** One entry per person, from their most recently active window. */
export function uniquePeople(presence: readonly CollabPresence[]): CollabPresence[] {
  const latest = new Map<string, CollabPresence>();
  for (const p of presence) {
    const known = latest.get(p.memberId);
    if (!known || p.updatedAt > known.updatedAt) latest.set(p.memberId, p);
  }
  return [...latest.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}
