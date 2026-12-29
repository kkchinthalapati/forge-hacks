import {
  parseCollabLiveServerMessage,
  type CollabLiveErrorCode,
  type CollabLiveServerMessage,
} from '../../../../packages/protocol/src/collabIdeLive.ts';
import type { CollabEvent } from '../../../../packages/protocol/src/collabIde.ts';

export type CollabLiveStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface CollabIdeLiveTransportOptions {
  roomId: string;
  getToken: () => string | null;
  initialCursor?: number;
  onEvent: (event: CollabEvent) => void | Promise<void>;
  onStatus: (status: CollabLiveStatus, detail?: string) => void;
  onError?: (code: CollabLiveErrorCode | 'DISCONNECTED' | 'PROTOCOL', message: string) => void;
  webSocketUrl?: string;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  pingMs?: number;
}

type ReplayFrame = {
  events: CollabEvent[];
  nextSeq: number;
  latestSeq: number;
  hasMore: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function cursorStorageKey(roomId: string): string {
  return `forge.collab.live.cursor.${roomId}`;
}

export class CollabIdeLiveTransport {
  private socket: WebSocket | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private authTimer: number | null = null;
  private appliedCursor: number;
  private readonly seenEvents = new Set<string>();
  private readonly options: CollabIdeLiveTransportOptions;
  private readonly pendingEventSeqs = new Set<number>();
  private highestCompletedSeq = 0;

  constructor(options: CollabIdeLiveTransportOptions) {
    this.options = options;
    const persisted = this.readPersistedCursor();
    this.appliedCursor = Math.max(
      0,
      Math.floor(options.initialCursor ?? 0),
      persisted,
    );
  }

  get cursor(): number {
    return this.appliedCursor;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  close(): void {
    this.stopped = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
  }

  sendPing(): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'ping' }));
    }
  }

  private readPersistedCursor(): number {
    try {
      const value = window.localStorage.getItem(cursorStorageKey(this.options.roomId));
      const parsed = value ? Number(value) : 0;
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    } catch {
      return 0;
    }
  }

  private persistCursor(next: number): void {
    if (next <= this.appliedCursor) return;
    this.appliedCursor = next;
    try {
      window.localStorage.setItem(cursorStorageKey(this.options.roomId), String(next));
    } catch {
      // Sequence recovery remains available in memory even when storage is unavailable.
    }
  }

  private resetCursor(): void {
    this.appliedCursor = 0;
    this.highestCompletedSeq = 0;
    this.seenEvents.clear();
    try {
      window.localStorage.setItem(cursorStorageKey(this.options.roomId), '0');
    } catch {
      // The in-memory cursor is what the next connection uses.
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    if (this.authTimer !== null) window.clearTimeout(this.authTimer);
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.authTimer = null;
  }

  private url(): string {
    if (this.options.webSocketUrl) return this.options.webSocketUrl;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/api/collab/rooms/${encodeURIComponent(this.options.roomId)}/live`;
  }

  private connect(): void {
    if (this.stopped) return;
    this.options.onStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url());
    } catch (error) {
      this.options.onError?.('DISCONNECTED', error instanceof Error ? error.message : 'Unable to open live connection');
      this.scheduleReconnect();
      return;
    }

    this.socket = socket;
    socket.onopen = () => {
      const token = this.options.getToken();
      if (!token) {
        this.options.onError?.('UNAUTHORIZED', 'No collaboration session token is available');
        socket.close();
        return;
      }
      socket.send(JSON.stringify({
        type: 'auth',
        token,
        roomId: this.options.roomId,
        sinceSeq: this.appliedCursor,
        limit: 100,
      }));
      this.authTimer = window.setTimeout(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.close();
          this.options.onError?.('DISCONNECTED', 'Live authentication timed out');
        }
      }, 5000);
    };

    socket.onmessage = (message) => {
      void this.handleMessage(message.data);
    };

    socket.onerror = () => {
      this.options.onError?.('DISCONNECTED', 'Live WebSocket transport error');
    };

    socket.onclose = () => {
      if (this.stopped) return;
      if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.authTimer !== null) window.clearTimeout(this.authTimer);
      this.authTimer = null;
      this.options.onStatus('disconnected');
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const min = this.options.reconnectMinMs ?? 500;
    const max = this.options.reconnectMaxMs ?? 15_000;
    const delay = Math.min(max, min * (2 ** this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private normalizeReplay(value: Record<string, unknown>): ReplayFrame | null {
    if (!Array.isArray(value.events) || !Number.isSafeInteger(value.nextSeq) ||
      !Number.isSafeInteger(value.latestSeq) || typeof value.hasMore !== 'boolean') {
      return null;
    }
    const events: CollabEvent[] = [];
    for (const candidate of value.events) {
      const parsed = parseCollabLiveServerMessage(JSON.stringify({ type: 'event', event: candidate }));
      if (!parsed || parsed.type !== 'event') return null;
      events.push(parsed.event);
    }
    return {
      events,
      nextSeq: value.nextSeq as number,
      latestSeq: value.latestSeq as number,
      hasMore: value.hasMore as boolean,
    };
  }

  private async handleMessage(raw: unknown): Promise<void> {
    let value: unknown;
    try {
      value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      this.options.onError?.('PROTOCOL', 'Received malformed live frame');
      return;
    }
    if (!isRecord(value) || typeof value.type !== 'string') {
      this.options.onError?.('PROTOCOL', 'Received malformed live frame');
      return;
    }

    if (value.type === 'ready') {
      this.reconnectAttempt = 0;
      if (this.authTimer !== null) window.clearTimeout(this.authTimer);
      this.authTimer = null;
      this.options.onStatus('connected');
      if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
      const pingMs = this.options.pingMs ?? 25_000;
      this.pingTimer = window.setInterval(() => this.sendPing(), pingMs);
      return;
    }

    if (value.type === 'pong') return;

    if (value.type === 'error') {
      const code = typeof value.code === 'string' ? value.code : 'INTERNAL_ERROR';
      const message = typeof value.message === 'string' ? value.message : 'Live transport error';
      if (code === 'INVALID_CURSOR') {
        // The host's log is shorter than our saved position (its data was reset): start over.
        this.resetCursor();
        return;
      }
      if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') {
        this.options.onError?.(code as CollabLiveErrorCode, message);
        this.stopReconnectAndClose();
      } else {
        this.options.onError?.(code as CollabLiveErrorCode, message);
      }
      return;
    }

    if (value.type === 'replay' || value.type === 'replay-complete' || value.type === 'replay_complete') {
      await this.handleReplay(value);
      return;
    }

    if (value.type === 'event') {
      const parsed = parseCollabLiveServerMessage(JSON.stringify(value));
      if (!parsed || parsed.type !== 'event') {
        this.options.onError?.('PROTOCOL', 'Received invalid durable event');
        return;
      }
      await this.applyEvent(parsed.event);
    }
  }

  private async handleReplay(value: Record<string, unknown>): Promise<void> {
    if (value.type === 'replay-complete') {
      const parsed = parseCollabLiveServerMessage(JSON.stringify(value));
      if (parsed?.type !== 'replay-complete') return;
      if (this.pendingEventSeqs.size === 0) this.persistCursor(parsed.nextSeq);
      if (parsed.hasMore && this.socket?.readyState === WebSocket.OPEN) {
        this.socket.send(JSON.stringify({ type: 'replay', sinceSeq: parsed.nextSeq, limit: 100 }));
      }
      return;
    }
    if (value.type === 'replay_complete') {
      const nextSeq = value.lastDeliveredSeq;
      if (typeof nextSeq === 'number' && Number.isSafeInteger(nextSeq) && this.pendingEventSeqs.size === 0) {
        this.persistCursor(nextSeq);
      }
      return;
    }

    const replay = this.normalizeReplay(value);
    if (!replay) {
      this.options.onError?.('PROTOCOL', 'Received invalid replay frame');
      return;
    }
    for (const event of replay.events) {
      await this.applyEvent(event);
    }
    if (replay.nextSeq > this.appliedCursor) this.persistCursor(replay.nextSeq);
    if (replay.hasMore && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'replay', sinceSeq: replay.nextSeq, limit: 100 }));
    }
  }

  private async applyEvent(event: CollabEvent): Promise<void> {
    if (event.seq <= this.appliedCursor) return;
    const dedupeKey = `${event.roomId}:${event.id}:${event.seq}`;
    if (this.seenEvents.has(dedupeKey)) return;
    this.seenEvents.add(dedupeKey);
    if (this.seenEvents.size > 2000) {
      const oldest = this.seenEvents.values().next().value;
      if (typeof oldest === 'string') this.seenEvents.delete(oldest);
    }
    this.pendingEventSeqs.add(event.seq);
    try {
      await this.options.onEvent(event);
      this.highestCompletedSeq = Math.max(this.highestCompletedSeq, event.seq);
    } catch (error) {
      this.options.onError?.(
        'INTERNAL_ERROR',
        error instanceof Error ? error.message : 'Failed to apply durable event',
      );
    } finally {
      this.pendingEventSeqs.delete(event.seq);
      if (this.pendingEventSeqs.size === 0) {
        this.persistCursor(this.highestCompletedSeq);
      }
    }
  }

  private stopReconnectAndClose(): void {
    this.stopped = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
  }
}

export function createCollabIdeLiveTransport(options: CollabIdeLiveTransportOptions): CollabIdeLiveTransport {
  return new CollabIdeLiveTransport(options);
}
