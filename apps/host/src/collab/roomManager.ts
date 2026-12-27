import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import type {
  AgentSession,
  ParticipantStatus,
  RoomInvite,
  RoomParticipant,
  RoomRole,
  RoomState,
} from '@forge/protocol';
import { ForgeDb, generateToken, hashToken } from '../db/database.ts';
import { generateQrSvg } from './qr.ts';

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PARTICIPANT_COLORS = [
  '#3b82f6', // blue
  '#10b981', // emerald
  '#f59e0b', // amber
  '#ec4899', // pink
  '#8b5cf6', // violet
  '#06b6d4', // cyan
  '#f97316', // orange
  '#14b8a6', // teal
  '#ef4444', // rose
  '#6366f1', // indigo
];

export function normalizeRoomCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function generateRoomCode(): string {
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += ROOM_CODE_ALPHABET[bytes[i]! % ROOM_CODE_ALPHABET.length]!;
  }
  return out;
}

export function colorForId(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return PARTICIPANT_COLORS[hash % PARTICIPANT_COLORS.length]!;
}

function isPrivateLanIpv4(addr: string): boolean {
  if (addr.startsWith('192.168.')) return true;
  if (addr.startsWith('10.')) return true;
  const m = addr.match(/^172\.(\d+)\./);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

export function detectLanIpv4Addresses(): string[] {
  const interfaces = os.networkInterfaces();
  const preferred: string[] = [];
  const other: string[] = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (isPrivateLanIpv4(info.address)) {
        if (!preferred.includes(info.address)) preferred.push(info.address);
      } else if (!other.includes(info.address)) {
        other.push(info.address);
      }
    }
  }
  return [...preferred, ...other];
}

export function isHostRole(role: RoomRole): boolean {
  return role === 'host';
}

export function canEditorMutate(role: RoomRole): boolean {
  return role === 'host' || role === 'editor';
}

interface ParticipantSessionRecord {
  tokenHash: string;
  participantId: string;
  role: RoomRole;
  displayName: string;
  inviteId: string | null;
  revoked: boolean;
}

export interface ApprovalWaitOutcome {
  decision: 'approved' | 'denied';
  note: string | null;
  decidedBy: string;
}

interface ApprovalWaiter {
  resolve: (outcome: ApprovalWaitOutcome | 'timeout') => void;
  timer: NodeJS.Timeout;
}

export interface RoomManagerOptions {
  db: ForgeDb;
  port: number;
  lanEnabled?: boolean;
  publicOrigin?: string;
  roomCode?: string;
}

export class RoomManager {
  readonly roomCode: string;
  readonly lanEnabled: boolean;
  readonly port: number;
  readonly publicOrigin?: string;
  private readonly db: ForgeDb;
  private readonly participants = new Map<string, RoomParticipant>();
  private readonly participantSessions = new Map<string, ParticipantSessionRecord>();
  private readonly kickedParticipants = new Set<string>();
  private readonly kickListeners = new Set<(participantId: string) => void>();
  private readonly approvalWaiters = new Map<string, Set<ApprovalWaiter>>();
  private readonly agentIds = new Set<string>();

  constructor(opts: RoomManagerOptions) {
    this.db = opts.db;
    this.port = opts.port;
    this.lanEnabled = Boolean(opts.lanEnabled);
    this.publicOrigin = opts.publicOrigin;
    this.roomCode = normalizeRoomCode(opts.roomCode ?? generateRoomCode());

    const now = Date.now();
    this.participants.set('host', {
      id: 'host',
      displayName: 'Host',
      role: 'host',
      kind: 'human',
      color: '#3b82f6',
      activeView: 'mission',
      activeTaskId: null,
      status: 'active',
      connectedAt: now,
      lastSeenAt: now,
    });
  }

  onParticipantKicked(listener: (participantId: string) => void): () => void {
    this.kickListeners.add(listener);
    return () => this.kickListeners.delete(listener);
  }

  getLanAddresses(): string[] {
    return detectLanIpv4Addresses();
  }

  buildUrls(pathWithQuery = ''): { localUrl: string; lanUrls: string[] } {
    const localUrl = `http://127.0.0.1:${this.port}${pathWithQuery}`;
    const lanUrls = this.getLanAddresses().map((ip) => `http://${ip}:${this.port}${pathWithQuery}`);
    return { localUrl, lanUrls };
  }

  createInvite(role: Exclude<RoomRole, 'host'> = 'editor', ttlMinutes = 60): RoomInvite {
    const joinToken = generateToken('fj');
    const safeTtl = Math.max(1, Math.min(24 * 60, ttlMinutes));
    const expiresAt = Date.now() + safeTtl * 60_000;
    const id = randomUUID();
    const query = `/join?code=${encodeURIComponent(this.roomCode)}&token=${encodeURIComponent(joinToken)}`;
    const { localUrl, lanUrls } = this.buildUrls(query);
    const publicUrl = this.publicOrigin ? `${this.publicOrigin}${query}` : undefined;
    const qrTarget = publicUrl ?? (this.lanEnabled ? lanUrls[0] : undefined) ?? localUrl;
    // The built-in encoder supports payloads up to 134 bytes. Longer links are still copyable.
    const qrSvg = Buffer.byteLength(qrTarget, 'utf8') <= 134
      ? generateQrSvg(qrTarget, { ecLevel: 'M', sizePx: 220 })
      : '';

    this.db.createRoomInvite({
      id,
      roomCode: this.roomCode,
      tokenHash: hashToken(joinToken),
      role,
      expiresAt,
      createdAt: Date.now(),
    });

    return {
      roomCode: this.roomCode,
      joinToken,
      role,
      lanUrls,
      localUrl,
      publicUrl,
      expiresAt,
      qrSvg,
    };
  }

  revokeInvites(inviteId?: string): number {
    const count = this.db.revokeRoomInvites(inviteId);
    // Invalidate participant sessions tied to revoked invite(s)
    for (const [hash, rec] of this.participantSessions) {
      if (!inviteId || rec.inviteId === inviteId) {
        rec.revoked = true;
        this.participantSessions.delete(hash);
        const p = this.participants.get(rec.participantId);
        if (p && p.role !== 'host') {
          this.participants.delete(rec.participantId);
          this.kickedParticipants.add(rec.participantId);
          for (const listener of this.kickListeners) listener(rec.participantId);
        }
      }
    }
    return count;
  }

  joinWithInvite(joinToken: string, displayName: string, suppliedRoomCode?: string): {
    token: string;
    participant: RoomParticipant;
    room: RoomState;
  } | null {
    const trimmedToken = joinToken.trim();
    if (!trimmedToken) return null;

    const invite = this.db.findActiveRoomInviteByToken(trimmedToken);
    if (!invite) return null;

    // Enforce room boundary: an invite minted for room A can never join room B.
    if (normalizeRoomCode(invite.roomCode) !== this.roomCode) {
      return null;
    }

    if (suppliedRoomCode && normalizeRoomCode(suppliedRoomCode) !== this.roomCode) {
      return null;
    }

    const now = Date.now();
    const cleanName = displayName.trim().slice(0, 48) || (invite.role === 'viewer' ? 'Viewer' : 'Collaborator');
    const participantId = randomUUID();
    const participant: RoomParticipant = {
      id: participantId,
      displayName: cleanName,
      role: invite.role,
      kind: 'human',
      color: colorForId(participantId),
      activeView: 'mission',
      activeTaskId: null,
      status: 'active',
      connectedAt: now,
      lastSeenAt: now,
    };

    const sessionToken = generateToken('fp');
    this.participantSessions.set(hashToken(sessionToken), {
      tokenHash: hashToken(sessionToken),
      participantId,
      role: invite.role,
      displayName: cleanName,
      inviteId: invite.id,
      revoked: false,
    });
    this.participants.set(participantId, participant);
    this.db.incrementRoomInviteUsed(invite.id);

    return {
      token: sessionToken,
      participant,
      room: this.getRoomState(),
    };
  }

  resolveParticipantToken(token: string): RoomParticipant | null {
    if (!token) return null;
    const rec = this.participantSessions.get(hashToken(token));
    if (!rec || rec.revoked) return null;
    if (this.kickedParticipants.has(rec.participantId)) return null;
    const p = this.participants.get(rec.participantId);
    if (!p) return null;
    p.lastSeenAt = Date.now();
    return p;
  }

  getHostParticipant(displayName?: string): RoomParticipant {
    const host = this.participants.get('host')!;
    if (displayName && displayName.trim()) {
      host.displayName = displayName.trim().slice(0, 48);
    }
    host.status = 'active';
    host.lastSeenAt = Date.now();
    return host;
  }

  updatePresence(
    participantId: string,
    patch: { activeView?: string | null; activeTaskId?: string | null; status?: ParticipantStatus },
  ): RoomParticipant | null {
    const p = this.participants.get(participantId);
    if (!p) return null;
    if (patch.activeView !== undefined) p.activeView = patch.activeView;
    if (patch.activeTaskId !== undefined) p.activeTaskId = patch.activeTaskId;
    if (patch.status !== undefined) p.status = patch.status;
    p.lastSeenAt = Date.now();
    return p;
  }

  kickParticipant(participantId: string): boolean {
    if (participantId === 'host') return false;
    const existed = this.participants.delete(participantId);
    this.kickedParticipants.add(participantId);
    let revokedAny = false;
    for (const [hash, rec] of this.participantSessions) {
      if (rec.participantId === participantId) {
        rec.revoked = true;
        this.participantSessions.delete(hash);
        revokedAny = true;
      }
    }
    if (existed || revokedAny) {
      for (const listener of this.kickListeners) listener(participantId);
      return true;
    }
    return false;
  }

  syncAgentSessions(sessions: AgentSession[]): void {
    const activeIds = new Set<string>();
    const now = Date.now();
    for (const s of sessions) {
      const isLive = s.state === 'starting' || s.state === 'running' || s.state === 'waiting-input' || s.state === 'waiting-approval' || s.state === 'verifying';
      if (!isLive) continue;
      const id = `agent:${s.id}`;
      activeIds.add(id);
      this.agentIds.add(id);
      const status: ParticipantStatus =
        s.state === 'waiting-input' || s.state === 'waiting-approval'
          ? 'waiting'
          : 'working';
      const existing = this.participants.get(id);
      this.participants.set(id, {
        id,
        displayName: s.name,
        role: 'editor',
        kind: 'agent',
        color: existing?.color ?? colorForId(s.id),
        activeView: 'fleet',
        activeTaskId: s.taskId,
        status,
        connectedAt: existing?.connectedAt ?? s.startedAt,
        lastSeenAt: s.lastOutputAt ?? now,
      });
    }
    for (const id of [...this.agentIds]) {
      if (!activeIds.has(id)) {
        this.agentIds.delete(id);
        this.participants.delete(id);
      }
    }
  }

  listParticipants(): RoomParticipant[] {
    return [...this.participants.values()].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'human' ? -1 : 1;
      if (a.role === 'host' && b.role !== 'host') return -1;
      if (b.role === 'host' && a.role !== 'host') return 1;
      return a.connectedAt - b.connectedAt;
    });
  }

  getRoomState(): RoomState {
    return {
      roomCode: this.roomCode,
      lanEnabled: this.lanEnabled,
      publicOrigin: this.publicOrigin,
      participants: this.listParticipants(),
      invitesSummary: this.db.listRoomInvites(),
    };
  }

  // ---- Long-poll Approval Waiters ----
  waitForApproval(approvalId: string, timeoutMs: number): Promise<ApprovalWaitOutcome | 'timeout'> {
    const clamped = Math.max(50, Math.min(timeoutMs, 120_000));
    return new Promise((resolve) => {
      const waiter: ApprovalWaiter = {
        resolve,
        timer: setTimeout(() => {
          const set = this.approvalWaiters.get(approvalId);
          if (set) {
            set.delete(waiter);
            if (!set.size) this.approvalWaiters.delete(approvalId);
          }
          resolve('timeout');
        }, clamped),
      };
      waiter.timer.unref?.();
      let set = this.approvalWaiters.get(approvalId);
      if (!set) {
        set = new Set();
        this.approvalWaiters.set(approvalId, set);
      }
      set.add(waiter);
    });
  }

  resolveApprovalWaiter(approvalId: string, decision: 'approved' | 'denied', note: string | null, decidedBy: string): void {
    const set = this.approvalWaiters.get(approvalId);
    if (!set) return;
    this.approvalWaiters.delete(approvalId);
    for (const waiter of set) {
      clearTimeout(waiter.timer);
      waiter.resolve({ decision, note, decidedBy });
    }
  }

  close(): void {
    for (const [, set] of this.approvalWaiters) {
      for (const waiter of set) {
        clearTimeout(waiter.timer);
        waiter.resolve('timeout');
      }
    }
    this.approvalWaiters.clear();
  }
}
