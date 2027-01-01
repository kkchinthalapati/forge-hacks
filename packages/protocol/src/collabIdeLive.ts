import { COLLAB_EVENT_TYPES, type CollabEvent, type CollabEventReplayResponse } from './collabIde.ts';

/**
 * One authenticated room per socket. Send auth once, including on reconnect.
 * token is the owner or collaboration session token. Never put it in the URL.
 * sinceSeq is exclusive, initially 0 or the last successfully applied sequence
 * for this tenant/room. limit defaults to 100 (1..500). Reject future cursors.
 */
export type CollabLiveClientMessage =
  | { type: 'auth'; token: string; roomId: string; sinceSeq: number; limit?: number }
  | { type: 'replay'; sinceSeq: number; limit?: number }
  | { type: 'ping' };

const errorCodes = ['UNAUTHORIZED', 'FORBIDDEN', 'INVALID_MESSAGE', 'INVALID_CURSOR', 'INTERNAL_ERROR'] as const;
export type CollabLiveErrorCode = typeof errorCodes[number];

/**
 * ready starts the first page automatically. Send ordered event frames, then
 * replay-complete even for an empty page. nextSeq is the last sequence scanned
 * (including permission-filtered events), or the requested cursor if none.
 * After applying the page, persist nextSeq even if no events were visible.
 * If hasMore, wait for replay since nextSeq. Otherwise
 * drain newer events in order and continue live without a subscription gap.
 * latestSeq is informational. Never advance past unapplied events. Ignore
 * seq <= applied cursor. Global allocation means room sequences can have gaps.
 * Check room/tenant before applying. Buffer events invalidate older versions,
 * fetch content via REST (also used for patches, conflicts and presence writes).
 * Errors are terminal. Refresh the snapshot on INVALID_CURSOR.
 */
export type CollabLiveServerMessage =
  | { type: 'ready'; roomId: string; latestSeq: number }
  | { type: 'event'; event: CollabEvent }
  | ({ type: 'replay-complete' } & Omit<CollabEventReplayResponse, 'events'>)
  | { type: 'pong' }
  | { type: 'error'; code: CollabLiveErrorCode; message: string };

type Frame = Record<string, unknown>;
const record = (v: unknown): v is Frame =>
  typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype;
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const counter = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const positive = (v: unknown): v is number => counter(v) && v > 0;
const only = (v: Frame, ...keys: string[]) => Object.keys(v).every(k => k === 'type' || keys.includes(k));

function isClient(v: Frame): v is CollabLiveClientMessage {
  if (v.type === 'ping') return only(v);
  if (!counter(v.sinceSeq) || (v.limit !== undefined && (!positive(v.limit) || v.limit > 500))) return false;
  if (v.type === 'replay') return only(v, 'sinceSeq', 'limit');
  return v.type === 'auth' && only(v, 'token', 'roomId', 'sinceSeq', 'limit') &&
    nonempty(v.token) && nonempty(v.roomId);
}

function isEvent(e: unknown): e is CollabEvent {
  if (!record(e) || !positive(e.seq) || !nonempty(e.id) || !nonempty(e.roomId) ||
      !nonempty(e.tenantId) || !COLLAB_EVENT_TYPES.some(t => t === e.type) ||
      !nonempty(e.actorId) || !nonempty(e.actorName) ||
      (e.actorRole !== 'host' && e.actorRole !== 'editor' && e.actorRole !== 'viewer') ||
      (e.clientEventId !== null && !nonempty(e.clientEventId)) ||
      (e.targetId !== null && !nonempty(e.targetId)) || !counter(e.createdAt) || !record(e.payload)) return false;
  switch (e.type) {
    case 'buffer.patched':
    case 'buffer.merged':
      if (!positive(e.payload.baseVersion)) return false;
      return positive(e.payload.version) && e.payload.version > e.payload.baseVersion &&
        nonempty(e.targetId) && nonempty(e.payload.contentDigest);
    case 'buffer.created':
    case 'buffer.undone':
    case 'buffer.redone':
      return positive(e.payload.version) && nonempty(e.targetId) && nonempty(e.payload.contentDigest);
    default:
      // Event-specific metadata remains opaque, as in REST replay.
      return true;
  }
}

function isServer(v: Frame): v is CollabLiveServerMessage {
  switch (v.type) {
    case 'ready': return only(v, 'roomId', 'latestSeq') && nonempty(v.roomId) && counter(v.latestSeq);
    case 'event': return only(v, 'event') && isEvent(v.event);
    case 'replay-complete':
      return only(v, 'nextSeq', 'latestSeq', 'hasMore') && counter(v.nextSeq) && counter(v.latestSeq) &&
        v.nextSeq <= v.latestSeq && v.hasMore === (v.nextSeq < v.latestSeq);
    case 'pong': return only(v);
    case 'error':
      return only(v, 'code', 'message') && errorCodes.some(code => code === v.code) && nonempty(v.message);
    default: return false;
  }
}

function parse<T extends Frame>(input: unknown, valid: (value: Frame) => value is T): T | null {
  try {
    const value: unknown = typeof input === 'string' ? JSON.parse(input) : input;
    return record(value) && valid(value) ? value : null;
  } catch {
    return null;
  }
}

export function parseCollabLiveClientMessage(input: unknown): CollabLiveClientMessage | null {
  return parse(input, isClient);
}

export function parseCollabLiveServerMessage(input: unknown): CollabLiveServerMessage | null {
  return parse(input, isServer);
}
