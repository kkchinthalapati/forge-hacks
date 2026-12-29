import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  AcceptCollabInviteRequest,
  ApproveCollabCommentRequest,
  CollabAuthContext,
  CollabContextNoteKind,
  CollabEvent,
  CollabEventReplayResponse,
  CollabRole,
  CreateCollabBufferRequest,
  CreateCollabCommentRequest,
  CreateCollabContextNoteRequest,
  CreateCollabInviteRequest,
  CreateCollabPinnedFileRequest,
  CreateCollabRoomRequest,
  PatchCollabBufferRequest,
  UpdateCollabBufferConsentRequest,
  UpdateCollabBufferPermissionsRequest,
  UpdateCollabCommentRequest,
  UpdateCollabMemberRequest,
  UpdateCollabPresenceRequest,
} from '../../../../packages/protocol/src/collabIde.ts';
import {
  parseCollabLiveClientMessage,
  type CollabLiveErrorCode,
  type CollabLiveServerMessage,
} from '../../../../packages/protocol/src/collabIdeLive.ts';
import { CollabIdeError, CollabIdeService, type CollabRevocationNotice } from './collabIdeStore.ts';

// -----------------------------------------------------------------------------
// Room-scoped live WebSocket transport implementing Astra's shared protocol:
// packages/protocol/src/collabIdeLive.ts
// -----------------------------------------------------------------------------

const FORBIDDEN_QUERY_AUTH_KEYS = new Set([
  'token',
  'auth',
  'authorization',
  'bearer',
  'collabtoken',
  'collab_token',
  'sessiontoken',
  'session_token',
  'apikey',
  'api_key',
  'key',
  'secret',
]);

const DEFAULT_AUTH_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;
const DEFAULT_MAX_QUEUED_MESSAGES = 256;
const DEFAULT_MAX_QUEUED_BYTES = 1024 * 1024;
const DEFAULT_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const DEFAULT_REPLAY_PAGE_LIMIT = 100;
const MAX_REPLAY_PAGE_LIMIT = 500;
const MAX_TIMEOUT_MS = 2_147_483_647;

export const COLLAB_WS_CLOSE = {
  AUTH_TIMEOUT: 4001,
  BAD_REQUEST: 4002,
  FORBIDDEN: 4003,
  ROOM_CLOSED: 4004,
  SLOW_CONSUMER: 4008,
  TOO_LARGE: 1009,
  GOING_AWAY: 1001,
} as const;

interface RawWebSocket {
  readyState: number;
  bufferedAmount?: number;
  send: (data: string, cb?: (err?: Error) => void) => void;
  close: (code?: number, reason?: string) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface CollabLiveOptions {
  /** Timeout for the first auth message (ms). */
  authTimeoutMs?: number;
  /** Maximum accepted incoming frame size in bytes. */
  maxMessageBytes?: number;
  /** Maximum queued live events per connection during replay/backpressure. */
  maxQueuedMessages?: number;
  /** Maximum queued outbound bytes per connection before disconnecting slow consumers. */
  maxQueuedBytes?: number;
  /** Maximum underlying socket.bufferedAmount bytes before disconnecting slow consumers. */
  maxBufferedBytes?: number;
  /** Default replay page size for reconnect catch-up (1..500). */
  replayPageLimit?: number;
  /** Optional origin check hook (defaults to allowing requests). */
  isOriginAllowed?: (origin?: string, requestHost?: string) => boolean;
  /** Optional owner bearer token verifier for first-frame WebSocket auth (never passed via URL). */
  resolveOwnerToken?: (token: string, req: FastifyRequest) => boolean;
}

export interface CollabIdeRoutesDeps {
  service: CollabIdeService;
  /** Optional hook allowing the host server to recognize its owner bearer token. */
  resolveOwner?: (req: FastifyRequest) => boolean;
  /** Optional default room ID returned by GET /api/collab/context for owner requests. */
  defaultRoomId?: string;
  /** Optional live WebSocket transport options (enabled automatically when @fastify/websocket is registered). */
  live?: CollabLiveOptions;
  /** Optional clock override for deterministic timing in tests. */
  now?: () => number;
}

interface LiveConnection {
  id: number;
  roomId: string;
  socket: RawWebSocket;
  auth: CollabAuthContext;
  state: 'replaying' | 'live' | 'closed';
  /** Highest sequence number scanned/delivered for live ordering & duplicate protection. */
  lastDeliveredSeq: number;
  pendingLive: CollabEvent[];
  pendingLiveBytes: number;
  inFlightBytes: number;
  inFlightMessages: number;
  expiryTimer: NodeJS.Timeout | null;
  replayImmediate: NodeJS.Immediate | null;
  close: (code: number, reason: string) => void;
  enqueueEvent: (event: CollabEvent) => void;
}

function hasCredentialQueryParam(req: FastifyRequest): boolean {
  const rawQuery = req.query;
  if (rawQuery && typeof rawQuery === 'object') {
    for (const key of Object.keys(rawQuery as Record<string, unknown>)) {
      if (FORBIDDEN_QUERY_AUTH_KEYS.has(key.toLowerCase())) {
        return true;
      }
    }
  }
  const url = req.url ?? '';
  const qIndex = url.indexOf('?');
  if (qIndex >= 0) {
    const params = new URLSearchParams(url.slice(qIndex + 1));
    for (const key of params.keys()) {
      if (FORBIDDEN_QUERY_AUTH_KEYS.has(key.toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

function rawPayloadByteLength(raw: unknown): number {
  if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8');
  if (Buffer.isBuffer(raw)) return raw.byteLength;
  if (raw instanceof Uint8Array) return raw.byteLength;
  if (Array.isArray(raw)) {
    return raw.reduce((sum, chunk) => sum + rawPayloadByteLength(chunk), 0);
  }
  return Buffer.byteLength(String(raw), 'utf8');
}

function rawPayloadToString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8');
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(String(c))))).toString('utf8');
  }
  return String(raw);
}

export class CollabLiveHub {
  private readonly service: CollabIdeService;
  private readonly now: () => number;
  private readonly authTimeoutMs: number;
  private readonly maxMessageBytes: number;
  private readonly maxQueuedMessages: number;
  private readonly maxQueuedBytes: number;
  private readonly maxBufferedBytes: number;
  private readonly replayPageLimit: number;
  private readonly isOriginAllowed?: (origin?: string, requestHost?: string) => boolean;
  private readonly resolveOwnerToken?: (token: string, req: FastifyRequest) => boolean;

  private readonly rooms = new Map<string, Set<LiveConnection>>();
  private readonly unsubEvents: () => void;
  private readonly unsubRevocations: () => void;
  private nextConnId = 1;
  private disposed = false;

  constructor(service: CollabIdeService, opts: CollabLiveOptions = {}, now?: () => number) {
    this.service = service;
    this.now = now ?? (() => Date.now());
    this.authTimeoutMs = Math.max(50, opts.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS);
    this.maxMessageBytes = Math.max(1024, opts.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES);
    this.maxQueuedMessages = Math.max(1, opts.maxQueuedMessages ?? DEFAULT_MAX_QUEUED_MESSAGES);
    this.maxQueuedBytes = Math.max(1024, opts.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES);
    this.maxBufferedBytes = Math.max(1024, opts.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES);
    this.replayPageLimit = Math.max(1, Math.min(MAX_REPLAY_PAGE_LIMIT, opts.replayPageLimit ?? DEFAULT_REPLAY_PAGE_LIMIT));
    this.isOriginAllowed = opts.isOriginAllowed;
    this.resolveOwnerToken = opts.resolveOwnerToken;

    this.unsubEvents = service.subscribeEvents((event) => {
      this.onDurableEvent(event);
    });
    this.unsubRevocations = service.subscribeRevocations((notice) => {
      this.onRevocation(notice);
    });
  }

  getConnectionCount(roomId?: string): number {
    if (roomId !== undefined) {
      return this.rooms.get(roomId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.rooms.values()) total += set.size;
    return total;
  }

  closeRoom(roomId: string, reason = 'Room closed'): void {
    const conns = this.rooms.get(roomId);
    if (!conns) return;
    for (const conn of [...conns]) {
      conn.close(COLLAB_WS_CLOSE.ROOM_CLOSED, reason);
    }
    this.rooms.delete(roomId);
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubEvents();
    this.unsubRevocations();
    for (const conns of [...this.rooms.values()]) {
      for (const conn of [...conns]) {
        conn.close(COLLAB_WS_CLOSE.GOING_AWAY, 'Server shutting down');
      }
    }
    this.rooms.clear();
  }

  handleConnection(socket: RawWebSocket, req: FastifyRequest, roomId: string): void {
    if (this.disposed) {
      this.safeClose(socket, COLLAB_WS_CLOSE.GOING_AWAY, 'Server shutting down');
      return;
    }

    if (this.isOriginAllowed && !this.isOriginAllowed(req.headers.origin, req.headers.host)) {
      this.sendTerminalErrorRaw(socket, 'FORBIDDEN', 'Cross-origin WebSocket denied', COLLAB_WS_CLOSE.FORBIDDEN);
      return;
    }

    if (hasCredentialQueryParam(req)) {
      this.sendTerminalErrorRaw(
        socket,
        'INVALID_MESSAGE',
        'Credentials in URL query parameters are forbidden',
        COLLAB_WS_CLOSE.BAD_REQUEST,
      );
      return;
    }

    let conn: LiveConnection | null = null;
    let closedEarly = false;
    let authTimer: NodeJS.Timeout | null = setTimeout(() => {
      if (!conn && !closedEarly) {
        closedEarly = true;
        this.sendTerminalErrorRaw(socket, 'UNAUTHORIZED', 'Authentication timed out', COLLAB_WS_CLOSE.AUTH_TIMEOUT);
      }
    }, this.authTimeoutMs);
    authTimer.unref?.();

    const clearAuthTimer = () => {
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
    };

    socket.on('close', () => {
      closedEarly = true;
      clearAuthTimer();
      if (conn) {
        this.detachConnection(conn);
      }
    });

    socket.on('error', () => {
      closedEarly = true;
      clearAuthTimer();
      if (conn) {
        this.detachConnection(conn);
      }
      this.safeClose(socket, COLLAB_WS_CLOSE.GOING_AWAY, 'Socket error');
    });

    socket.on('message', (raw: unknown) => {
      if (closedEarly || (conn && conn.state === 'closed')) return;

      const byteLen = rawPayloadByteLength(raw);
      if (byteLen > this.maxMessageBytes) {
        const message = `Message exceeds ${this.maxMessageBytes} bytes limit`;
        if (conn) {
          this.sendTerminalError(conn, 'INVALID_MESSAGE', message, COLLAB_WS_CLOSE.TOO_LARGE);
        } else {
          closedEarly = true;
          clearAuthTimer();
          this.sendTerminalErrorRaw(socket, 'INVALID_MESSAGE', message, COLLAB_WS_CLOSE.TOO_LARGE);
        }
        return;
      }

      const msg = parseCollabLiveClientMessage(rawPayloadToString(raw));
      if (!msg) {
        const message = 'Invalid collaborative live message';
        if (!conn) {
          closedEarly = true;
          clearAuthTimer();
          this.sendTerminalErrorRaw(socket, 'INVALID_MESSAGE', message, COLLAB_WS_CLOSE.BAD_REQUEST);
        } else {
          this.sendTerminalError(conn, 'INVALID_MESSAGE', message, COLLAB_WS_CLOSE.BAD_REQUEST);
        }
        return;
      }

      // First frame MUST be auth.
      if (!conn) {
        clearAuthTimer();
        if (msg.type !== 'auth') {
          closedEarly = true;
          this.sendTerminalErrorRaw(
            socket,
            'UNAUTHORIZED',
            'First message must be an auth frame',
            COLLAB_WS_CLOSE.BAD_REQUEST,
          );
          return;
        }

        if (msg.roomId !== roomId) {
          closedEarly = true;
          this.sendTerminalErrorRaw(
            socket,
            'FORBIDDEN',
            'Auth roomId does not match target room',
            COLLAB_WS_CLOSE.FORBIDDEN,
          );
          return;
        }

        const authResult = this.authenticateFirstMessage(msg.token.trim(), roomId, req);
        if (!authResult.ok) {
          closedEarly = true;
          this.sendTerminalErrorRaw(socket, authResult.code, authResult.message, COLLAB_WS_CLOSE.FORBIDDEN);
          return;
        }

        const auth = authResult.auth;
        const latestSeq = this.service.getLatestSeq(roomId);
        if (msg.sinceSeq > latestSeq) {
          closedEarly = true;
          this.sendTerminalErrorRaw(
            socket,
            'INVALID_CURSOR',
            `sinceSeq ${msg.sinceSeq} exceeds latest room sequence ${latestSeq}`,
            COLLAB_WS_CLOSE.BAD_REQUEST,
          );
          return;
        }

        const pageLimit = msg.limit ?? this.replayPageLimit;
        const newConn = this.createConnection(socket, roomId, auth, msg.sinceSeq);
        conn = newConn;

        // Register BEFORE starting the first replay read so no concurrent durable event can fall in a gap.
        this.attachConnection(newConn);
        this.scheduleExpiry(newConn);

        const readyOk = this.sendBounded(newConn, {
          type: 'ready',
          roomId,
          latestSeq,
        });
        if (!readyOk) return;

        // Automatically start the first replay page right after ready (per Astra's contract).
        newConn.state = 'replaying';
        newConn.replayImmediate = setImmediate(() => {
          newConn.replayImmediate = null;
          this.sendReplayPage(newConn, msg.sinceSeq, pageLimit, true);
        });
        return;
      }

      // Subsequent authenticated messages
      if (msg.type === 'auth') {
        this.sendTerminalError(conn, 'INVALID_MESSAGE', 'Already authenticated on this socket', COLLAB_WS_CLOSE.BAD_REQUEST);
        return;
      }

      if (!this.service.isSessionActive(conn.auth)) {
        this.sendTerminalError(conn, 'UNAUTHORIZED', 'Session expired or revoked', COLLAB_WS_CLOSE.FORBIDDEN);
        return;
      }

      if (msg.type === 'ping') {
        this.sendBounded(conn, { type: 'pong' });
        return;
      }

      // msg.type === 'replay'
      const currentLatest = this.service.getLatestSeq(roomId);
      if (msg.sinceSeq > currentLatest) {
        this.sendTerminalError(
          conn,
          'INVALID_CURSOR',
          `sinceSeq ${msg.sinceSeq} exceeds latest room sequence ${currentLatest}`,
          COLLAB_WS_CLOSE.BAD_REQUEST,
        );
        return;
      }

      const limit = msg.limit ?? this.replayPageLimit;
      const isCatchUp = conn.state === 'replaying';
      this.sendReplayPage(conn, msg.sinceSeq, limit, isCatchUp);
    });
  }

  private authenticateFirstMessage(
    token: string,
    targetRoomId: string,
    req: FastifyRequest,
  ): { ok: true; auth: CollabAuthContext } | { ok: false; code: CollabLiveErrorCode; message: string } {
    // 1. Collaboration session token (fcs_...)
    if (token.startsWith('fcs_')) {
      const ctx = this.service.resolveSessionToken(token);
      if (!ctx) {
        return { ok: false, code: 'UNAUTHORIZED', message: 'Invalid, expired, or revoked collaboration session' };
      }
      if (ctx.roomId !== targetRoomId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Access to another room is forbidden' };
      }
      if (!this.service.isSessionActive(ctx)) {
        return { ok: false, code: 'UNAUTHORIZED', message: 'Collaboration session is no longer active' };
      }
      return { ok: true, auth: ctx };
    }

    // 2. Host owner token
    if (this.resolveOwnerToken?.(token, req)) {
      const room = this.service.getRoomById(targetRoomId);
      if (!room) {
        return { ok: false, code: 'FORBIDDEN', message: 'Room not found' };
      }
      try {
        const auth = this.service.ensureHostAuthForRoom(targetRoomId, {
          userId: 'host',
          displayName: 'Host',
          clientId: `owner-ws-${this.nextConnId}`,
        });
        return { ok: true, auth };
      } catch {
        return { ok: false, code: 'FORBIDDEN', message: 'Room host member unavailable' };
      }
    }

    return { ok: false, code: 'UNAUTHORIZED', message: 'Invalid authentication token' };
  }

  private createConnection(
    socket: RawWebSocket,
    roomId: string,
    auth: CollabAuthContext,
    initialLastSeq: number,
  ): LiveConnection {
    const conn: LiveConnection = {
      id: this.nextConnId++,
      roomId,
      socket,
      auth,
      state: 'replaying',
      lastDeliveredSeq: initialLastSeq,
      pendingLive: [],
      pendingLiveBytes: 0,
      inFlightBytes: 0,
      inFlightMessages: 0,
      expiryTimer: null,
      replayImmediate: null,
      close: (code: number, reason: string) => {
        if (conn.state === 'closed') return;
        this.detachConnection(conn);
        this.safeClose(socket, code, reason);
      },
      enqueueEvent: (event: CollabEvent) => {
        this.deliverLiveEventToConnection(conn, event);
      },
    };
    return conn;
  }

  private attachConnection(conn: LiveConnection): void {
    let set = this.rooms.get(conn.roomId);
    if (!set) {
      set = new Set();
      this.rooms.set(conn.roomId, set);
    }
    set.add(conn);
  }

  private detachConnection(conn: LiveConnection): void {
    if (conn.state === 'closed') return;
    conn.state = 'closed';
    if (conn.expiryTimer) {
      clearTimeout(conn.expiryTimer);
      conn.expiryTimer = null;
    }
    if (conn.replayImmediate) {
      clearImmediate(conn.replayImmediate);
      conn.replayImmediate = null;
    }
    conn.pendingLive.length = 0;
    conn.pendingLiveBytes = 0;
    const set = this.rooms.get(conn.roomId);
    if (set) {
      set.delete(conn);
      if (set.size === 0) {
        this.rooms.delete(conn.roomId);
      }
    }
  }

  private scheduleExpiry(conn: LiveConnection): void {
    const expiresAt = this.service.getSessionExpiry(conn.auth.sessionId);
    if (expiresAt === null) return;
    const remaining = expiresAt - this.now();
    if (remaining <= 0) {
      this.sendTerminalError(conn, 'UNAUTHORIZED', 'Session expired', COLLAB_WS_CLOSE.FORBIDDEN);
      return;
    }
    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    conn.expiryTimer = setTimeout(() => {
      conn.expiryTimer = null;
      if (conn.state === 'closed') return;
      if (!this.service.isSessionActive(conn.auth)) {
        this.sendTerminalError(conn, 'UNAUTHORIZED', 'Session expired', COLLAB_WS_CLOSE.FORBIDDEN);
        return;
      }
      this.scheduleExpiry(conn);
    }, delay);
    conn.expiryTimer.unref?.();
  }

  private sendReplayPage(conn: LiveConnection, sinceSeq: number, limit: number, transitionToLive: boolean): void {
    if (conn.state === 'closed' || this.disposed) return;
    if (conn.socket.readyState !== 1) {
      conn.close(COLLAB_WS_CLOSE.GOING_AWAY, 'Client disconnected during replay');
      return;
    }
    if (!this.service.isSessionActive(conn.auth)) {
      this.sendTerminalError(conn, 'UNAUTHORIZED', 'Session expired or revoked', COLLAB_WS_CLOSE.FORBIDDEN);
      return;
    }

    let page: CollabEventReplayResponse;
    try {
      page = this.service.replayEvents(conn.auth, conn.roomId, { sinceSeq, limit });
    } catch (err) {
      if (err instanceof CollabIdeError && (err.statusCode === 401 || err.statusCode === 403 || err.statusCode === 404)) {
        this.sendTerminalError(conn, 'FORBIDDEN', err.message, COLLAB_WS_CLOSE.FORBIDDEN);
        return;
      }
      this.sendTerminalError(
        conn,
        'INTERNAL_ERROR',
        err instanceof Error ? err.message : 'Replay failed',
        COLLAB_WS_CLOSE.GOING_AWAY,
      );
      return;
    }

    // Deliver ordered, permission-filtered event frames for this page.
    let scannedSeq = sinceSeq;
    const isOpen = (): boolean => conn.state !== 'closed' && conn.socket.readyState === 1;
    for (const ev of page.events) {
      if (!isOpen()) return;
      scannedSeq = ev.seq;
      const safe = this.service.filterEventForAuth(conn.auth, ev);
      if (safe) {
        const ok = this.sendBounded(conn, { type: 'event', event: safe }, page.events.length);
        if (!ok) return;
      }
    }

    const nextSeq = page.events.length > 0 ? scannedSeq : sinceSeq;
    const latestSeq = Math.max(page.latestSeq, nextSeq);
    // Preserve Astra's strict invariant: hasMore === (nextSeq < latestSeq).
    const hasMore = page.events.length > 0 ? nextSeq < latestSeq : false;

    // Never regress live watermark backwards during historical replay requests.
    if (nextSeq > conn.lastDeliveredSeq) {
      conn.lastDeliveredSeq = nextSeq;
    }

    // Always send replay-complete even for an empty page.
    const completeOk = this.sendBounded(conn, {
      type: 'replay-complete',
      nextSeq,
      latestSeq: hasMore ? latestSeq : nextSeq,
      hasMore,
    }, page.events.length);
    if (!completeOk) return;

    if (!transitionToLive || hasMore) {
      return;
    }

    // Caught up! Drain buffered live events in strictly ascending seq order without gaps or duplicates.
    const buffered = conn.pendingLive.splice(0, conn.pendingLive.length);
    conn.pendingLiveBytes = 0;
    buffered.sort((a, b) => a.seq - b.seq);

    conn.state = 'live';
    for (const ev of buffered) {
      if (conn.state !== 'live') return;
      if (ev.seq <= conn.lastDeliveredSeq) continue;
      if (!this.service.isSessionActive(conn.auth)) {
        this.sendTerminalError(conn, 'UNAUTHORIZED', 'Session expired or revoked', COLLAB_WS_CLOSE.FORBIDDEN);
        return;
      }
      const safe = this.service.filterEventForAuth(conn.auth, ev);
      conn.lastDeliveredSeq = ev.seq;
      if (safe) {
        const ok = this.sendBounded(conn, { type: 'event', event: safe });
        if (!ok) return;
      }
    }
  }

  private onDurableEvent(event: CollabEvent): void {
    if (this.disposed) return;
    const conns = this.rooms.get(event.roomId);
    if (!conns || conns.size === 0) return;

    for (const conn of [...conns]) {
      try {
        conn.enqueueEvent(event);
      } catch {
        // Isolate broken subscribers so other clients keep receiving ordered events.
        try {
          conn.close(COLLAB_WS_CLOSE.GOING_AWAY, 'Delivery error');
        } catch {}
      }
    }
  }

  private deliverLiveEventToConnection(conn: LiveConnection, event: CollabEvent): void {
    if (conn.state === 'closed') return;
    if (event.roomId !== conn.roomId || event.tenantId !== conn.auth.tenantId) return;
    if (event.seq <= conn.lastDeliveredSeq) return;

    if (conn.state === 'replaying') {
      const approxBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
      if (
        conn.pendingLive.length >= this.maxQueuedMessages ||
        conn.pendingLiveBytes + approxBytes > this.maxQueuedBytes
      ) {
        conn.close(COLLAB_WS_CLOSE.SLOW_CONSUMER, 'Slow consumer replay buffer exceeded');
        return;
      }
      conn.pendingLive.push(event);
      conn.pendingLiveBytes += approxBytes;
      return;
    }

    if (conn.socket.readyState !== 1) {
      conn.close(COLLAB_WS_CLOSE.GOING_AWAY, 'Socket not open');
      return;
    }
    if (!this.service.isSessionActive(conn.auth)) {
      this.sendTerminalError(conn, 'UNAUTHORIZED', 'Session expired or revoked', COLLAB_WS_CLOSE.FORBIDDEN);
      return;
    }

    const safe = this.service.filterEventForAuth(conn.auth, event);
    conn.lastDeliveredSeq = event.seq;
    if (!safe) return;

    this.sendBounded(conn, { type: 'event', event: safe });
  }

  private onRevocation(notice: CollabRevocationNotice): void {
    if (this.disposed) return;
    if (notice.kind === 'room') {
      this.closeRoom(notice.roomId, notice.reason);
      return;
    }
    const conns = this.rooms.get(notice.roomId);
    if (!conns) return;
    const revokedSessions = new Set(notice.sessionIds ?? []);
    for (const conn of [...conns]) {
      if (
        (notice.memberId && conn.auth.memberId === notice.memberId) ||
        revokedSessions.has(conn.auth.sessionId)
      ) {
        this.sendTerminalError(conn, 'UNAUTHORIZED', notice.reason, COLLAB_WS_CLOSE.FORBIDDEN);
      }
    }
  }

  /** `pageAllowance` lets one replay page exceed the message limit; the byte limits still apply. */
  private sendBounded(conn: LiveConnection, frame: CollabLiveServerMessage, pageAllowance = 0): boolean {
    if (conn.state === 'closed') return false;
    if (conn.socket.readyState !== 1) {
      conn.close(COLLAB_WS_CLOSE.GOING_AWAY, 'Socket not open');
      return false;
    }

    const serialized = JSON.stringify(frame);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    const buffered = typeof conn.socket.bufferedAmount === 'number' ? conn.socket.bufferedAmount : 0;

    if (
      buffered > this.maxBufferedBytes ||
      conn.inFlightMessages >= this.maxQueuedMessages + pageAllowance ||
      conn.inFlightBytes + bytes > this.maxQueuedBytes
    ) {
      conn.close(COLLAB_WS_CLOSE.SLOW_CONSUMER, 'Slow consumer queue limit exceeded');
      return false;
    }

    conn.inFlightMessages += 1;
    conn.inFlightBytes += bytes;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      conn.inFlightMessages = Math.max(0, conn.inFlightMessages - 1);
      conn.inFlightBytes = Math.max(0, conn.inFlightBytes - bytes);
    };

    try {
      if (conn.socket.send.length >= 2) {
        conn.socket.send(serialized, (err?: Error) => {
          release();
          if (err) {
            conn.close(COLLAB_WS_CLOSE.GOING_AWAY, 'Send failed');
          }
        });
      } else {
        conn.socket.send(serialized);
        release();
      }
      return true;
    } catch {
      release();
      conn.close(COLLAB_WS_CLOSE.GOING_AWAY, 'Send failed');
      return false;
    }
  }

  private sendTerminalError(conn: LiveConnection, code: CollabLiveErrorCode, message: string, closeCode: number): void {
    if (conn.state === 'closed') return;
    this.sendRaw(conn.socket, { type: 'error', code, message });
    conn.close(closeCode, message);
  }

  private sendTerminalErrorRaw(
    socket: RawWebSocket,
    code: CollabLiveErrorCode,
    message: string,
    closeCode: number,
  ): void {
    this.sendRaw(socket, { type: 'error', code, message });
    this.safeClose(socket, closeCode, message);
  }

  private sendRaw(socket: RawWebSocket, frame: CollabLiveServerMessage): void {
    if (socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // Ignore send errors while closing unauthenticated/broken sockets.
    }
  }

  private safeClose(socket: RawWebSocket, code: number, reason: string): void {
    try {
      socket.close(code, reason.slice(0, 120));
    } catch {
      // Already closed or broken.
    }
  }
}

export function registerCollabIdeLiveRoutes(
  app: FastifyInstance,
  deps: { service: CollabIdeService; live?: CollabLiveOptions; now?: () => number },
): CollabLiveHub {
  const hub = new CollabLiveHub(deps.service, deps.live, deps.now);

  app.get<{ Params: { roomId: string } }>(
    '/api/collab/rooms/:roomId/live',
    { websocket: true },
    (socket, req) => {
      hub.handleConnection(socket as unknown as RawWebSocket, req, req.params.roomId);
    },
  );

  // Use preClose so active live sockets receive a clean 1001 close frame before
  // Fastify/ws tears down the underlying HTTP/WebSocket server.
  app.addHook('preClose', async () => {
    hub.close();
  });
  app.addHook('onClose', async () => {
    hub.close();
  });

  return hub;
}

function extractCollabToken(req: FastifyRequest): string | null {
  const headerToken = req.headers['x-collab-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim().startsWith('fcs_')) {
      return match[1].trim();
    }
  }
  return null;
}

function handleError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof CollabIdeError) {
    return reply.code(err.statusCode).send({
      error: err.message,
      code: err.code,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
  }
  const message = err instanceof Error ? err.message : 'Internal collaboration error';
  return reply.code(500).send({ error: message, code: 'INTERNAL_ERROR' });
}

function parseIntParam(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

export function registerCollabIdeRoutes(app: FastifyInstance, deps: CollabIdeRoutesDeps): void {
  const { service, resolveOwner } = deps;
  let cachedDefaultRoomId = deps.defaultRoomId ?? null;

  const ensureOwnerDefaultRoom = (projectId?: string | null): string => {
    if (cachedDefaultRoomId && service.getRoomById(cachedDefaultRoomId)) {
      return cachedDefaultRoomId;
    }
    const existing = service.listRoomsForTenant('local');
    if (existing[0]) {
      cachedDefaultRoomId = existing[0].id;
      return existing[0].id;
    }
    const created = service.createRoom({
      name: 'FORGE Local Room',
      tenantId: 'local',
      projectId: projectId ?? null,
      hostUserId: 'host',
      hostDisplayName: 'Host',
    });
    cachedDefaultRoomId = created.room.id;
    return created.room.id;
  };

  const resolveAuth = (req: FastifyRequest, reply: FastifyReply, targetRoomId?: string): CollabAuthContext | null => {
    const token = extractCollabToken(req);
    if (token) {
      const ctx = service.resolveSessionToken(token);
      if (!ctx) {
        reply.code(401).send({ error: 'Invalid, expired, or revoked collaboration session', code: 'SESSION_INVALID' });
        return null;
      }
      if (targetRoomId && ctx.roomId !== targetRoomId) {
        reply.code(403).send({ error: 'Access to another room is forbidden', code: 'CROSS_ROOM_ACCESS' });
        return null;
      }
      return ctx;
    }

    if (resolveOwner?.(req)) {
      const roomId = targetRoomId ?? ensureOwnerDefaultRoom();
      try {
        return service.ensureHostAuthForRoom(roomId, { userId: 'host', displayName: 'Host' });
      } catch (err) {
        handleError(reply, err);
        return null;
      }
    }

    reply.code(401).send({ error: 'Authentication required', code: 'UNAUTHORIZED' });
    return null;
  };

  // ---- Posture (Local-First Guarantee) ----
  app.get('/api/collab/posture', async (_req, reply) => {
    return reply.send(service.getPosture());
  });

  // ---- Bootstrap / Active Room Context ----
  app.get<{ Querystring: { projectId?: string; roomId?: string } }>('/api/collab/context', async (req, reply) => {
    const requestedRoomId = req.query.roomId?.trim() || undefined;
    const token = extractCollabToken(req);
    if (token) {
      const auth = resolveAuth(req, reply, requestedRoomId);
      if (!auth) return;
      try {
        return reply.send(service.getRoomSnapshot(auth, auth.roomId));
      } catch (err) {
        return handleError(reply, err);
      }
    }
    if (resolveOwner?.(req)) {
      const roomId = requestedRoomId ?? ensureOwnerDefaultRoom(req.query.projectId ?? null);
      try {
        const auth = service.ensureHostAuthForRoom(roomId, { userId: 'host', displayName: 'Host' });
        return reply.send(service.getRoomSnapshot(auth, roomId));
      } catch (err) {
        return handleError(reply, err);
      }
    }
    return reply.code(401).send({ error: 'Authentication required', code: 'UNAUTHORIZED' });
  });

  // ---- Rooms ----
  app.get('/api/collab/rooms', async (req, reply) => {
    const token = extractCollabToken(req);
    if (token) {
      const auth = resolveAuth(req, reply);
      if (!auth) return;
      const room = service.getRoomById(auth.roomId);
      return reply.send({ posture: service.getPosture(), rooms: room ? [room] : [] });
    }
    if (resolveOwner?.(req)) {
      return reply.send({ posture: service.getPosture(), rooms: service.listRoomsForTenant() });
    }
    return reply.code(401).send({ error: 'Authentication required', code: 'UNAUTHORIZED' });
  });

  app.post<{ Body: CreateCollabRoomRequest }>('/api/collab/rooms', async (req, reply) => {
    const isOwner = Boolean(resolveOwner?.(req));
    const token = extractCollabToken(req);
    const sessionAuth = token ? service.resolveSessionToken(token) : null;
    if (!isOwner && (!sessionAuth || sessionAuth.role !== 'host')) {
      return reply.code(sessionAuth ? 403 : 401).send({
        error: sessionAuth ? 'Only host can create rooms' : 'Authentication required',
        code: sessionAuth ? 'ROLE_FORBIDDEN' : 'UNAUTHORIZED',
      });
    }
    try {
      const created = service.createRoom({
        name: req.body?.name ?? '',
        tenantId: req.body?.tenantId ?? sessionAuth?.tenantId ?? 'local',
        projectId: req.body?.projectId ?? null,
        hostUserId: sessionAuth?.userId ?? 'host',
        hostDisplayName: sessionAuth?.displayName ?? 'Host',
      });
      if (!cachedDefaultRoomId) cachedDefaultRoomId = created.room.id;
      return reply.code(201).send(created);
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/snapshot', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.getRoomSnapshot(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  // ---- Members ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/members', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listMembers(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.patch<{ Params: { roomId: string; memberId: string }; Body: UpdateCollabMemberRequest }>(
    '/api/collab/rooms/:roomId/members/:memberId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.updateMember(auth, req.params.roomId, req.params.memberId, req.body ?? {}));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; memberId: string } }>(
    '/api/collab/rooms/:roomId/members/:memberId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.removeMember(auth, req.params.roomId, req.params.memberId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Invitations ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/invites', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listInvites(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { roomId: string }; Body: CreateCollabInviteRequest }>(
    '/api/collab/rooms/:roomId/invites',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(service.createInvite(auth, req.params.roomId, req.body ?? {}));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; inviteId: string }; Body: { revokeSessions?: boolean } }>(
    '/api/collab/rooms/:roomId/invites/:inviteId/revoke',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.revokeInvite(auth, req.params.roomId, req.params.inviteId, req.body?.revokeSessions ?? true),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // Public invite redemption endpoint (validates SHA-256 token hash, TTL, usage, revocation)
  app.post<{ Body: AcceptCollabInviteRequest }>('/api/collab/invites/accept', async (req, reply) => {
    try {
      const result = service.acceptInvite(req.body ?? ({} as AcceptCollabInviteRequest));
      return reply.code(201).send(result);
    } catch (err) {
      return handleError(reply, err);
    }
  });

  // ---- Sessions ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/sessions', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listSessions(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { roomId: string; sessionId: string } }>(
    '/api/collab/rooms/:roomId/sessions/:sessionId/revoke',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.revokeSession(auth, req.params.roomId, req.params.sessionId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Event Replay Log ----
  app.get<{ Params: { roomId: string }; Querystring: { sinceSeq?: string; limit?: string } }>(
    '/api/collab/rooms/:roomId/events',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const page = service.replayEvents(auth, req.params.roomId, {
          sinceSeq: parseIntParam(req.query.sinceSeq, 0),
          limit: parseIntParam(req.query.limit, 100),
        });
        const events = page.events.flatMap((event) => service.filterEventForAuth(auth, event) ?? []);
        return reply.send({ ...page, events });
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Collaborative Buffers ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/buffers', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listBuffers(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { roomId: string }; Body: CreateCollabBufferRequest }>(
    '/api/collab/rooms/:roomId/buffers',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(service.createBuffer(auth, req.params.roomId, req.body ?? ({} as CreateCollabBufferRequest)));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get<{ Params: { roomId: string; bufferId: string } }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.getBuffer(auth, req.params.roomId, req.params.bufferId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; bufferId: string }; Body: PatchCollabBufferRequest }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/patch',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const result = service.patchBuffer(
          auth,
          req.params.roomId,
          req.params.bufferId,
          req.body ?? ({} as PatchCollabBufferRequest),
        );
        return reply.code(result.status === 'conflict' ? 409 : 200).send(result);
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; bufferId: string }; Body: { clientId?: string } }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/undo',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const result = service.undoBuffer(auth, req.params.roomId, req.params.bufferId, req.body?.clientId);
        return reply.code(result.status === 'conflict' ? 409 : 200).send(result);
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; bufferId: string }; Body: { clientId?: string } }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/redo',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const result = service.redoBuffer(auth, req.params.roomId, req.params.bufferId, req.body?.clientId);
        return reply.code(result.status === 'conflict' ? 409 : 200).send(result);
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; bufferId: string }; Body: UpdateCollabBufferConsentRequest }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/consent',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.setBufferConsent(auth, req.params.roomId, req.params.bufferId, Boolean(req.body?.shareConsent)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; bufferId: string }; Body: UpdateCollabBufferPermissionsRequest }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/permissions',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.updateBufferPermissions(auth, req.params.roomId, req.params.bufferId, req.body ?? {}),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; bufferId: string } }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.deleteBuffer(auth, req.params.roomId, req.params.bufferId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Presence & Cursors ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/presence', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listPresence(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { roomId: string }; Body: UpdateCollabPresenceRequest }>(
    '/api/collab/rooms/:roomId/presence',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.updatePresence(auth, req.params.roomId, req.body ?? {}));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Revision-Aware Comments & Digest-Checked Approvals ----
  app.get<{ Params: { roomId: string }; Querystring: { filePath?: string; taskId?: string; includeStale?: string } }>(
    '/api/collab/rooms/:roomId/comments',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.listComments(auth, req.params.roomId, {
            filePath: req.query.filePath,
            taskId: req.query.taskId,
            includeStale: req.query.includeStale === 'false' ? false : true,
          }),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: CreateCollabCommentRequest }>(
    '/api/collab/rooms/:roomId/comments',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(service.createComment(auth, req.params.roomId, req.body ?? ({} as CreateCollabCommentRequest)));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; commentId: string }; Body: UpdateCollabCommentRequest }>(
    '/api/collab/rooms/:roomId/comments/:commentId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.updateComment(auth, req.params.roomId, req.params.commentId, req.body ?? {}));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; commentId: string }; Body: ApproveCollabCommentRequest }>(
    '/api/collab/rooms/:roomId/comments/:commentId/approve',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.approveComment(auth, req.params.roomId, req.params.commentId, req.body ?? ({} as ApproveCollabCommentRequest)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; commentId: string } }>(
    '/api/collab/rooms/:roomId/comments/:commentId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.deleteComment(auth, req.params.roomId, req.params.commentId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Shared Project Context ----
  app.get<{ Params: { roomId: string }; Querystring: { missionId?: string } }>(
    '/api/collab/rooms/:roomId/context/pins',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.listPinnedFiles(auth, req.params.roomId, req.query.missionId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: CreateCollabPinnedFileRequest }>(
    '/api/collab/rooms/:roomId/context/pins',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(service.pinFile(auth, req.params.roomId, req.body ?? ({} as CreateCollabPinnedFileRequest)));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; pinId: string }; Body: { shareConsent: boolean } }>(
    '/api/collab/rooms/:roomId/context/pins/:pinId/consent',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.setPinnedFileConsent(auth, req.params.roomId, req.params.pinId, Boolean(req.body?.shareConsent)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; pinId: string } }>(
    '/api/collab/rooms/:roomId/context/pins/:pinId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.deletePinnedFile(auth, req.params.roomId, req.params.pinId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get<{ Params: { roomId: string }; Querystring: { kind?: string; missionId?: string; taskId?: string } }>(
    '/api/collab/rooms/:roomId/context/notes',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const k = req.query.kind;
        const kind: CollabContextNoteKind | undefined =
          k === 'decision' || k === 'handoff' || k === 'note' ? k : undefined;
        return reply.send(
          service.listContextNotes(auth, req.params.roomId, {
            kind,
            missionId: req.query.missionId,
            taskId: req.query.taskId,
          }),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: CreateCollabContextNoteRequest }>(
    '/api/collab/rooms/:roomId/context/notes',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(
          service.createContextNote(auth, req.params.roomId, req.body ?? ({} as CreateCollabContextNoteRequest)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; noteId: string }; Body: { shareConsent: boolean } }>(
    '/api/collab/rooms/:roomId/context/notes/:noteId/consent',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.setContextNoteConsent(auth, req.params.roomId, req.params.noteId, Boolean(req.body?.shareConsent)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; noteId: string } }>(
    '/api/collab/rooms/:roomId/context/notes/:noteId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.deleteContextNote(auth, req.params.roomId, req.params.noteId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get<{ Params: { roomId: string }; Querystring: { q?: string; missionId?: string; taskId?: string; limit?: string } }>(
    '/api/collab/rooms/:roomId/context/search',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.searchContext(auth, req.params.roomId, req.query.q ?? '', {
            missionId: req.query.missionId,
            taskId: req.query.taskId,
            limit: parseIntParam(req.query.limit, 25),
          }),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Immutable Audit Log ----
  app.get<{ Params: { roomId: string }; Querystring: { limit?: string } }>(
    '/api/collab/rooms/:roomId/audit',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.listAudit(auth, req.params.roomId, parseIntParam(req.query.limit, 100)));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/audit/verify', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.verifyAuditIntegrity(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  // Automatically mount room-scoped live WebSocket route when @fastify/websocket is active.
  if (Boolean((app as { websocketServer?: unknown }).websocketServer)) {
    registerCollabIdeLiveRoutes(app, {
      service,
      live: deps.live,
      now: deps.now,
    });
  }
}
