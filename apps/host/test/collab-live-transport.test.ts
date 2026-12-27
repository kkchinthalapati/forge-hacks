/**
 * Independent adversarial QA for the live multiplayer transport.
 *
 * Nothing here is mocked: every test drives the production `createServer()` over a real TCP port,
 * a real file-backed SQLite database, and real WebSockets. Server frames are validated with the
 * shared contract parser (`parseCollabLiveServerMessage`), so a frame the shipped client would
 * discard counts as a failure.
 *
 * A failing test here is a finding about the product. Do not loosen it to make it green.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type {
  AcceptCollabInviteResponse,
  CollabBuffer,
  CollabComment,
  CollabEvent,
  CollabEventReplayResponse,
  CollabInviteCreated,
  CollabLiveServerMessage,
  CollabPatchResult,
  CollabPresence,
  CollabRoom,
} from '@forge/protocol';
import { parseCollabLiveServerMessage } from '../../../packages/protocol/src/collabIdeLive.ts';
import { RoomManager } from '../src/collab/index.ts';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const OWNER = 'owner-live-transport-qa-token-123456';

// ---- Real host ----

interface Host {
  port: number;
  db: ForgeDb;
  stop: () => Promise<void>;
}

async function startHost(dataDir: string): Promise<Host> {
  const db = new ForgeDb(path.join(dataDir, 'forge.db'));
  const git = new GitService();
  const orchestration = new OrchestrationService({
    db,
    git,
    sessions: new SessionManager(),
    verifier: new VerificationEngine(git),
    binDir: ensureForgeShims(dataDir),
    apiUrl: 'http://127.0.0.1:0',
    enableSimulator: true,
  });
  const roomManager = new RoomManager({ db, port: 4317, roomCode: 'QALIVE' });
  const server = await createServer({
    orchestration,
    ownerToken: OWNER,
    clientDistDir: path.join(dataDir, 'no-dist'),
    port: 4317,
    roomManager,
  });
  await server.listen({ host: '127.0.0.1', port: 0 });
  return {
    port: (server.server.address() as { port: number }).port,
    db,
    stop: async () => {
      await server.close();
      roomManager.close();
      orchestration.close();
      db.close();
    },
  };
}

let dataDir: string;
let host: Host;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'forge-live-qa-'));
  host = await startHost(dataDir);
});

afterAll(async () => {
  await host.stop();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ---- REST helpers ----

interface ApiResult<T> {
  status: number;
  body: T;
}

async function api<T = Record<string, unknown>>(
  token: string | null,
  method: string,
  url: string,
  body?: unknown,
): Promise<ApiResult<T>> {
  const res = await fetch(`http://127.0.0.1:${host.port}/api/collab${url}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

async function must<T>(p: Promise<ApiResult<T>>): Promise<T> {
  const r = await p;
  if (r.status >= 300) throw new Error(`setup request failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

interface TestRoom {
  id: string;
  hostToken: string;
}

async function newRoom(name = 'QA'): Promise<TestRoom> {
  const r = await must(api<{ room: CollabRoom; sessionToken: string }>(OWNER, 'POST', '/rooms', { name }));
  return { id: r.room.id, hostToken: r.sessionToken };
}

const invite = (room: TestRoom, opts: Record<string, unknown> = {}) =>
  must(api<CollabInviteCreated>(room.hostToken, 'POST', `/rooms/${room.id}/invites`, { role: 'editor', ...opts }));

async function join(room: TestRoom, displayName: string, role: 'editor' | 'viewer' = 'editor') {
  const inv = await invite(room, { role });
  return must(api<AcceptCollabInviteResponse>(null, 'POST', '/invites/accept', { token: inv.token, displayName }));
}

const TEN_LINES = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');

const newBuffer = (room: TestRoom, filePath = 'src/a.ts', shareConsent = true, content = TEN_LINES) =>
  must(api<CollabBuffer>(room.hostToken, 'POST', `/rooms/${room.id}/buffers`, { filePath, content, shareConsent }));

const patchLine = (
  token: string,
  room: TestRoom,
  bufferId: string,
  baseVersion: number,
  line: number,
  text: string,
  extra: Record<string, unknown> = {},
) =>
  api<CollabPatchResult & { code?: string }>(token, 'POST', `/rooms/${room.id}/buffers/${bufferId}/patch`, {
    baseVersion,
    operations: [{ kind: 'replace-lines', startLine: line, endLine: line, lines: [text] }],
    ...extra,
  });

const getBuffer = (token: string, room: TestRoom, id: string) =>
  must(api<CollabBuffer>(token, 'GET', `/rooms/${room.id}/buffers/${id}`));

const setPresence = (token: string, room: TestRoom, body: Record<string, unknown> = {}) =>
  api<CollabPresence>(token, 'POST', `/rooms/${room.id}/presence`, { status: 'active', ...body });

/** Ground truth straight from SQLite, independent of any server read path. */
const storedSeqs = (roomId: string, since = 0): number[] =>
  (
    host.db
      .rawDb()
      .prepare('SELECT seq FROM collab_ide_events WHERE room_id = ? AND seq > ? ORDER BY seq')
      .all(roomId, since) as Array<{ seq: number }>
  ).map((r) => Number(r.seq));

const latestSeq = (roomId: string): number => storedSeqs(roomId).at(-1) ?? 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string | (() => string), timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${typeof what === 'string' ? what : what()}`);
    await sleep(5);
  }
}

// ---- Contract-following live client ----

const openClients = new Set<LiveClient>();

class LiveClient {
  readonly ws: WebSocket;
  readonly frames: CollabLiveServerMessage[] = [];
  /** Frames the shared parser rejects; the shipped client would drop these. */
  readonly nonConforming: string[] = [];
  readonly rawText: string[] = [];
  /** Every event frame exactly as delivered, before cursor de-duplication. */
  readonly delivered: CollabEvent[] = [];
  closed: { code: number; reason: string } | null = null;
  cursor: number;
  caughtUp = false;
  pages = 0;

  private readonly auth: Record<string, unknown> | string | null;
  private readonly limit?: number;

  constructor(roomId: string, auth: Record<string, unknown> | string | null, limit?: number, query = '') {
    this.auth = auth;
    this.limit = limit;
    this.cursor = typeof auth === 'object' && auth ? Number(auth.sinceSeq ?? 0) : 0;
    this.ws = new WebSocket(`ws://127.0.0.1:${host.port}/api/collab/rooms/${roomId}/live${query}`);
    openClients.add(this);
    this.ws.onopen = () => {
      if (this.auth !== null) this.ws.send(typeof this.auth === 'string' ? this.auth : JSON.stringify(this.auth));
    };
    this.ws.onclose = (e) => {
      this.closed = { code: e.code, reason: e.reason };
    };
    this.ws.onmessage = (e) => this.onFrame(String(e.data));
  }

  private onFrame(text: string): void {
    this.rawText.push(text);
    const frame = parseCollabLiveServerMessage(text);
    if (!frame) {
      this.nonConforming.push(text.slice(0, 300));
      return;
    }
    this.frames.push(frame);
    if (frame.type === 'event') {
      this.delivered.push(frame.event);
      this.cursor = Math.max(this.cursor, frame.event.seq);
    } else if (frame.type === 'replay-complete') {
      this.pages += 1;
      this.cursor = Math.max(this.cursor, frame.nextSeq);
      if (!frame.hasMore) this.caughtUp = true;
      else if (this.pages < 500) this.send({ type: 'replay', sinceSeq: frame.nextSeq, ...(this.limit ? { limit: this.limit } : {}) });
    }
  }

  send(msg: unknown): void {
    this.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  get seqs(): number[] {
    return this.delivered.map((e) => e.seq);
  }

  get error() {
    return this.frames.find((f) => f.type === 'error') ?? null;
  }

  describe(): string {
    return JSON.stringify({
      closed: this.closed,
      frames: this.frames.map((f) => f.type).slice(-6),
      pages: this.pages,
      nonConforming: this.nonConforming.slice(0, 3),
    });
  }

  async ready(timeoutMs = 4000): Promise<this> {
    try {
      await until(() => this.caughtUp || this.closed !== null || this.nonConforming.length > 0, 'replay-complete', timeoutMs);
    } catch {
      throw new Error(`Client never caught up: ${this.describe()}`);
    }
    if (this.nonConforming.length > 0) throw new Error(`Server sent off-contract frames: ${this.describe()}`);
    if (!this.caughtUp) throw new Error(`Socket closed before catch-up: ${this.describe()}`);
    return this;
  }

  async sees(seq: number, timeoutMs = 4000): Promise<void> {
    await until(() => this.seqs.includes(seq) || this.closed !== null, () => `event ${seq}; ${this.describe()}`, timeoutMs);
    if (!this.seqs.includes(seq)) throw new Error(`Closed before event ${seq}: ${this.describe()}`);
  }

  async closes(timeoutMs = 4000): Promise<{ code: number; reason: string }> {
    await until(() => this.closed !== null || this.nonConforming.length > 0, () => `socket close; ${this.describe()}`, timeoutMs);
    if (!this.closed) throw new Error(`Server sent off-contract frames: ${this.describe()}`);
    return this.closed;
  }
}

function connect(room: TestRoom, token: string, sinceSeq = 0, limit?: number): LiveClient {
  return new LiveClient(room.id, { type: 'auth', token, roomId: room.id, sinceSeq, ...(limit ? { limit } : {}) }, limit);
}

afterEach(() => {
  for (const c of openClients) c.ws.close();
  openClients.clear();
});

function expectStrictlyIncreasing(seqs: number[]): void {
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i]! <= seqs[i - 1]!) throw new Error(`Out of order or duplicate: ${seqs[i - 1]} then ${seqs[i]}`);
  }
}

// ---- Raw TCP WebSocket, so a test can set headers, stop reading, or drop the connection abruptly ----

function rawUpgrade(roomId: string, headers: Record<string, string> = {}): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: host.port,
      path: `/api/collab/rooms/${roomId}/live`,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
        ...headers,
      },
    });
    req.on('upgrade', (_res, socket, head) => {
      socket.on('error', () => {});
      if (head.length) socket.unshift(head);
      resolve(socket as Socket);
    });
    req.on('response', (res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
    req.on('error', reject);
    req.end();
  });
}

function maskedFrame(payload: string | Buffer, opcode = 1): Buffer {
  const data = Buffer.from(payload);
  const mask = randomBytes(4);
  const head =
    data.length < 126
      ? Buffer.from([0x80 | opcode, 0x80 | data.length])
      : Buffer.from([0x80 | opcode, 0x80 | 126, data.length >> 8, data.length & 0xff]);
  return Buffer.concat([head, mask, data.map((b, i) => b ^ mask[i % 4]!)]);
}

// =====================================================================================

describe('0. wire contract', () => {
  it('speaks the shared contract: ready, ordered events, replay-complete, pong', async () => {
    const room = await newRoom();
    const c = await connect(room, room.hostToken).ready();
    c.send({ type: 'ping' });
    await until(() => c.frames.some((f) => f.type === 'pong'), () => `pong; ${c.describe()}`);
    expect(c.nonConforming).toEqual([]);
    expect(c.frames[0]!.type).toBe('ready');
    expect(c.seqs).toEqual(storedSeqs(room.id));
  });

  it('rejects a cursor from the future with INVALID_CURSOR and closes', async () => {
    const room = await newRoom();
    const c = connect(room, room.hostToken, latestSeq(room.id) + 10_000);
    await c.closes();
    expect(c.error).toMatchObject({ code: 'INVALID_CURSOR' });
  });
});

describe('1. room security', () => {
  it('isolates rooms: a member of A cannot open, read, or overhear B', async () => {
    const [a, b] = [await newRoom('A'), await newRoom('B')];
    const alice = await join(a, 'Alice');
    const bufB = await newBuffer(b, 'src/secret.ts', true, 'TOP-SECRET-B');
    const aliceLive = await connect(a, alice.sessionToken).ready();

    const intruder = connect(b, alice.sessionToken);
    await intruder.closes();
    expect(intruder.delivered).toEqual([]);
    expect(intruder.frames.some((f) => f.type === 'ready')).toBe(false);

    for (const p of ['snapshot', 'events', 'buffers', `buffers/${bufB.id}`, 'presence', 'comments', 'members', 'audit']) {
      expect((await api(alice.sessionToken, 'GET', `/rooms/${b.id}/${p}`)).status, p).toBe(403);
    }

    expect((await patchLine(b.hostToken, b, bufB.id, 1, 1, 'edited in B')).status).toBe(200);
    await must(setPresence(a.hostToken, a));
    await aliceLive.sees(latestSeq(a.id));
    expect(aliceLive.delivered.every((e) => e.roomId === a.id)).toBe(true);
  });

  it('rejects an auth frame whose roomId disagrees with the socket URL', async () => {
    const [a, b] = [await newRoom('A'), await newRoom('B')];
    const c = new LiveClient(a.id, { type: 'auth', token: a.hostToken, roomId: b.id, sinceSeq: 0 });
    await c.closes();
    expect(c.delivered).toEqual([]);
  });

  it('rejects garbage tokens, no-auth first frames, and credentials in the URL', async () => {
    const room = await newRoom();
    const attempts = [
      new LiveClient(room.id, { type: 'auth', token: 'fcs_not-real', roomId: room.id, sinceSeq: 0 }),
      new LiveClient(room.id, { type: 'replay', sinceSeq: 0 }),
      new LiveClient(room.id, null, undefined, `?token=${encodeURIComponent(room.hostToken)}`),
    ];
    for (const c of attempts) {
      await c.closes();
      expect(c.delivered).toEqual([]);
      expect(c.frames.some((f) => f.type === 'ready')).toBe(false);
    }
    expect(attempts[0]!.error).toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses a cross-origin browser even with a valid token', async () => {
    const room = await newRoom();
    const socket = await rawUpgrade(room.id, { origin: 'https://evil.example' }).catch(() => null);
    if (!socket) return; // refused at the HTTP layer
    let received = '';
    socket.on('data', (d: Buffer) => (received += d.toString('latin1')));
    socket.write(maskedFrame(JSON.stringify({ type: 'auth', token: room.hostToken, roomId: room.id, sinceSeq: 0 })));
    await sleep(300);
    socket.destroy();
    expect(received).not.toContain('"ready"');
    expect(received).not.toContain('room.created');
  });

  it('refuses every viewer write, records nothing, and still streams to the viewer', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    const viewer = await join(room, 'Vic', 'viewer');
    const live = await connect(room, viewer.sessionToken).ready();
    const before = latestSeq(room.id);
    const t = viewer.sessionToken;
    const base = `/rooms/${room.id}`;

    const results = [
      await patchLine(t, room, buf.id, 1, 1, 'nope'),
      await api(t, 'POST', `${base}/buffers`, { filePath: 'src/new.ts', content: 'x' }),
      await api(t, 'POST', `${base}/buffers/${buf.id}/undo`, {}),
      await api(t, 'DELETE', `${base}/buffers/${buf.id}`),
      await api(t, 'PATCH', `${base}/buffers/${buf.id}/consent`, { shareConsent: false }),
      await api(t, 'POST', `${base}/comments`, { filePath: 'src/a.ts', startLine: 1, body: 'hi' }),
      await api(t, 'POST', `${base}/invites`, { role: 'editor' }),
      await api(t, 'PATCH', `${base}/members/${viewer.member.id}`, { role: 'host' }),
    ];
    expect(results.map((r) => r.status)).toEqual(results.map(() => 403));
    expect(latestSeq(room.id)).toBe(before);

    const ok = await must(patchLine(room.hostToken, room, buf.id, 1, 1, 'host edit'));
    await live.sees(ok.seq);
  });

  it('rejects expired, revoked, and exhausted invitations', async () => {
    const room = await newRoom();
    const accept = (token: string) =>
      api<{ code: string }>(null, 'POST', '/invites/accept', { token, displayName: 'Late' });

    const expired = await invite(room);
    host.db.rawDb().prepare('UPDATE collab_ide_invites SET expires_at = ? WHERE id = ?').run(Date.now() - 1, expired.invite.id);
    expect(await accept(expired.token)).toMatchObject({ status: 403, body: { code: 'INVITE_EXPIRED' } });

    const revoked = await invite(room);
    await must(api(room.hostToken, 'POST', `/rooms/${room.id}/invites/${revoked.invite.id}/revoke`, {}));
    expect(await accept(revoked.token)).toMatchObject({ status: 403, body: { code: 'INVITE_REVOKED' } });

    const single = await invite(room, { maxUses: 1 });
    const race = await Promise.all(Array.from({ length: 5 }, () => accept(single.token)));
    expect(race.filter((r) => r.status === 201)).toHaveLength(1);
  });

  it.each(['session', 'member', 'invite'] as const)('cuts off a live socket immediately when its %s is revoked', async (kind) => {
    const room = await newRoom();
    const inv = await invite(room);
    const bob = await must(
      api<AcceptCollabInviteResponse>(null, 'POST', '/invites/accept', { token: inv.token, displayName: 'Bob' }),
    );
    const live = await connect(room, bob.sessionToken).ready();
    const base = `/rooms/${room.id}`;
    if (kind === 'session') await must(api(room.hostToken, 'POST', `${base}/sessions/${bob.session.id}/revoke`, {}));
    if (kind === 'member') await must(api(room.hostToken, 'DELETE', `${base}/members/${bob.member.id}`));
    if (kind === 'invite') await must(api(room.hostToken, 'POST', `${base}/invites/${inv.invite.id}/revoke`, {}));
    const secret = await must(setPresence(room.hostToken, room, { activeFilePath: 'after/revocation.ts' }));
    expect(secret.activeFilePath).toBe('after/revocation.ts');

    await live.closes(1500);
    expect(live.rawText.join('')).not.toContain('after/revocation.ts');
    expect((await api(bob.sessionToken, 'GET', `${base}/snapshot`)).status).toBe(401);
    const again = connect(room, bob.sessionToken);
    await again.closes();
    expect(again.delivered).toEqual([]);
  });

  it('stops delivering to a socket whose session has expired', async () => {
    const room = await newRoom();
    const bob = await join(room, 'Bob');
    const live = await connect(room, bob.sessionToken).ready();
    host.db.rawDb().prepare('UPDATE collab_ide_sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 1, bob.session.id);
    await must(setPresence(room.hostToken, room, { activeFilePath: 'after/expiry.ts' }));
    await live.closes();
    expect(live.rawText.join('')).not.toContain('after/expiry.ts');
  });

  it('lets the owner token go live after the original 12h host session has expired', async () => {
    const room = await newRoom();
    host.db.rawDb().prepare('UPDATE collab_ide_sessions SET expires_at = ? WHERE room_id = ?').run(Date.now() - 1, room.id);
    expect((await api(OWNER, 'GET', `/rooms/${room.id}/snapshot`)).status).toBe(200);
    const live = await connect(room, OWNER).ready();
    const p = await api(OWNER, 'POST', `/rooms/${room.id}/presence`, { status: 'active' });
    expect(p.status).toBe(200);
    await live.sees(latestSeq(room.id));
  });

  it('withholds unconsented source from an editor on REST and live, and blocks edits', async () => {
    const room = await newRoom();
    const editor = await join(room, 'Ed');
    const live = await connect(room, editor.sessionToken).ready();
    const buf = await newBuffer(room, 'src/private.ts', false, 'PRIVATE-SOURCE');
    const edit = await must(patchLine(room.hostToken, room, buf.id, 1, 1, 'PRIVATE-EDIT', { summary: 'PRIVATE-SUMMARY' }));
    await live.sees(edit.seq);

    expect(live.rawText.join('')).not.toMatch(/PRIVATE-(SOURCE|EDIT|SUMMARY)/);
    expect((await getBuffer(editor.sessionToken, room, buf.id)).content).toBe('');
    const snap = await api(editor.sessionToken, 'GET', `/rooms/${room.id}/snapshot`);
    expect(JSON.stringify(snap.body)).not.toMatch(/PRIVATE-(SOURCE|EDIT|SUMMARY)/);
    expect(await patchLine(editor.sessionToken, room, buf.id, 2, 1, 'x')).toMatchObject({
      status: 403,
      body: { code: 'CONSENT_REQUIRED' },
    });
  });

  it('applies the same redaction to REST event replay as to the live socket', async () => {
    const room = await newRoom();
    const viewer = await join(room, 'Vic', 'viewer');
    const buf = await newBuffer(room, 'src/private.ts', false, 'x');
    await must(patchLine(room.hostToken, room, buf.id, 1, 1, 'y', { summary: 'PRIVATE-SUMMARY' }));
    await must(
      api(room.hostToken, 'POST', `/rooms/${room.id}/context/notes`, {
        kind: 'decision',
        title: 'PRIVATE-NOTE',
        body: 'b',
        shareConsent: false,
      }),
    );
    const replay = await must(
      api<CollabEventReplayResponse>(viewer.sessionToken, 'GET', `/rooms/${room.id}/events?sinceSeq=0&limit=500`),
    );
    const leaks: string[] = [];
    if (JSON.stringify(replay).includes('PRIVATE-SUMMARY')) leaks.push('summary of an unconsented buffer');
    if (JSON.stringify(replay).includes('PRIVATE-NOTE')) leaks.push('unconsented note');
    if (replay.events.some((e) => e.type === 'invite.created')) leaks.push('host-only invite events');
    expect(leaks).toEqual([]);
  });

  it('does not persist or broadcast a credential pasted into an edit summary', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    const bob = await join(room, 'Bob');
    const live = await connect(room, bob.sessionToken).ready();
    const secret = ['sk', 'ant', 'api03', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('-');
    const r = await must(patchLine(room.hostToken, room, buf.id, 1, 1, 'v', { summary: `rotate ${secret}` }));
    await live.sees(r.seq);
    expect(live.rawText.join('')).not.toContain(secret);
  });
});

describe('2. collaborative editing', () => {
  it('delivers both editors\' changes to both sockets in one identical, increasing order', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    const [alice, bob] = [await join(room, 'Alice'), await join(room, 'Bob')];
    const start = latestSeq(room.id);
    const a = await connect(room, alice.sessionToken, start).ready();
    const b = await connect(room, bob.sessionToken, start).ready();
    for (let i = 0; i < 5; i++) {
      const v = (await getBuffer(alice.sessionToken, room, buf.id)).version;
      await must(patchLine(alice.sessionToken, room, buf.id, v, 1, `alice ${i}`));
      await must(patchLine(bob.sessionToken, room, buf.id, v + 1, 10, `bob ${i}`));
    }
    const truth = storedSeqs(room.id, start);
    await Promise.all([a.sees(truth.at(-1)!), b.sees(truth.at(-1)!)]);
    expect(a.seqs).toEqual(truth);
    expect(b.seqs).toEqual(truth);
    const final = await getBuffer(bob.sessionToken, room, buf.id);
    expect(final.content.split('\n')[0]).toBe('alice 4');
    expect(final.content.split('\n')[9]).toBe('bob 4');
    expect(final.version).toBe(11);
  });

  it('merges ten simultaneous same-base edits to different lines without losing one', async () => {
    const room = await newRoom();
    const spaced = Array.from({ length: 40 }, (_, i) => `l${i + 1}`).join('\n');
    const buf = await newBuffer(room, 'src/m.ts', true, spaced);
    const [alice, bob] = [await join(room, 'Alice'), await join(room, 'Bob')];
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        patchLine(i % 2 ? alice.sessionToken : bob.sessionToken, room, buf.id, 1, i * 4 + 1, `edit-${i}`),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(results.map(() => 200));
    const final = await getBuffer(room.hostToken, room, buf.id);
    const lines = final.content.split('\n');
    expect(Array.from({ length: 10 }, (_, i) => lines[i * 4])).toEqual(Array.from({ length: 10 }, (_, i) => `edit-${i}`));
    expect(final.version).toBe(11);
  });

  it('surfaces a same-line conflict as 409 with hunks, keeps the winner, and allows a rebase', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    const [alice, bob] = [await join(room, 'Alice'), await join(room, 'Bob')];
    const results = await Promise.all([
      patchLine(alice.sessionToken, room, buf.id, 1, 5, 'ALICE'),
      patchLine(bob.sessionToken, room, buf.id, 1, 5, 'BOB'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.body.status).toBe('conflict');
    expect(loser.body.conflicts.length).toBeGreaterThan(0);
    const winner = results[0]!.status === 200 ? 'ALICE' : 'BOB';
    const mid = await getBuffer(bob.sessionToken, room, buf.id);
    expect(mid.version).toBe(2);
    expect(mid.content.split('\n')[4]).toBe(winner);
    await must(patchLine(bob.sessionToken, room, buf.id, 2, 5, 'RESOLVED'));
    expect((await getBuffer(alice.sessionToken, room, buf.id)).content.split('\n')[4]).toBe('RESOLVED');
  });

  it('applies a retried edit exactly once', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    const bob = await join(room, 'Bob');
    const live = await connect(room, bob.sessionToken, latestSeq(room.id)).ready();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => patchLine(bob.sessionToken, room, buf.id, 1, 1, 'once', { clientEventId: 'retry-1' })),
    );
    expect(results.filter((r) => r.body.status === 'applied')).toHaveLength(1);
    expect(results.filter((r) => r.body.status === 'duplicate')).toHaveLength(5);
    expect((await getBuffer(bob.sessionToken, room, buf.id)).version).toBe(2);
    await live.sees(results[0]!.body.seq);
    await sleep(100);
    expect(live.delivered.filter((e) => e.type === 'buffer.patched')).toHaveLength(1);
  });

  it('does not report another member\'s edit as a duplicate when clientEventIds collide', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    const [alice, bob] = [await join(room, 'Alice'), await join(room, 'Bob')];
    await must(patchLine(alice.sessionToken, room, buf.id, 1, 1, 'ALICE', { clientEventId: 'evt-1' }));
    const r = await patchLine(bob.sessionToken, room, buf.id, 2, 10, 'BOB', { clientEventId: 'evt-1' });
    const saved = (await getBuffer(room.hostToken, room, buf.id)).content.includes('BOB');
    // Either save the edit or refuse it. A 2xx for an edit that was thrown away is silent data loss.
    expect({ reportedOk: r.status < 300, saved }).not.toEqual({ reportedOk: true, saved: false });
  });

  it('leaves no partial state when a write fails', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    await must(patchLine(room.hostToken, room, buf.id, 1, 1, 'x', { clientEventId: 'shared-id' }));
    const res = await api(room.hostToken, 'POST', `/rooms/${room.id}/comments`, {
      filePath: 'src/a.ts',
      startLine: 1,
      body: 'orphan?',
      clientEventId: 'shared-id',
    });
    const comments = await must(api<CollabComment[]>(room.hostToken, 'GET', `/rooms/${room.id}/comments`));
    const stored = comments.some((c) => c.body === 'orphan?');
    expect({ status: res.status < 300 ? 'ok' : 'failed', stored }).toEqual(
      res.status < 300 ? { status: 'ok', stored: true } : { status: 'failed', stored: false },
    );
  });
});

describe('3. presence and comments', () => {
  it('propagates presence, then drops it from the roster once its TTL lapses', async () => {
    const room = await newRoom();
    const bob = await join(room, 'Bob');
    const hostLive = await connect(room, room.hostToken, latestSeq(room.id)).ready();
    await must(
      setPresence(bob.sessionToken, room, { activeFilePath: 'src/a.ts', cursor: { line: 3, column: 7 }, status: 'editing', ttlMs: 1000 }),
    );
    await hostLive.sees(latestSeq(room.id));
    expect(hostLive.delivered.at(-1)).toMatchObject({
      type: 'presence.updated',
      actorId: bob.member.id,
      payload: { activeFilePath: 'src/a.ts', cursor: { line: 3, column: 7 }, status: 'editing' },
    });
    const roster = () => must(api<CollabPresence[]>(room.hostToken, 'GET', `/rooms/${room.id}/presence`));
    expect((await roster()).map((p) => p.memberId)).toContain(bob.member.id);
    await sleep(1100);
    expect((await roster()).map((p) => p.memberId)).not.toContain(bob.member.id);
  });

  it('propagates comment creation, resolution, and staleness to the other participant', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    const [alice, bob] = [await join(room, 'Alice'), await join(room, 'Bob')];
    const live = await connect(room, bob.sessionToken, latestSeq(room.id)).ready();
    const base = `/rooms/${room.id}/comments`;
    const c = await must(api<CollabComment>(alice.sessionToken, 'POST', base, { filePath: 'src/a.ts', startLine: 2, body: 'why?' }));
    await must(patchLine(alice.sessionToken, room, buf.id, 1, 2, 'changed'));
    await must(api(alice.sessionToken, 'PATCH', `${base}/${c.id}`, { status: 'resolved' }));
    await live.sees(latestSeq(room.id));
    expect(live.delivered.filter((e) => e.targetId === c.id).map((e) => e.type)).toEqual([
      'comment.created',
      'comment.stale',
      'comment.updated',
    ]);
    const seen = await must(api<CollabComment[]>(bob.sessionToken, 'GET', base));
    expect(seen.find((x) => x.id === c.id)).toMatchObject({ body: 'why?', status: 'resolved', stale: true });
  });
});

describe('4. reconnection', () => {
  it('replays exactly the missed events, across pages, with no duplicates', async () => {
    const room = await newRoom();
    const bob = await join(room, 'Bob');
    const first = await connect(room, bob.sessionToken).ready();
    const cursor = first.cursor;
    first.ws.close();
    await first.closes();
    for (let i = 0; i < 30; i++) await must(setPresence(room.hostToken, room));
    const second = await connect(room, bob.sessionToken, cursor, 7).ready();
    expect(second.seqs).toEqual(storedSeqs(room.id, cursor));
    expect(second.seqs).toHaveLength(30);
    expect(second.nonConforming).toEqual([]);
  });

  it('has no gap or duplicate at the replay/live seam while writes are in flight', async () => {
    const room = await newRoom();
    for (let i = 0; i < 40; i++) await must(setPresence(room.hostToken, room));
    let writing = true;
    const writers = Array.from({ length: 4 }, async () => {
      while (writing) await must(setPresence(room.hostToken, room));
    });
    const clients: LiveClient[] = [];
    try {
      for (let i = 0; i < 12; i++) {
        clients.push(connect(room, room.hostToken, 0, 5 + i));
        await sleep(25);
      }
      await sleep(300);
    } finally {
      writing = false;
      await Promise.all(writers);
    }
    const truth = storedSeqs(room.id);
    for (const c of clients) {
      await c.sees(truth.at(-1)!, 8000);
      expect(c.seqs).toEqual(truth);
    }
  });

  it('lets a viewer finish catching up when the newest events are hidden from viewers', async () => {
    const room = await newRoom();
    const viewer = await join(room, 'Vic', 'viewer');
    await invite(room); // host-only event is now the newest in the room
    const c = await connect(room, viewer.sessionToken, 0).ready(3000);
    expect(c.pages).toBeLessThan(5);
    expect(c.delivered.some((e) => e.type === 'invite.created')).toBe(false);
    await must(setPresence(room.hostToken, room));
    await c.sees(latestSeq(room.id));
  });

  it('serves a maximum-size replay page without disconnecting the client as slow', async () => {
    const room = await newRoom();
    for (let i = 0; i < 60; i++) {
      await Promise.all(Array.from({ length: 10 }, () => must(setPresence(room.hostToken, room))));
    }
    const c = await connect(room, room.hostToken, 0, 500).ready(8000);
    expect(c.seqs).toEqual(storedSeqs(room.id));
    expect(c.closed).toBeNull();
  });
});

describe('5. persistence', () => {
  it('survives a host restart: sessions, buffer, history, cursor, and sequence all continue', async () => {
    const room = await newRoom();
    const buf = await newBuffer(room);
    const bob = await join(room, 'Bob');
    await must(patchLine(bob.sessionToken, room, buf.id, 1, 1, 'before restart'));
    const before = await connect(room, bob.sessionToken).ready();
    const history = before.delivered.map((e) => ({ seq: e.seq, id: e.id, type: e.type }));

    await host.stop();
    const down = await before.closes();
    expect(down.code).not.toBe(1000);
    host = await startHost(dataDir);

    const full = await connect(room, bob.sessionToken).ready();
    expect(full.delivered.map((e) => ({ seq: e.seq, id: e.id, type: e.type }))).toEqual(history);

    const resumed = await connect(room, bob.sessionToken, before.cursor).ready();
    expect(resumed.delivered).toEqual([]);
    const r = await must(patchLine(bob.sessionToken, room, buf.id, 2, 2, 'after restart'));
    expect(r.seq).toBeGreaterThan(before.cursor);
    await resumed.sees(r.seq);
    expect((await getBuffer(bob.sessionToken, room, buf.id)).content.split('\n').slice(0, 2)).toEqual([
      'before restart',
      'after restart',
    ]);
  });
});

describe('6. load and hostile clients', () => {
  it('delivers a 200-update presence burst in order while participants drop abruptly', async () => {
    const room = await newRoom();
    const [alice, bob] = [await join(room, 'Alice'), await join(room, 'Bob')];
    const start = latestSeq(room.id);
    const observer = await connect(room, room.hostToken, start).ready();
    const droppers = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const s = await rawUpgrade(room.id);
        s.write(maskedFrame(JSON.stringify({ type: 'auth', token: bob.sessionToken, roomId: room.id, sinceSeq: 0 })));
        return s;
      }),
    );
    for (let i = 0; i < 10; i++) {
      await Promise.all(
        Array.from({ length: 20 }, (_, k) =>
          must(setPresence(k % 2 ? alice.sessionToken : bob.sessionToken, room, { cursor: { line: i, column: k } })),
        ),
      );
      droppers[i]?.destroy();
    }
    const truth = storedSeqs(room.id, start);
    expect(truth).toHaveLength(200);
    await observer.sees(truth.at(-1)!);
    expect(observer.seqs).toEqual(truth);
  });

  it('contains malformed clients without disturbing a healthy participant', async () => {
    const room = await newRoom();
    const bob = await join(room, 'Bob');
    const healthy = await connect(room, room.hostToken, latestSeq(room.id)).ready();
    const bad = ['{not json', '[]', 'null', '{"type":"nope"}', '{"type":"replay","sinceSeq":-1}', '{"type":"replay","sinceSeq":"0"}', 'x'.repeat(200_000)];
    for (const payload of bad) {
      const c = await connect(room, bob.sessionToken).ready();
      const already = c.delivered.length;
      c.send(payload);
      await c.closes(); // contract: errors are terminal
      expect(c.delivered.length, payload.slice(0, 40)).toBe(already);
      expect(c.nonConforming, payload.slice(0, 40)).toEqual([]);
    }
    const preAuth = new LiveClient(room.id, '{not json');
    await preAuth.closes();
    await must(setPresence(room.hostToken, room));
    await healthy.sees(latestSeq(room.id));
    expect(healthy.closed).toBeNull();
    expectStrictlyIncreasing(healthy.seqs);
  });

  it('sheds a client that stops reading, and keeps serving everyone else', async () => {
    const room = await newRoom();
    const bob = await join(room, 'Bob');
    for (let i = 0; i < 30; i++) {
      await Promise.all(Array.from({ length: 10 }, () => must(setPresence(room.hostToken, room))));
    }
    const healthy = await connect(room, room.hostToken, latestSeq(room.id)).ready();
    const slow = await rawUpgrade(room.id);
    slow.write(maskedFrame(JSON.stringify({ type: 'auth', token: bob.sessionToken, roomId: room.id, sinceSeq: 0, limit: 100 })));
    slow.pause();
    const replay = maskedFrame(JSON.stringify({ type: 'replay', sinceSeq: 0, limit: 100 }));
    for (let i = 0; i < 1500; i++) slow.write(replay);
    await sleep(500);

    const t0 = Date.now();
    await must(setPresence(room.hostToken, room));
    await healthy.sees(latestSeq(room.id));
    const healthyLatencyMs = Date.now() - t0;

    // The server's close frame is the last thing on the wire: 0x88, length, then the status code.
    let backlog = 0;
    let tail = Buffer.alloc(0);
    slow.on('data', (d: Buffer) => {
      backlog += d.length;
      tail = Buffer.concat([tail, d]).subarray(-160);
    });
    slow.resume();
    const slowConsumerCode = Buffer.from([4008 >> 8, 4008 & 0xff]);
    await until(() => tail.includes(slowConsumerCode), () => `a 4008 close frame (drained ${backlog} bytes)`, 10_000);
    slow.destroy();
    expect(healthyLatencyMs).toBeLessThan(2000);
    // 1500 unread pages of 100 events is over 50 MB; bounded queues must cap it far below that.
    expect(backlog).toBeLessThan(16 * 1024 * 1024);
  });
});

// The browser's own transport module, run unmodified against the real host. Only `window` is supplied.
const CLIENT_MODULE = fileURLToPath(new URL('../../client/src/lib/collabIdeLive.ts', import.meta.url));

interface ClientTransport {
  readonly cursor: number;
  start(): void;
  close(): void;
}

describe.skipIf(!existsSync(CLIENT_MODULE))('7. shipped client transport', () => {
  const running: ClientTransport[] = [];
  const globals = globalThis as { window?: unknown };

  afterEach(() => {
    for (const t of running.splice(0)) t.close();
    delete globals.window;
  });

  async function startClient(room: TestRoom, onEvent: (e: CollabEvent) => void | Promise<void>): Promise<ClientTransport> {
    const store = new Map<string, string>();
    globals.window = {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
    };
    const mod = (await import(/* @vite-ignore */ pathToFileURL(CLIENT_MODULE).href)) as {
      createCollabIdeLiveTransport: (o: Record<string, unknown>) => ClientTransport;
    };
    const t = mod.createCollabIdeLiveTransport({
      roomId: room.id,
      getToken: () => room.hostToken,
      webSocketUrl: `ws://127.0.0.1:${host.port}/api/collab/rooms/${room.id}/live`,
      onEvent,
      onStatus: () => {},
    });
    running.push(t);
    t.start();
    return t;
  }

  it('catches up on more than one page of missed events and then goes live', async () => {
    const room = await newRoom();
    for (let i = 0; i < 15; i++) {
      await Promise.all(Array.from({ length: 10 }, () => must(setPresence(room.hostToken, room))));
    }
    const applied: number[] = [];
    await startClient(room, (e) => void applied.push(e.seq));
    await until(() => applied.length >= 100, () => `the first page (applied ${applied.length})`);
    await sleep(500);
    await must(setPresence(room.hostToken, room));
    const truth = storedSeqs(room.id);
    await until(() => applied.length >= truth.length, () => `all ${truth.length} events (stuck at ${applied.length})`, 5000);
    expect(applied).toEqual(truth);
  });

  it('never advances its saved cursor past an event it has not finished applying', async () => {
    const room = await newRoom();
    for (let i = 0; i < 5; i++) await must(setPresence(room.hostToken, room));
    const first = storedSeqs(room.id)[0]!;
    const started: number[] = [];
    const t = await startClient(room, (e) => {
      started.push(e.seq);
      return e.seq === first ? new Promise<void>(() => {}) : undefined; // the first apply never completes
    });
    await until(() => started.includes(first), 'the first event');
    await sleep(500);
    expect(t.cursor).toBeLessThan(first);
  });
});
