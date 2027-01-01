import { describe, expect, it } from 'vitest';
import {
  parseCollabLiveClientMessage as client,
  parseCollabLiveServerMessage as server,
  type CollabEvent,
  type CollabLiveClientMessage,
  type CollabLiveServerMessage,
} from '../src/index.ts';

const event: CollabEvent = {
  seq: 15, id: 'e', roomId: 'room', tenantId: 'local', type: 'buffer.merged',
  actorId: 'm', actorName: 'Ada', actorRole: 'editor', clientEventId: 'c',
  targetId: 'buffer', payload: { filePath: 'a', baseVersion: 2, version: 5, contentDigest: 'digest' },
  createdAt: 123,
};

describe('collaborative IDE wire contract', () => {
  it('round trips reconnect, filtered pagination, duplicates, presence and lifecycle frames', () => {
    const requests: CollabLiveClientMessage[] = [
      { type: 'auth', token: 'session', roomId: 'room', sinceSeq: 0 },
      { type: 'auth', token: 'session', roomId: 'room', sinceSeq: 9, limit: 1 },
      { type: 'replay', sinceSeq: 16, limit: 500 },
      { type: 'ping' },
    ];
    const frames: CollabLiveServerMessage[] = [
      { type: 'ready', roomId: 'room', latestSeq: 20 },
      { type: 'event', event },
      { type: 'event', event },
      { type: 'replay-complete', nextSeq: 16, latestSeq: 20, hasMore: true },
      { type: 'replay-complete', nextSeq: 20, latestSeq: 20, hasMore: false },
      { type: 'event', event: { ...event, seq: 23, type: 'presence.updated', payload: { status: 'idle' } } },
      { type: 'pong' },
      { type: 'error', code: 'FORBIDDEN', message: 'Membership revoked' },
    ];
    for (const request of requests) expect(client(JSON.stringify(request))).toEqual(request);
    for (const frame of frames) expect(server(JSON.stringify(frame))).toEqual(frame);
  });

  it('rejects malformed frames and cross-direction messages without throwing', () => {
    for (const input of ['{', null, 'null', 1, [], {}, { type: 'unknown' }, { type: 'ping', token: 'x' }]) {
      expect(client(input)).toBeNull();
      expect(server(input)).toBeNull();
    }
    expect(server({ type: 'ping' })).toBeNull();
    expect(client({ type: 'pong' })).toBeNull();
    expect(client({ type: 'auth', roomId: 'x', token: ' ', sinceSeq: 0 })).toBeNull();
    expect(server({ type: 'error', code: 'other', message: 'x' })).toBeNull();
    for (const sinceSeq of [-1, 0.1, '0', NaN, Infinity, 2 ** 53, undefined]) {
      expect(client({ type: 'replay', sinceSeq })).toBeNull();
    }
    for (const limit of [0, 501, 1.5, null]) expect(client({ type: 'replay', sinceSeq: 0, limit })).toBeNull();
    for (const nextSeq of [1, 3]) {
      expect(server({ type: 'replay-complete', nextSeq, latestSeq: 2, hasMore: false })).toBeNull();
    }
  });

  it('validates durable event identity, vocabulary and buffer versions', () => {
    for (const invalid of [
      { seq: 0 }, { type: 'other' }, { actorRole: 'owner' }, { actorId: null }, { tenantId: '' },
      { payload: [] }, { targetId: null }, { payload: { ...event.payload, version: 2 } },
      { payload: { ...event.payload, baseVersion: '1' } }, { payload: { ...event.payload, contentDigest: null } },
    ]) expect(server({ type: 'event', event: { ...event, ...invalid } })).toBeNull();
  });
});
