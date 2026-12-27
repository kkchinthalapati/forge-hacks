import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { CollabEvent } from '../../../packages/protocol/src/collabIde.ts';
import {
  parseCollabLiveServerMessage,
  type CollabLiveServerMessage,
} from '../../../packages/protocol/src/collabIdeLive.ts';
import {
  COLLAB_WS_CLOSE,
  CollabLiveHub,
  registerCollabIdeLiveRoutes,
  registerCollabIdeRoutes,
} from '../src/collab/collabIdeRoutes.ts';
import { CollabIdeService } from '../src/collab/collabIdeStore.ts';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const OWNER_TOKEN = 'owner-live-ws-secret-token-987654';

interface WsClient {
  ws: WebSocket;
  frames: CollabLiveServerMessage[];
  rawFrames: string[];
  sendJson: (payload: unknown) => void;
  waitFor: (
    predicate: (frame: CollabLiveServerMessage) => boolean,
    timeoutMs?: number,
  ) => Promise<CollabLiveServerMessage>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
  close: () => void;
}

function connectWs(url: string, opts?: { headers?: Record<string, string>; validateSchema?: boolean }): Promise<WsClient> {
  const validateSchema = opts?.validateSchema ?? true;
  return new Promise((resolve, reject) => {
    const ws = opts?.headers ? new WebSocket(url, { headers: opts.headers } as never) : new WebSocket(url);
    const frames: CollabLiveServerMessage[] = [];
    const rawFrames: string[] = [];
    const waiters = new Set<(frame: CollabLiveServerMessage) => void>();
    let closed: { code: number; reason: string } | null = null;
    const closeWaiters = new Set<(info: { code: number; reason: string }) => void>();

    ws.onmessage = (e) => {
      const raw = String(e.data);
      rawFrames.push(raw);
      const parsed = validateSchema
        ? parseCollabLiveServerMessage(raw)
        : (JSON.parse(raw) as CollabLiveServerMessage);
      if (validateSchema && !parsed) {
        throw new Error(`Server frame failed Astra parseCollabLiveServerMessage: ${raw}`);
      }
      const frame = parsed!;
      frames.push(frame);
      for (const w of [...waiters]) w(frame);
    };
    ws.onclose = (e) => {
      closed = { code: e.code, reason: e.reason };
      for (const w of [...closeWaiters]) w(closed);
    };
    ws.onerror = () => {
      // Handled via close event
    };

    const client: WsClient = {
      ws,
      frames,
      rawFrames,
      sendJson: (payload: unknown) => ws.send(JSON.stringify(payload)),
      waitFor(predicate, timeoutMs = 4000) {
        const existing = frames.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            waiters.delete(onFrame);
            rej(new Error(`Timed out waiting for WS frame. Received: ${JSON.stringify(frames)}`));
          }, timeoutMs);
          const onFrame = (frame: CollabLiveServerMessage) => {
            if (predicate(frame)) {
              clearTimeout(timer);
              waiters.delete(onFrame);
              res(frame);
            }
          };
          waiters.add(onFrame);
        });
      },
      waitForClose(timeoutMs = 4000) {
        if (closed) return Promise.resolve(closed);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            closeWaiters.delete(onClose);
            rej(new Error(`Timed out waiting for WS close. ReadyState=${ws.readyState}`));
          }, timeoutMs);
          const onClose = (info: { code: number; reason: string }) => {
            clearTimeout(timer);
            closeWaiters.delete(onClose);
            res(info);
          };
          closeWaiters.add(onClose);
        });
      },
      close: () => {
        try {
          ws.close();
        } catch {}
      },
    };

    const onOpen = () => resolve(client);
    const onEarlyClose = () => resolve(client);
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('close', onEarlyClose, { once: true });
    setTimeout(() => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('close', onEarlyClose);
      reject(new Error('WS connect timeout'));
    }, 4000);
  });
}

function createMockSocket() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sent: CollabLiveServerMessage[] = [];
  let closedInfo: { code?: number; reason?: string } | null = null;
  let shouldThrowOnSend = false;

  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send(data: string) {
      if (shouldThrowOnSend) {
        throw new Error('broken pipe');
      }
      const parsed = parseCollabLiveServerMessage(data);
      if (!parsed) {
        throw new Error(`Invalid server frame: ${data}`);
      }
      sent.push(parsed);
    },
    close(code?: number, reason?: string) {
      if (socket.readyState === 3) return;
      socket.readyState = 3;
      closedInfo = { code, reason };
      for (const fn of listeners.get('close') ?? []) fn(code, reason);
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    sent,
    get closedInfo() {
      return closedInfo;
    },
    setThrowOnSend(val: boolean) {
      shouldThrowOnSend = val;
    },
  };
  return socket;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createLiveHarness(opts?: {
  authTimeoutMs?: number;
  replayPageLimit?: number;
  maxQueuedMessages?: number;
  maxQueuedBytes?: number;
  maxBufferedBytes?: number;
  maxMessageBytes?: number;
  isOriginAllowed?: (origin?: string, host?: string) => boolean;
}) {
  let clock = 1_760_000_000_000;
  const db = new DatabaseSync(':memory:');
  const service = new CollabIdeService(db, { now: () => clock });
  const app: FastifyInstance = Fastify({ logger: false });
  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });
  registerCollabIdeRoutes(app, {
    service,
    now: () => clock,
    resolveOwner: (req) => req.headers.authorization === `Bearer ${OWNER_TOKEN}`,
    live: {
      authTimeoutMs: opts?.authTimeoutMs ?? 500,
      replayPageLimit: opts?.replayPageLimit ?? 50,
      maxQueuedMessages: opts?.maxQueuedMessages ?? 128,
      maxQueuedBytes: opts?.maxQueuedBytes ?? 512 * 1024,
      maxBufferedBytes: opts?.maxBufferedBytes ?? 1024 * 1024,
      maxMessageBytes: opts?.maxMessageBytes ?? 64 * 1024,
      isOriginAllowed: opts?.isOriginAllowed,
      resolveOwnerToken: (token) => token === OWNER_TOKEN,
    },
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const wsBase = address.replace(/^http/, 'ws');

  cleanups.push(async () => {
    await app.close();
    db.close();
  });

  return {
    db,
    service,
    app,
    wsBase,
    advanceTime: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

function createRoomWithMembers(service: CollabIdeService, name = 'Room A', tenantId = 'tenant-a') {
  const created = service.createRoom({
    name,
    tenantId,
    hostUserId: 'host',
    hostDisplayName: 'Host',
  });
  const hostAuth = service.ensureHostAuthForRoom(created.room.id, { userId: 'host', displayName: 'Host' });
  const editorInvite = service.createInvite(hostAuth, created.room.id, { role: 'editor', maxUses: 10 });
  const viewerInvite = service.createInvite(hostAuth, created.room.id, { role: 'viewer', maxUses: 10 });
  const alice = service.acceptInvite({ token: editorInvite.token, displayName: 'Alice', clientId: 'client-a' });
  const bob = service.acceptInvite({ token: viewerInvite.token, displayName: 'Bob', clientId: 'client-b' });
  return {
    room: created.room,
    hostToken: created.sessionToken,
    hostAuth,
    editorInvite,
    viewerInvite,
    alice,
    bob,
  };
}

describe('Collaborative IDE Live WebSocket Transport (Astra contract)', () => {
  it('authenticates via first message for owner and collab tokens, rejects query creds, timeouts, wrong room, future cursor, and bad origin', async () => {
    const h = await createLiveHarness({
      authTimeoutMs: 120,
      isOriginAllowed: (origin) => !origin || origin === 'http://127.0.0.1:5173',
    });
    const roomA = createRoomWithMembers(h.service, 'Alpha', 'tenant-a');
    const roomB = createRoomWithMembers(h.service, 'Beta', 'tenant-b');

    // 1. Reject credentials in URL query parameters
    for (const qp of ['token=secret', 'collabToken=fcs_123', 'sessionToken=fcs_123', 'authorization=Bearer']) {
      const c = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live?${qp}`);
      const closed = await c.waitForClose();
      expect(closed.code).toBe(COLLAB_WS_CLOSE.BAD_REQUEST);
    }

    // 2. Reject auth timeout when no first frame arrives
    const timedOut = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    const timeoutClose = await timedOut.waitForClose();
    expect(timeoutClose.code).toBe(COLLAB_WS_CLOSE.AUTH_TIMEOUT);

    // 3. Reject non-auth first frame
    const nonAuth = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    nonAuth.sendJson({ type: 'ping' });
    const nonAuthErr = await nonAuth.waitFor((f) => f.type === 'error');
    expect(nonAuthErr.type === 'error' && nonAuthErr.code).toBe('UNAUTHORIZED');
    expect((await nonAuth.waitForClose()).code).toBe(COLLAB_WS_CLOSE.BAD_REQUEST);

    // 4. Reject invalid token
    const badTok = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    badTok.sendJson({ type: 'auth', token: 'fcs_invalid_token', roomId: roomA.room.id, sinceSeq: 0 });
    const badTokErr = await badTok.waitFor((f) => f.type === 'error');
    expect(badTokErr.type === 'error' && badTokErr.code).toBe('UNAUTHORIZED');
    expect((await badTok.waitForClose()).code).toBe(COLLAB_WS_CLOSE.FORBIDDEN);

    // 5. Reject auth.roomId mismatch
    const mismatch = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    mismatch.sendJson({ type: 'auth', token: roomA.alice.sessionToken, roomId: roomB.room.id, sinceSeq: 0 });
    const mismatchErr = await mismatch.waitFor((f) => f.type === 'error');
    expect(mismatchErr.type === 'error' && mismatchErr.code).toBe('FORBIDDEN');
    expect((await mismatch.waitForClose()).code).toBe(COLLAB_WS_CLOSE.FORBIDDEN);

    // 6. Reject cross-room token
    const cross = await connectWs(`${h.wsBase}/api/collab/rooms/${roomB.room.id}/live`);
    cross.sendJson({ type: 'auth', token: roomA.alice.sessionToken, roomId: roomB.room.id, sinceSeq: 0 });
    const crossErr = await cross.waitFor((f) => f.type === 'error');
    expect(crossErr.type === 'error' && crossErr.code).toBe('FORBIDDEN');
    expect((await cross.waitForClose()).code).toBe(COLLAB_WS_CLOSE.FORBIDDEN);

    // 7. Reject future cursor (INVALID_CURSOR)
    const future = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    future.sendJson({ type: 'auth', token: OWNER_TOKEN, roomId: roomA.room.id, sinceSeq: 99999 });
    const futureErr = await future.waitFor((f) => f.type === 'error');
    expect(futureErr.type === 'error' && futureErr.code).toBe('INVALID_CURSOR');
    expect((await future.waitForClose()).code).toBe(COLLAB_WS_CLOSE.BAD_REQUEST);

    // 8. Reject expired session token
    const shortInv = h.service.createInvite(roomA.hostAuth, roomA.room.id, { role: 'viewer', ttlMinutes: 10 });
    const shortUser = h.service.acceptInvite({ token: shortInv.token, displayName: 'Shorty', ttlMinutes: 5 });
    h.advanceTime(6 * 60_000);
    const expired = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    expired.sendJson({ type: 'auth', token: shortUser.sessionToken, roomId: roomA.room.id, sinceSeq: 0 });
    expect((await expired.waitForClose()).code).toBe(COLLAB_WS_CLOSE.FORBIDDEN);

    // 9. Reject disallowed Origin
    const badOrigin = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect((await badOrigin.waitForClose()).code).toBe(COLLAB_WS_CLOSE.FORBIDDEN);

    // 10. Owner token succeeds on first frame and emits strict Astra ready + replay-complete
    const owner = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    const latestSeq = h.service.getLatestSeq(roomA.room.id);
    owner.sendJson({ type: 'auth', token: OWNER_TOKEN, roomId: roomA.room.id, sinceSeq: latestSeq });
    const ownerReady = await owner.waitFor((f) => f.type === 'ready');
    expect(ownerReady).toEqual({ type: 'ready', roomId: roomA.room.id, latestSeq });
    const ownerRc = await owner.waitFor((f) => f.type === 'replay-complete');
    expect(ownerRc).toEqual({ type: 'replay-complete', nextSeq: latestSeq, latestSeq, hasMore: false });

    // 11. Collab session token succeeds on first frame + ping/pong
    const alice = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    alice.sendJson({ type: 'auth', token: roomA.alice.sessionToken, roomId: roomA.room.id, sinceSeq: latestSeq });
    await alice.waitFor((f) => f.type === 'replay-complete');
    alice.sendJson({ type: 'ping' });
    const pong = await alice.waitFor((f) => f.type === 'pong');
    expect(pong).toEqual({ type: 'pong' });

    owner.close();
    alice.close();
  });

  it('isolates events per room and never broadcasts collab IDE events over global /ws', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'forge-live-ws-test-'));
    const db = new ForgeDb(':memory:');
    const git = new GitService();
    const sessions = new SessionManager();
    const verifier = new VerificationEngine(git);
    const binDir = ensureForgeShims(dataDir);
    const orch = new OrchestrationService({
      db,
      git,
      sessions,
      verifier,
      binDir,
      apiUrl: 'http://127.0.0.1:0',
      enableSimulator: true,
    });
    const server = await createServer({
      orchestration: orch,
      ownerToken: OWNER_TOKEN,
      clientDistDir: path.join(dataDir, 'nonexistent-dist'),
      port: 0,
    });
    const address = await server.listen({ port: 0, host: '127.0.0.1' });
    const wsBase = address.replace(/^http/, 'ws');

    cleanups.push(async () => {
      await server.close();
      orch.close();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const createRoom = async (name: string) => {
      const res = await server.inject({
        method: 'POST',
        url: '/api/collab/rooms',
        headers: { authorization: `Bearer ${OWNER_TOKEN}` },
        payload: { name },
      });
      expect(res.statusCode).toBe(201);
      return res.json() as { room: { id: string }; sessionToken: string };
    };
    const roomA = await createRoom('Isolation A');
    const roomB = await createRoom('Isolation B');

    const globalWs = await connectWs(`${wsBase}/ws`, { validateSchema: false });
    globalWs.sendJson({ type: 'auth', token: OWNER_TOKEN });
    await globalWs.waitFor((f) => f.type === 'ready');

    const wsA = await connectWs(`${wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    wsA.sendJson({ type: 'auth', token: OWNER_TOKEN, roomId: roomA.room.id, sinceSeq: 0 });
    await wsA.waitFor((f) => f.type === 'replay-complete');

    const wsB = await connectWs(`${wsBase}/api/collab/rooms/${roomB.room.id}/live`);
    wsB.sendJson({ type: 'auth', token: OWNER_TOKEN, roomId: roomB.room.id, sinceSeq: 0 });
    await wsB.waitFor((f) => f.type === 'replay-complete');

    // Create a buffer in Room A
    const bufRes = await server.inject({
      method: 'POST',
      url: `/api/collab/rooms/${roomA.room.id}/buffers`,
      headers: { authorization: `Bearer ${roomA.sessionToken}` },
      payload: { filePath: 'src/a.ts', content: 'export const secretA = "DO_NOT_BROADCAST";', shareConsent: true },
    });
    expect(bufRes.statusCode).toBe(201);

    const evA = await wsA.waitFor((f) => f.type === 'event' && f.event.type === 'buffer.created');
    expect(evA.type).toBe('event');
    if (evA.type === 'event') {
      expect(evA.event.roomId).toBe(roomA.room.id);
      expect(evA.event.payload.content).toBeUndefined();
    }
    expect(JSON.stringify(evA)).not.toContain('DO_NOT_BROADCAST');

    await new Promise((r) => setTimeout(r, 80));
    expect(wsB.frames.filter((f) => f.type === 'event' && f.event.roomId === roomA.room.id)).toHaveLength(0);
    expect(globalWs.rawFrames.some((r) => r.includes('buffer.created'))).toBe(false);

    globalWs.close();
    wsA.close();
    wsB.close();
  });

  it('paginates replay with Astra replay-complete protocol, deduplicates, and transitions gap-free to live', async () => {
    const h = await createLiveHarness({ replayPageLimit: 2 });
    const { room, hostAuth, alice } = createRoomWithMembers(h.service);

    const buf = h.service.createBuffer(hostAuth, room.id, {
      filePath: 'src/order.ts',
      content: 'line 0\n',
      shareConsent: true,
    });
    const seqs: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const patched = h.service.patchBuffer(hostAuth, room.id, buf.id, {
        baseVersion: i,
        operations: [{ kind: 'set-content', content: `line ${i}\n` }],
        summary: `edit ${i}`,
      });
      seqs.push(patched.seq);
    }

    // Reconnect from seqs[0] with limit=2: page 1 (2 events, hasMore=true), page 2 (2 events, hasMore=false)
    const client = await connectWs(`${h.wsBase}/api/collab/rooms/${room.id}/live`);
    client.sendJson({ type: 'auth', token: alice.sessionToken, roomId: room.id, sinceSeq: seqs[0], limit: 2 });

    const rc1 = await client.waitFor((f) => f.type === 'replay-complete');
    expect(rc1.type === 'replay-complete' && rc1.hasMore).toBe(true);
    expect(rc1.type === 'replay-complete' && rc1.nextSeq).toBe(seqs[2]);

    // While paused between page 1 and page 2, append live event 6 -> MUST be buffered, no gap, no dup!
    const midPatch = h.service.patchBuffer(hostAuth, room.id, buf.id, {
      baseVersion: 6,
      operations: [{ kind: 'set-content', content: 'line 6\n' }],
    });

    // Request page 2 with limit=10 -> receives remaining replay + midPatch, transitions to live!
    client.sendJson({ type: 'replay', sinceSeq: seqs[2], limit: 10 });
    const rc2 = await client.waitFor((f) => f.type === 'replay-complete' && !f.hasMore);
    expect(rc2.type === 'replay-complete' && rc2.nextSeq).toBe(midPatch.seq);

    // Live event 7 arrives directly without another replay request
    const livePatch = h.service.patchBuffer(hostAuth, room.id, buf.id, {
      baseVersion: 7,
      operations: [{ kind: 'set-content', content: 'line 7\n' }],
    });
    await client.waitFor((f) => f.type === 'event' && f.event.seq === livePatch.seq);

    const receivedSeqs = client.frames
      .filter((f): f is Extract<CollabLiveServerMessage, { type: 'event' }> => f.type === 'event')
      .map((f) => f.event.seq);
    expect(receivedSeqs).toEqual([...seqs.slice(1), midPatch.seq, livePatch.seq]);

    client.close();

    // Deterministic mid-replay test: events appended immediately after auth, BEFORE setImmediate page 1
    const hub = new CollabLiveHub(h.service, { replayPageLimit: 100 }, h.now);
    const sock = createMockSocket();
    hub.handleConnection(sock, { headers: {}, query: {}, url: `/api/collab/rooms/${room.id}/live` } as never, room.id);
    sock.emit('message', JSON.stringify({ type: 'auth', token: alice.sessionToken, roomId: room.id, sinceSeq: seqs[0], limit: 100 }));

    const mid1 = h.service.patchBuffer(hostAuth, room.id, buf.id, {
      baseVersion: 8,
      operations: [{ kind: 'set-content', content: 'line 8\n' }],
    });
    const mid2 = h.service.patchBuffer(hostAuth, room.id, buf.id, {
      baseVersion: 9,
      operations: [{ kind: 'set-content', content: 'line 9\n' }],
    });

    await new Promise((r) => setTimeout(r, 40));

    const allSeqs = sock.sent
      .filter((f): f is Extract<CollabLiveServerMessage, { type: 'event' }> => f.type === 'event')
      .map((f) => f.event.seq);

    for (let i = 1; i < allSeqs.length; i++) {
      expect(allSeqs[i]!).toBeGreaterThan(allSeqs[i - 1]!);
    }
    expect(allSeqs).toContain(mid1.seq);
    expect(allSeqs).toContain(mid2.seq);
    expect(sock.sent.some((f) => f.type === 'replay-complete' && !f.hasMore)).toBe(true);

    hub.close();
  });

  it('respects shareConsent, hides host-only admin events, isolates other sessions, and never leaks source content', async () => {
    const h = await createLiveHarness();
    const { room, hostAuth, alice, bob } = createRoomWithMembers(h.service);
    const startSeq = h.service.getLatestSeq(room.id);

    const hostWs = await connectWs(`${h.wsBase}/api/collab/rooms/${room.id}/live`);
    hostWs.sendJson({ type: 'auth', token: OWNER_TOKEN, roomId: room.id, sinceSeq: startSeq });
    await hostWs.waitFor((f) => f.type === 'replay-complete');

    const aliceWs = await connectWs(`${h.wsBase}/api/collab/rooms/${room.id}/live`);
    aliceWs.sendJson({ type: 'auth', token: alice.sessionToken, roomId: room.id, sinceSeq: startSeq });
    await aliceWs.waitFor((f) => f.type === 'replay-complete');

    // 1. Unconsented buffer: metadata only, summary stripped, no source content
    const privBuf = h.service.createBuffer(hostAuth, room.id, {
      filePath: 'src/private.ts',
      content: 'export const TOP_SECRET = "never-send";',
      shareConsent: false,
    });
    h.service.patchBuffer(hostAuth, room.id, privBuf.id, {
      baseVersion: 1,
      operations: [{ kind: 'set-content', content: 'export const TOP_SECRET = "v2";' }],
      summary: 'sensitive internal summary',
    });

    const hostBufEvent = await hostWs.waitFor((f) => f.type === 'event' && f.event.type === 'buffer.patched');
    expect(JSON.stringify(hostBufEvent)).not.toContain('TOP_SECRET');

    const aliceBufEvent = await aliceWs.waitFor((f) => f.type === 'event' && f.event.type === 'buffer.patched');
    if (aliceBufEvent.type === 'event') {
      expect(aliceBufEvent.event.payload.consentRequired).toBe(true);
      expect(aliceBufEvent.event.payload.summary).toBeUndefined();
      expect(aliceBufEvent.event.payload.content).toBeUndefined();
    }

    // 2. Unconsented context note & pin withheld from non-host
    const privNote = h.service.createContextNote(hostAuth, room.id, {
      kind: 'note',
      title: 'Private Host Note',
      body: 'Private details',
      shareConsent: false,
    });
    const privPin = h.service.pinFile(hostAuth, room.id, {
      filePath: 'src/private.ts',
      note: 'Private pin',
      shareConsent: false,
    });

    // 3. Host-only invite event withheld from non-host
    const newInv = h.service.createInvite(hostAuth, room.id, { role: 'viewer' });

    // 4. Bob's session revocation withheld from Alice
    h.service.revokeSession(hostAuth, room.id, bob.session.id);

    // 5. Consented context note IS delivered to Alice
    const pubNote = h.service.createContextNote(hostAuth, room.id, {
      kind: 'decision',
      title: 'Public Decision',
      body: 'Shared architecture note',
      shareConsent: true,
    });
    await aliceWs.waitFor((f) => f.type === 'event' && f.event.targetId === pubNote.id);

    const aliceEvents = aliceWs.frames
      .filter((f): f is Extract<CollabLiveServerMessage, { type: 'event' }> => f.type === 'event')
      .map((f) => f.event as CollabEvent);

    expect(aliceEvents.some((e) => e.targetId === privNote.id)).toBe(false);
    expect(aliceEvents.some((e) => e.targetId === privPin.id)).toBe(false);
    expect(aliceEvents.some((e) => e.targetId === newInv.invite.id)).toBe(false);
    expect(aliceEvents.some((e) => e.type === 'session.revoked' && e.targetId === bob.session.id)).toBe(false);

    // Delete unconsented note & pin — still withheld from Alice
    h.service.deleteContextNote(hostAuth, room.id, privNote.id);
    h.service.deletePinnedFile(hostAuth, room.id, privPin.id);
    await hostWs.waitFor((f) => f.type === 'event' && f.event.type === 'context.pin_deleted');
    await new Promise((r) => setTimeout(r, 40));

    expect(
      aliceWs.frames.some(
        (f) =>
          f.type === 'event' &&
          (f.event.type === 'context.note_deleted' || f.event.type === 'context.pin_deleted'),
      ),
    ).toBe(false);

    hostWs.close();
    aliceWs.close();
  });

  it('disconnects revoked sessions, removed members, revoked invites, and closed rooms immediately', async () => {
    const h = await createLiveHarness();
    const roomA = createRoomWithMembers(h.service, 'Revoke Room');
    const roomB = createRoomWithMembers(h.service, 'Other Room', 'tenant-b');

    const latestA = h.service.getLatestSeq(roomA.room.id);
    const latestB = h.service.getLatestSeq(roomB.room.id);

    const hostA = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    hostA.sendJson({ type: 'auth', token: OWNER_TOKEN, roomId: roomA.room.id, sinceSeq: latestA });
    await hostA.waitFor((f) => f.type === 'ready');

    const aliceWs = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    aliceWs.sendJson({ type: 'auth', token: roomA.alice.sessionToken, roomId: roomA.room.id, sinceSeq: latestA });
    await aliceWs.waitFor((f) => f.type === 'ready');

    const bobWs = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    bobWs.sendJson({ type: 'auth', token: roomA.bob.sessionToken, roomId: roomA.room.id, sinceSeq: latestA });
    await bobWs.waitFor((f) => f.type === 'ready');

    const roomBHost = await connectWs(`${h.wsBase}/api/collab/rooms/${roomB.room.id}/live`);
    roomBHost.sendJson({ type: 'auth', token: OWNER_TOKEN, roomId: roomB.room.id, sinceSeq: latestB });
    await roomBHost.waitFor((f) => f.type === 'ready');

    // 1. Revoke Alice's session -> Alice disconnected with 4003, Host & Bob stay open
    h.service.revokeSession(roomA.hostAuth, roomA.room.id, roomA.alice.session.id);
    expect((await aliceWs.waitForClose()).code).toBe(COLLAB_WS_CLOSE.FORBIDDEN);
    expect(hostA.ws.readyState).toBe(1);
    expect(bobWs.ws.readyState).toBe(1);

    // 2. Remove Bob -> Bob disconnected with 4003
    h.service.removeMember(roomA.hostAuth, roomA.room.id, roomA.bob.member.id);
    expect((await bobWs.waitForClose()).code).toBe(COLLAB_WS_CLOSE.FORBIDDEN);

    // 3. Revoke invite with linked session -> linked client disconnected with 4003
    const tempInv = h.service.createInvite(roomA.hostAuth, roomA.room.id, { role: 'viewer' });
    const tempUser = h.service.acceptInvite({ token: tempInv.token, displayName: 'Temp' });
    const tempWs = await connectWs(`${h.wsBase}/api/collab/rooms/${roomA.room.id}/live`);
    tempWs.sendJson({
      type: 'auth',
      token: tempUser.sessionToken,
      roomId: roomA.room.id,
      sinceSeq: h.service.getLatestSeq(roomA.room.id),
    });
    await tempWs.waitFor((f) => f.type === 'ready');

    h.service.revokeInvite(roomA.hostAuth, roomA.room.id, tempInv.invite.id, true);
    expect((await tempWs.waitForClose()).code).toBe(COLLAB_WS_CLOSE.FORBIDDEN);

    // 4. Close Room A -> Room A host disconnected with 4004, Room B unaffected
    h.service.notifyRoomClosed(roomA.room.id, 'Archived');
    expect((await hostA.waitForClose()).code).toBe(COLLAB_WS_CLOSE.ROOM_CLOSED);
    expect(roomBHost.ws.readyState).toBe(1);

    roomBHost.close();
  });

  it('enforces terminal errors on malformed/oversized frames, isolates broken clients, drops slow consumers, and aborts disconnects during replay', async () => {
    const h = await createLiveHarness({ maxMessageBytes: 1024 });
    const { room, hostAuth, alice, bob } = createRoomWithMembers(h.service);
    const latestSeq = h.service.getLatestSeq(room.id);

    // 1. Malformed JSON terminates with INVALID_MESSAGE (per Astra's contract: errors are terminal)
    const badJson = await connectWs(`${h.wsBase}/api/collab/rooms/${room.id}/live`);
    badJson.sendJson({ type: 'auth', token: alice.sessionToken, roomId: room.id, sinceSeq: latestSeq });
    await badJson.waitFor((f) => f.type === 'replay-complete');
    badJson.ws.send('{not-json');
    const err1 = await badJson.waitFor((f) => f.type === 'error');
    expect(err1.type === 'error' && err1.code).toBe('INVALID_MESSAGE');
    expect((await badJson.waitForClose()).code).toBe(COLLAB_WS_CLOSE.BAD_REQUEST);

    // 2. Oversized message closes with 1009
    const big = await connectWs(`${h.wsBase}/api/collab/rooms/${room.id}/live`);
    big.sendJson({ type: 'auth', token: alice.sessionToken, roomId: room.id, sinceSeq: latestSeq });
    await big.waitFor((f) => f.type === 'replay-complete');
    big.ws.send('x'.repeat(2048));
    expect((await big.waitForClose()).code).toBe(COLLAB_WS_CLOSE.TOO_LARGE);

    // 3. Broken client isolation + slow consumer queue bound + disconnect during replay
    const hub = new CollabLiveHub(h.service, { maxQueuedMessages: 2, replayPageLimit: 1 }, h.now);

    const brokenSock = createMockSocket();
    const healthySock = createMockSocket();
    const slowSock = createMockSocket();
    const replayDropSock = createMockSocket();

    const fakeReq = { headers: {}, query: {}, url: `/api/collab/rooms/${room.id}/live` } as never;
    hub.handleConnection(brokenSock, fakeReq, room.id);
    hub.handleConnection(healthySock, fakeReq, room.id);
    hub.handleConnection(slowSock, fakeReq, room.id);
    hub.handleConnection(replayDropSock, fakeReq, room.id);

    brokenSock.emit('message', JSON.stringify({ type: 'auth', token: alice.sessionToken, roomId: room.id, sinceSeq: latestSeq }));
    healthySock.emit('message', JSON.stringify({ type: 'auth', token: bob.sessionToken, roomId: room.id, sinceSeq: latestSeq }));
    slowSock.emit('message', JSON.stringify({ type: 'auth', token: alice.sessionToken, roomId: room.id, sinceSeq: 0, limit: 1 }));
    replayDropSock.emit('message', JSON.stringify({ type: 'auth', token: bob.sessionToken, roomId: room.id, sinceSeq: 0, limit: 1 }));

    // Let initial empty replay-complete run for brokenSock/healthySock so they transition to live,
    // while slowSock stays in 'replaying' (hasMore=true, limit=1).
    await new Promise((r) => setTimeout(r, 25));

    brokenSock.setThrowOnSend(true);
    replayDropSock.close(1000, 'client left');

    for (let i = 1; i <= 4; i++) {
      h.service.createContextNote(hostAuth, room.id, {
        kind: 'note',
        title: `Burst ${i}`,
        body: 'ok',
        shareConsent: true,
      });
    }

    await new Promise((r) => setTimeout(r, 25));

    expect(brokenSock.readyState).toBe(3);
    expect(slowSock.closedInfo?.code).toBe(COLLAB_WS_CLOSE.SLOW_CONSUMER);
    expect(replayDropSock.readyState).toBe(3);

    const healthyBurstTitles = healthySock.sent
      .filter((f): f is Extract<CollabLiveServerMessage, { type: 'event' }> => f.type === 'event' && f.event.type === 'context.note_created')
      .map((f) => f.event.payload.title);
    expect(healthyBurstTitles).toEqual(['Burst 1', 'Burst 2', 'Burst 3', 'Burst 4']);

    hub.close();
  });

  it('cleans up subscriptions and closes sockets cleanly on hub shutdown', async () => {
    const db = new DatabaseSync(':memory:');
    const service = new CollabIdeService(db);
    const app = Fastify({ logger: false });
    await app.register(fastifyWebsocket);
    const hub = registerCollabIdeLiveRoutes(app, {
      service,
      live: { resolveOwnerToken: (t) => t === OWNER_TOKEN },
    });
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    const { room } = createRoomWithMembers(service);
    const latestSeq = service.getLatestSeq(room.id);

    const c = await connectWs(`${addr.replace(/^http/, 'ws')}/api/collab/rooms/${room.id}/live`);
    c.sendJson({ type: 'auth', token: OWNER_TOKEN, roomId: room.id, sinceSeq: latestSeq });
    await c.waitFor((f) => f.type === 'ready');
    expect(hub.getConnectionCount(room.id)).toBe(1);

    hub.close();
    const closeInfo = await c.waitForClose();
    expect(closeInfo.code).toBe(COLLAB_WS_CLOSE.GOING_AWAY);
    expect(hub.getConnectionCount()).toBe(0);

    await app.close();
    db.close();
  });
});
