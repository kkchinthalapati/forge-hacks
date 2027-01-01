import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AcceptCollabInviteRequest,
  AcceptCollabInviteResponse,
  ApproveCollabCommentRequest,
  CollabAuditEntry,
  CollabAuditVerifyResult,
  CollabAuthContext,
  CollabBuffer,
  CollabComment,
  CollabContextNote,
  CollabContextNoteKind,
  CollabEvent,
  CollabEventReplayResponse,
  CollabEventType,
  CollabInvite,
  CollabInviteCreated,
  CollabMember,
  CollabPatchConflict,
  CollabPatchOperation,
  CollabPatchResult,
  CollabPinnedFile,
  CollabPosture,
  CollabPresence,
  CollabRole,
  CollabRoom,
  CollabRoomSnapshot,
  CollabSearchResult,
  CollabSession,
  CollabUndoRedoResult,
  CreateCollabBufferRequest,
  CreateCollabCommentRequest,
  CreateCollabContextNoteRequest,
  CreateCollabInviteRequest,
  CreateCollabPinnedFileRequest,
  CreateCollabRoomRequest,
  PatchCollabBufferRequest,
  UpdateCollabBufferPermissionsRequest,
  UpdateCollabCommentRequest,
  UpdateCollabMemberRequest,
  UpdateCollabPresenceRequest,
} from '../../../../packages/protocol/src/collabIde.ts';
import { isInternalSegment, normalizeRelPath, parseRelative } from '../fs/pathGuard.ts';
import { redactText } from '../runtime/redact.ts';
import { colorForId, generateRoomCode, normalizeRoomCode } from './roomManager.ts';

export const DEFAULT_COLLAB_POSTURE: CollabPosture = {
  localFirst: true,
  exposeLocalHostToInternet: false,
  sourceKeptLocalByDefault: true,
  shareConsentRequired: true,
  transport: 'local-only',
  relayConfigured: false,
  summary:
    'Local-first posture: source files stay local by default and require explicit host shareConsent before remote exposure. The local host is never exposed directly to the internet.',
};

const DEFAULT_PRESENCE_TTL_MS = 30_000;
const MAX_PRESENCE_TTL_MS = 300_000;
const DEFAULT_INVITE_TTL_MIN = 60;
const MAX_INVITE_TTL_MIN = 7 * 24 * 60;
const DEFAULT_SESSION_TTL_MIN = 12 * 60;
const MAX_LCS_CELLS = 250_000;

export class CollabIdeError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'CollabIdeError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeContentDigest(content: string): string {
  return `sha256:${sha256Hex(content)}`;
}

export function generateCollabToken(prefix: 'fci' | 'fcs'): string {
  return `${prefix}_${randomBytes(24).toString('base64url')}`;
}

export function normalizeCollabPath(raw: string): string {
  let segments: string[];
  try {
    segments = parseRelative(raw.trim());
  } catch (err) {
    throw new CollabIdeError(400, 'INVALID_PATH', err instanceof Error ? err.message : 'Invalid file path');
  }
  if (segments.length === 0) {
    throw new CollabIdeError(400, 'INVALID_PATH', 'File path must not be empty');
  }
  if (segments.some(isInternalSegment)) {
    throw new CollabIdeError(400, 'INVALID_PATH', 'Access to internal directory is not allowed');
  }
  return normalizeRelPath(segments.join('/'));
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function pathMatchesOwned(filePath: string, ownedPaths: readonly string[]): boolean {
  if (ownedPaths.length === 0) return true;
  const norm = normalizeRelPath(filePath);
  return ownedPaths.some((raw) => {
    const p = normalizeRelPath(raw);
    if (!p || p === '*' || p === '.') return true;
    if (p.endsWith('/**')) {
      const prefix = p.slice(0, -3).replace(/\/$/, '');
      return !prefix || norm === prefix || norm.startsWith(`${prefix}/`);
    }
    return norm === p || norm.startsWith(`${p}/`);
  });
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.split(/\r?\n/);
}

function joinLines(lines: readonly string[]): string {
  return lines.join('\n');
}

interface LineHunk {
  /** 0-indexed start line in base. */
  start: number;
  /** 0-indexed exclusive end line in base (`end === start` means pure insert). */
  end: number;
  lines: string[];
}

function computeLineHunks(base: readonly string[], target: readonly string[]): LineHunk[] {
  let prefix = 0;
  const minLen = Math.min(base.length, target.length);
  while (prefix < minLen && base[prefix] === target[prefix]) prefix += 1;

  let baseEnd = base.length;
  let targetEnd = target.length;
  while (baseEnd > prefix && targetEnd > prefix && base[baseEnd - 1] === target[targetEnd - 1]) {
    baseEnd -= 1;
    targetEnd -= 1;
  }

  if (prefix === baseEnd && prefix === targetEnd) return [];

  const bSlice = base.slice(prefix, baseEnd);
  const tSlice = target.slice(prefix, targetEnd);
  const m = bSlice.length;
  const n = tSlice.length;

  if (m === 0 || n === 0 || m * n > MAX_LCS_CELLS) {
    return [{ start: prefix, end: baseEnd, lines: [...tSlice] }];
  }

  // LCS DP table (Uint32Array for memory efficiency)
  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const rowOff = i * stride;
    const nextOff = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (bSlice[i] === tSlice[j]) {
        dp[rowOff + j] = (dp[nextOff + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextOff + j] ?? 0;
        const right = dp[rowOff + j + 1] ?? 0;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  // Extract common anchors and build minimal replacement/insert hunks
  const anchors: Array<{ bi: number; ti: number }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (bSlice[i] === tSlice[j]) {
      anchors.push({ bi: i, ti: j });
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
      i += 1;
    } else {
      j += 1;
    }
  }

  const hunks: LineHunk[] = [];
  let biPrev = 0;
  let tiPrev = 0;
  for (const a of anchors) {
    if (a.bi !== biPrev || a.ti !== tiPrev) {
      hunks.push({
        start: prefix + biPrev,
        end: prefix + a.bi,
        lines: tSlice.slice(tiPrev, a.ti),
      });
    }
    biPrev = a.bi + 1;
    tiPrev = a.ti + 1;
  }
  if (biPrev !== m || tiPrev !== n) {
    hunks.push({
      start: prefix + biPrev,
      end: prefix + m,
      lines: tSlice.slice(tiPrev, n),
    });
  }
  return hunks;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hunksOverlap(a: LineHunk, b: LineHunk): boolean {
  // Pure inserts at the exact same position overlap
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  // Pure insert strictly inside a replacement span overlaps; at boundary check carefully
  if (a.start === a.end) return a.start > b.start && a.start < b.end;
  if (b.start === b.end) return b.start > a.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

interface MergeResult {
  merged: string | null;
  conflicts: CollabPatchConflict[];
}

export function mergeThreeWay(baseContent: string, oursContent: string, theirsContent: string): MergeResult {
  if (oursContent === theirsContent) {
    return { merged: oursContent, conflicts: [] };
  }
  if (baseContent === oursContent) {
    return { merged: theirsContent, conflicts: [] };
  }
  if (baseContent === theirsContent) {
    return { merged: oursContent, conflicts: [] };
  }

  const base = splitLines(baseContent);
  const ours = splitLines(oursContent);
  const theirs = splitLines(theirsContent);

  const oursHunks = computeLineHunks(base, ours);
  const theirsHunks = computeLineHunks(base, theirs);

  const conflicts: CollabPatchConflict[] = [];
  const chosen: LineHunk[] = [];

  let oi = 0;
  let ti = 0;
  while (oi < oursHunks.length || ti < theirsHunks.length) {
    const oh = oursHunks[oi];
    const th = theirsHunks[ti];
    if (!oh) {
      chosen.push(th!);
      ti += 1;
      continue;
    }
    if (!th) {
      chosen.push(oh);
      oi += 1;
      continue;
    }

    if (!hunksOverlap(oh, th)) {
      if (oh.start < th.start || (oh.start === th.start && oh.end <= th.end)) {
        chosen.push(oh);
        oi += 1;
      } else {
        chosen.push(th);
        ti += 1;
      }
      continue;
    }

    // Overlapping hunks: identical change merges cleanly; otherwise explicit conflict
    if (oh.start === th.start && oh.end === th.end && arraysEqual(oh.lines, th.lines)) {
      chosen.push(oh);
    } else {
      const start = Math.min(oh.start, th.start);
      const end = Math.max(oh.end, th.end);
      conflicts.push({
        startLine: start + 1,
        endLine: Math.max(start + 1, end),
        baseLines: base.slice(start, end),
        oursLines: oh.lines,
        theirsLines: th.lines,
        reason: 'Concurrent edits modified overlapping lines.',
      });
    }
    oi += 1;
    ti += 1;
  }

  if (conflicts.length > 0) {
    return { merged: null, conflicts };
  }

  // Apply non-overlapping chosen hunks in order against base
  chosen.sort((a, b) => a.start - b.start || a.end - b.end);
  const out: string[] = [];
  let cursor = 0;
  for (const h of chosen) {
    while (cursor < h.start) {
      out.push(base[cursor]!);
      cursor += 1;
    }
    for (const line of h.lines) out.push(line);
    cursor = h.end;
  }
  while (cursor < base.length) {
    out.push(base[cursor]!);
    cursor += 1;
  }

  return { merged: joinLines(out), conflicts: [] };
}

export function applyPatchOperations(content: string, operations: readonly CollabPatchOperation[]): string {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new CollabIdeError(400, 'INVALID_PATCH', 'Patch must include at least one operation');
  }

  let current = content;
  for (const op of operations) {
    if (op.kind === 'set-content') {
      if (typeof op.content !== 'string') {
        throw new CollabIdeError(400, 'INVALID_PATCH', 'set-content operation requires string content');
      }
      current = op.content;
    } else if (op.kind === 'replace-range') {
      if (
        !Number.isInteger(op.start) ||
        !Number.isInteger(op.end) ||
        op.start < 0 ||
        op.end < op.start ||
        op.end > current.length ||
        typeof op.text !== 'string'
      ) {
        throw new CollabIdeError(400, 'INVALID_PATCH', 'replace-range bounds are out of range');
      }
      current = current.slice(0, op.start) + op.text + current.slice(op.end);
    } else if (op.kind === 'replace-lines') {
      if (
        !Number.isInteger(op.startLine) ||
        !Number.isInteger(op.endLine) ||
        op.startLine < 1 ||
        op.endLine < op.startLine - 1 ||
        !Array.isArray(op.lines)
      ) {
        throw new CollabIdeError(400, 'INVALID_PATCH', 'replace-lines bounds are invalid');
      }
      const lines = splitLines(current);
      const startIdx = Math.min(lines.length, op.startLine - 1);
      const endIdx = op.endLine < op.startLine ? startIdx : Math.min(lines.length, op.endLine);
      const safeLines = op.lines.map((l: unknown) => String(l));
      lines.splice(startIdx, endIdx - startIdx, ...safeLines);
      current = joinLines(lines);
    } else {
      throw new CollabIdeError(400, 'INVALID_PATCH', 'Unknown patch operation kind');
    }
  }
  return current;
}

function buildAuditEntryHash(parts: {
  prevHash: string;
  roomId: string;
  tenantId: string;
  actorId: string;
  action: string;
  targetType: string;
  targetId: string | null;
  detail: string;
  createdAt: number;
}): string {
  return sha256Hex(
    [
      parts.prevHash,
      parts.roomId,
      parts.tenantId,
      parts.actorId,
      parts.action,
      parts.targetType,
      parts.targetId ?? '',
      parts.detail,
      String(parts.createdAt),
    ].join('\x1f'),
  );
}

/**
 * Idempotently initializes all SQLite tables and indexes required by the Collaborative IDE & Team Management store.
 */
export function initCollabIdeTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS collab_ide_rooms (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      project_id TEXT,
      name TEXT NOT NULL,
      code TEXT NOT NULL,
      local_first INTEGER NOT NULL DEFAULT 1,
      share_consent_required INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS collab_ide_members (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT,
      role TEXT NOT NULL,
      color TEXT NOT NULL,
      owned_paths_json TEXT NOT NULL DEFAULT '[]',
      share_consent INTEGER NOT NULL DEFAULT 0,
      joined_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER,
      FOREIGN KEY (room_id) REFERENCES collab_ide_rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_invites (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL,
      label TEXT,
      created_by TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      max_uses INTEGER NOT NULL DEFAULT 10,
      used_count INTEGER NOT NULL DEFAULT 0,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES collab_ide_rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_sessions (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      client_id TEXT NOT NULL,
      invite_id TEXT,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      FOREIGN KEY (room_id) REFERENCES collab_ide_rooms(id) ON DELETE CASCADE,
      FOREIGN KEY (member_id) REFERENCES collab_ide_members(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      client_event_id TEXT,
      target_id TEXT,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(room_id, client_event_id)
    );

    CREATE TABLE IF NOT EXISTS collab_ide_buffers (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      project_id TEXT,
      task_id TEXT,
      file_path TEXT NOT NULL,
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      share_consent INTEGER NOT NULL DEFAULT 0,
      consent_granted_by TEXT,
      consent_granted_at INTEGER,
      locked_by_member_id TEXT,
      permitted_member_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_by TEXT NOT NULL,
      updated_by_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(room_id, file_path),
      FOREIGN KEY (room_id) REFERENCES collab_ide_rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_buffer_revisions (
      id TEXT PRIMARY KEY,
      buffer_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      prev_version INTEGER,
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      author_member_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      client_id TEXT NOT NULL,
      client_event_id TEXT,
      summary TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(buffer_id, version),
      FOREIGN KEY (buffer_id) REFERENCES collab_ide_buffers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_undo_stacks (
      stack_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id TEXT NOT NULL,
      buffer_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      before_content TEXT NOT NULL,
      after_content TEXT NOT NULL,
      before_digest TEXT NOT NULL,
      after_digest TEXT NOT NULL,
      undone INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (buffer_id) REFERENCES collab_ide_buffers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_presence (
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      color TEXT NOT NULL,
      client_id TEXT NOT NULL,
      active_file_path TEXT,
      cursor_json TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, member_id, client_id)
    );

    CREATE TABLE IF NOT EXISTS collab_ide_comments (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      project_id TEXT,
      mission_id TEXT,
      task_id TEXT,
      file_path TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      current_digest TEXT,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      author_role TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      stale INTEGER NOT NULL DEFAULT 0,
      approved_digest TEXT,
      approved_by TEXT,
      approved_at INTEGER,
      resolved_by TEXT,
      resolved_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES collab_ide_rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_pinned_files (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      project_id TEXT,
      mission_id TEXT,
      task_id TEXT,
      file_path TEXT NOT NULL,
      pinned_digest TEXT NOT NULL,
      current_digest TEXT NOT NULL,
      stale INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      share_consent INTEGER NOT NULL DEFAULT 0,
      pinned_by TEXT NOT NULL,
      pinned_by_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES collab_ide_rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_context_notes (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      project_id TEXT,
      mission_id TEXT,
      task_id TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      scope_paths_json TEXT NOT NULL DEFAULT '[]',
      from_name TEXT,
      to_name TEXT,
      branch_name TEXT,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      share_consent INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES collab_ide_rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collab_ide_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      room_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT,
      detail TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_collab_events_room_seq ON collab_ide_events (room_id, seq);
    CREATE INDEX IF NOT EXISTS idx_collab_buffers_room_path ON collab_ide_buffers (room_id, file_path);
    CREATE INDEX IF NOT EXISTS idx_collab_comments_room_file ON collab_ide_comments (room_id, file_path);
    CREATE INDEX IF NOT EXISTS idx_collab_pins_room_file ON collab_ide_pinned_files (room_id, file_path);
    CREATE INDEX IF NOT EXISTS idx_collab_notes_room_kind ON collab_ide_context_notes (room_id, kind);
    CREATE INDEX IF NOT EXISTS idx_collab_audit_room_seq ON collab_ide_audit (room_id, seq);
    CREATE INDEX IF NOT EXISTS idx_collab_undo_buf_client ON collab_ide_undo_stacks (buffer_id, client_id, undone, stack_seq);
    CREATE INDEX IF NOT EXISTS idx_collab_sessions_room ON collab_ide_sessions (room_id, revoked_at);
  `);
}

export interface CollabRevocationNotice {
  roomId: string;
  kind: 'session' | 'member' | 'invite' | 'room';
  sessionIds?: string[];
  memberId?: string;
  inviteId?: string;
  reason: string;
}

const FORBIDDEN_LIVE_PAYLOAD_KEYS = new Set([
  'content',
  'body',
  'patch',
  'operations',
  'beforeContent',
  'afterContent',
  'before_content',
  'after_content',
  'token',
  'sessionToken',
  'inviteToken',
  'tokenHash',
  'token_hash',
]);

function stripForbiddenPayloadKeys(payload: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (FORBIDDEN_LIVE_PAYLOAD_KEYS.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

export interface CollabIdeServiceOptions {
  /** Called whenever reviewed buffer content changes digest, so callers can invalidate task verification. */
  onReviewedContentChanged?: (taskId: string, filePath: string, newDigest: string) => void;
  /** Called whenever a durable collab event is appended. */
  onEvent?: (event: CollabEvent) => void;
  /** Override posture transport if an encrypted relay is configured. */
  posture?: Partial<CollabPosture>;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

const TRANSACTIONAL_WRITES = [
  'createRoom',
  'createInvite',
  'revokeInvite',
  'acceptInvite',
  'updateMember',
  'removeMember',
  'revokeSession',
  'createBuffer',
  'patchBuffer',
  'undoBuffer',
  'redoBuffer',
  'setBufferConsent',
  'updateBufferPermissions',
  'deleteBuffer',
  'updatePresence',
  'createComment',
  'updateComment',
  'approveComment',
  'deleteComment',
  'pinFile',
  'setPinnedFileConsent',
  'deletePinnedFile',
  'createContextNote',
  'setContextNoteConsent',
  'deleteContextNote',
] as const satisfies ReadonlyArray<keyof CollabIdeService>;

export class CollabIdeService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly onReviewedContentChanged?: (taskId: string, filePath: string, newDigest: string) => void;
  private readonly onEvent?: (event: CollabEvent) => void;
  private readonly eventListeners = new Set<(event: CollabEvent) => void>();
  private readonly revocationListeners = new Set<(notice: CollabRevocationNotice) => void>();
  private readonly posture: CollabPosture;
  private afterCommit: Array<() => void> | null = null;

  constructor(db: DatabaseSync, options: CollabIdeServiceOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => Date.now());
    this.onReviewedContentChanged = options.onReviewedContentChanged;
    this.onEvent = options.onEvent;
    this.posture = {
      ...DEFAULT_COLLAB_POSTURE,
      ...options.posture,
      localFirst: true,
      exposeLocalHostToInternet: false,
      sourceKeptLocalByDefault: true,
      shareConsentRequired: true,
    };
    initCollabIdeTables(db);

    // Every public write is all-or-nothing; subscribers only hear about it after commit.
    const methods = this as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of TRANSACTIONAL_WRITES) {
      const write = methods[name]!.bind(this);
      methods[name] = (...args: unknown[]) => this.inTransaction(() => write(...args));
    }
  }

  private inTransaction<T>(write: () => T): T {
    if (this.afterCommit) return write();
    const queue: Array<() => void> = [];
    this.afterCommit = queue;
    this.db.exec('SAVEPOINT collab_write');
    let result: T;
    try {
      result = write();
      this.db.exec('RELEASE collab_write');
    } catch (err) {
      this.db.exec('ROLLBACK TO collab_write; RELEASE collab_write');
      throw err;
    } finally {
      this.afterCommit = null;
    }
    for (const notify of queue) notify();
    return result;
  }

  private notifyAfterCommit(notify: () => void): void {
    if (this.afterCommit) this.afterCommit.push(notify);
    else notify();
  }

  getPosture(): CollabPosture {
    return { ...this.posture };
  }

  /** Subscribes to durable appended events with per-listener error isolation. */
  subscribeEvents(listener: (event: CollabEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  /** Subscribes to immediate session/member/invite/room revocation notifications. */
  subscribeRevocations(listener: (notice: CollabRevocationNotice) => void): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  /** Notifies live subscribers that a room has been closed so sockets disconnect cleanly. */
  notifyRoomClosed(roomId: string, reason = 'Room closed'): void {
    this.emitRevocation({ roomId, kind: 'room', reason });
  }

  /** Returns the current latest durable event seq for a room. */
  getLatestSeq(roomId: string): number {
    return this.latestSeqForRoom(roomId);
  }

  /** Returns the epoch ms expiry for a persisted session, or null for synthetic/missing sessions. */
  getSessionExpiry(sessionId: string): number | null {
    if (sessionId.startsWith('owner:')) return null;
    const row = this.db
      .prepare('SELECT expires_at FROM collab_ide_sessions WHERE id = ?')
      .get(sessionId) as { expires_at?: number } | undefined;
    return row?.expires_at !== undefined && row?.expires_at !== null ? Number(row.expires_at) : null;
  }

  /** Checks whether an auth context is still valid (room exists, member active, session unrevoked & unexpired). */
  isSessionActive(auth: CollabAuthContext): boolean {
    const room = this.getRoomById(auth.roomId);
    if (!room || room.tenantId !== auth.tenantId) return false;

    const memberRow = this.getMemberRow(auth.roomId, auth.memberId);
    if (!memberRow || (memberRow.revoked_at !== null && memberRow.revoked_at !== undefined)) {
      return false;
    }

    if (auth.sessionId.startsWith('owner:')) {
      return auth.role === 'host' && memberRow.role === 'host';
    }

    const row = this.db
      .prepare('SELECT room_id, tenant_id, member_id, revoked_at, expires_at FROM collab_ide_sessions WHERE id = ?')
      .get(auth.sessionId) as Record<string, unknown> | undefined;
    if (!row) return false;
    if (String(row.room_id) !== auth.roomId || String(row.tenant_id) !== auth.tenantId) return false;
    if (String(row.member_id) !== auth.memberId) return false;
    if (row.revoked_at !== null && row.revoked_at !== undefined) return false;
    if (Number(row.expires_at) <= this.now()) return false;
    return true;
  }

  /**
   * Authorizes and redacts a durable CollabEvent for a specific room subscriber.
   * Returns null when the event must be withheld from that subscriber (e.g. host-only admin events,
   * another member's session events, or unconsented context items). Never leaks source content.
   */
  filterEventForAuth(auth: CollabAuthContext, event: CollabEvent): CollabEvent | null {
    if (event.roomId !== auth.roomId || event.tenantId !== auth.tenantId) {
      return null;
    }

    const cleanPayload = stripForbiddenPayloadKeys(event.payload);

    // Host sees all room events (still scrubbed of any unexpected source-content keys).
    if (auth.role === 'host') {
      return { ...event, payload: cleanPayload };
    }

    // Host-only administrative events
    if (event.type === 'invite.created' || event.type === 'invite.revoked') {
      return null;
    }

    // Session events are only visible to the owning member (matches listSessions)
    if (event.type === 'session.created' || event.type === 'session.revoked') {
      const targetMemberId = typeof cleanPayload.memberId === 'string' ? cleanPayload.memberId : null;
      if (targetMemberId !== auth.memberId && event.actorId !== auth.memberId && event.targetId !== auth.sessionId) {
        return null;
      }
      return { ...event, payload: cleanPayload };
    }

    // Buffer events: preserve metadata-only updates without leaking summaries/content when unconsented.
    if (
      event.type === 'buffer.created' ||
      event.type === 'buffer.patched' ||
      event.type === 'buffer.merged' ||
      event.type === 'buffer.undone' ||
      event.type === 'buffer.redone' ||
      event.type === 'buffer.permissions_updated' ||
      event.type === 'buffer.deleted'
    ) {
      const consented = this.isBufferConsented(auth.roomId, event.targetId, cleanPayload);
      if (!consented) {
        delete cleanPayload.summary;
        cleanPayload.consentRequired = true;
      }
      return { ...event, payload: cleanPayload };
    }

    // Pinned context items: match listPinnedFiles (hide unconsented pins from non-hosts)
    if (event.type === 'context.pinned' || event.type === 'context.pin_stale' || event.type === 'context.pin_deleted') {
      const consented = this.isPinnedFileConsented(auth.roomId, event.targetId, cleanPayload);
      if (!consented) return null;
      return { ...event, payload: cleanPayload };
    }

    if (event.type === 'context.pin_consent_updated') {
      if (cleanPayload.shareConsent === false) {
        return { ...event, payload: { shareConsent: false } };
      }
      return { ...event, payload: cleanPayload };
    }

    // Context notes: match listContextNotes (hide unconsented notes from non-hosts)
    if (event.type === 'context.note_created' || event.type === 'context.note_deleted') {
      const consented = this.isContextNoteConsented(auth.roomId, event.targetId, cleanPayload);
      if (!consented) return null;
      return { ...event, payload: cleanPayload };
    }

    if (event.type === 'context.note_consent_updated') {
      return { ...event, payload: { shareConsent: Boolean(cleanPayload.shareConsent) } };
    }

    // Comments: strip approval note if the target buffer is not consented
    if (event.type === 'comment.approved') {
      const filePath = typeof cleanPayload.filePath === 'string' ? cleanPayload.filePath : null;
      if (filePath && !this.isBufferFileConsented(auth.roomId, filePath)) {
        delete cleanPayload.note;
        cleanPayload.consentRequired = true;
      }
      return { ...event, payload: cleanPayload };
    }

    return { ...event, payload: cleanPayload };
  }

  private emitRevocation(notice: CollabRevocationNotice): void {
    this.notifyAfterCommit(() => {
      for (const listener of [...this.revocationListeners]) {
        try {
          listener(notice);
        } catch {
          // Isolate subscriber failures
        }
      }
    });
  }

  private isBufferConsented(roomId: string, bufferId: string | null, payload: Record<string, unknown>): boolean {
    if (bufferId) {
      const row = this.db
        .prepare('SELECT share_consent FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
        .get(bufferId, roomId) as { share_consent?: number } | undefined;
      if (row) return Boolean(row.share_consent);
    }
    return payload.shareConsent === true;
  }

  private isBufferFileConsented(roomId: string, filePath: string): boolean {
    const row = this.db
      .prepare('SELECT share_consent FROM collab_ide_buffers WHERE room_id = ? AND file_path = ?')
      .get(roomId, filePath) as { share_consent?: number } | undefined;
    return row ? Boolean(row.share_consent) : true;
  }

  private isPinnedFileConsented(roomId: string, pinId: string | null, payload: Record<string, unknown>): boolean {
    if (pinId) {
      const row = this.db
        .prepare('SELECT share_consent FROM collab_ide_pinned_files WHERE id = ? AND room_id = ?')
        .get(pinId, roomId) as { share_consent?: number } | undefined;
      if (row) return Boolean(row.share_consent);
    }
    return payload.shareConsent === true;
  }

  private isContextNoteConsented(roomId: string, noteId: string | null, payload: Record<string, unknown>): boolean {
    if (noteId) {
      const row = this.db
        .prepare('SELECT share_consent FROM collab_ide_context_notes WHERE id = ? AND room_id = ?')
        .get(noteId, roomId) as { share_consent?: number } | undefined;
      if (row) return Boolean(row.share_consent);
    }
    return payload.shareConsent === true;
  }

  // ---- Mappers ----
  private mapRoom(r: Record<string, unknown>): CollabRoom {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      projectId: r.project_id ? String(r.project_id) : null,
      name: String(r.name),
      code: String(r.code),
      localFirst: true,
      shareConsentRequired: true,
      createdBy: String(r.created_by),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapMember(r: Record<string, unknown>): CollabMember {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      userId: String(r.user_id),
      displayName: String(r.display_name),
      email: r.email ? String(r.email) : null,
      role: r.role as CollabRole,
      color: String(r.color),
      ownedPaths: parseJson<string[]>(r.owned_paths_json, []),
      shareConsent: Boolean(r.share_consent),
      joinedAt: Number(r.joined_at),
      lastSeenAt: Number(r.last_seen_at),
      revokedAt: r.revoked_at !== null && r.revoked_at !== undefined ? Number(r.revoked_at) : null,
    };
  }

  private mapInvite(r: Record<string, unknown>): CollabInvite {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      role: r.role as Exclude<CollabRole, 'host'>,
      label: r.label ? String(r.label) : null,
      createdBy: String(r.created_by),
      expiresAt: Number(r.expires_at),
      maxUses: Number(r.max_uses),
      usedCount: Number(r.used_count),
      revokedAt: r.revoked_at !== null && r.revoked_at !== undefined ? Number(r.revoked_at) : null,
      createdAt: Number(r.created_at),
    };
  }

  private mapSession(r: Record<string, unknown>): CollabSession {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      memberId: String(r.member_id),
      userId: String(r.user_id),
      displayName: String(r.display_name),
      role: r.role as CollabRole,
      clientId: String(r.client_id),
      createdAt: Number(r.created_at),
      lastSeenAt: Number(r.last_seen_at),
      expiresAt: Number(r.expires_at),
      revokedAt: r.revoked_at !== null && r.revoked_at !== undefined ? Number(r.revoked_at) : null,
    };
  }

  private mapEvent(r: Record<string, unknown>): CollabEvent {
    return {
      seq: Number(r.seq),
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      type: r.type as CollabEventType,
      actorId: String(r.actor_id),
      actorName: String(r.actor_name),
      actorRole: r.actor_role as CollabRole,
      clientEventId: r.client_event_id ? String(r.client_event_id) : null,
      targetId: r.target_id ? String(r.target_id) : null,
      payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
      createdAt: Number(r.created_at),
    };
  }

  private mapBuffer(r: Record<string, unknown>, callerRole: CollabRole): CollabBuffer {
    const shareConsent = Boolean(r.share_consent);
    const redactForConsent = !shareConsent && callerRole !== 'host';
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      projectId: r.project_id ? String(r.project_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      filePath: String(r.file_path),
      content: redactForConsent ? '' : String(r.content),
      contentDigest: String(r.content_digest),
      version: Number(r.version),
      shareConsent,
      consentRequired: redactForConsent,
      consentGrantedBy: r.consent_granted_by ? String(r.consent_granted_by) : null,
      consentGrantedAt:
        r.consent_granted_at !== null && r.consent_granted_at !== undefined ? Number(r.consent_granted_at) : null,
      lockedByMemberId: r.locked_by_member_id ? String(r.locked_by_member_id) : null,
      permittedMemberIds: parseJson<string[]>(r.permitted_member_ids_json, []),
      updatedBy: String(r.updated_by),
      updatedByName: String(r.updated_by_name),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapPresence(r: Record<string, unknown>): CollabPresence {
    return {
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      memberId: String(r.member_id),
      userId: String(r.user_id),
      displayName: String(r.display_name),
      role: r.role as CollabRole,
      color: String(r.color),
      clientId: String(r.client_id),
      activeFilePath: r.active_file_path ? String(r.active_file_path) : null,
      cursor: parseJson(r.cursor_json, null),
      status: r.status as CollabPresence['status'],
      updatedAt: Number(r.updated_at),
      expiresAt: Number(r.expires_at),
    };
  }

  private mapComment(r: Record<string, unknown>): CollabComment {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      projectId: r.project_id ? String(r.project_id) : null,
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      filePath: String(r.file_path),
      contentDigest: String(r.content_digest),
      currentDigest: r.current_digest ? String(r.current_digest) : null,
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      authorId: String(r.author_id),
      authorName: String(r.author_name),
      authorRole: r.author_role as CollabRole,
      body: String(r.body),
      status: r.status as CollabComment['status'],
      stale: Boolean(r.stale),
      approvedDigest: r.approved_digest ? String(r.approved_digest) : null,
      approvedBy: r.approved_by ? String(r.approved_by) : null,
      approvedAt: r.approved_at !== null && r.approved_at !== undefined ? Number(r.approved_at) : null,
      resolvedBy: r.resolved_by ? String(r.resolved_by) : null,
      resolvedAt: r.resolved_at !== null && r.resolved_at !== undefined ? Number(r.resolved_at) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapPinnedFile(r: Record<string, unknown>): CollabPinnedFile {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      projectId: r.project_id ? String(r.project_id) : null,
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      filePath: String(r.file_path),
      pinnedDigest: String(r.pinned_digest),
      currentDigest: String(r.current_digest),
      stale: Boolean(r.stale),
      note: r.note ? String(r.note) : null,
      shareConsent: Boolean(r.share_consent),
      pinnedBy: String(r.pinned_by),
      pinnedByName: String(r.pinned_by_name),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapContextNote(r: Record<string, unknown>): CollabContextNote {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      projectId: r.project_id ? String(r.project_id) : null,
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      kind: r.kind as CollabContextNoteKind,
      title: String(r.title),
      body: String(r.body),
      tags: parseJson<string[]>(r.tags_json, []),
      scopePaths: parseJson<string[]>(r.scope_paths_json, []),
      fromName: r.from_name ? String(r.from_name) : null,
      toName: r.to_name ? String(r.to_name) : null,
      branchName: r.branch_name ? String(r.branch_name) : null,
      authorId: String(r.author_id),
      authorName: String(r.author_name),
      shareConsent: Boolean(r.share_consent),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapAudit(r: Record<string, unknown>): CollabAuditEntry {
    return {
      seq: Number(r.seq),
      id: String(r.id),
      roomId: String(r.room_id),
      tenantId: String(r.tenant_id),
      actorId: String(r.actor_id),
      actorName: String(r.actor_name),
      actorRole: r.actor_role as CollabRole,
      action: String(r.action),
      targetType: String(r.target_type),
      targetId: r.target_id ? String(r.target_id) : null,
      detail: String(r.detail),
      prevHash: String(r.prev_hash),
      entryHash: String(r.entry_hash),
      createdAt: Number(r.created_at),
    };
  }

  // ---- Internal Guards, Events & Audit ----
  private assertRoomBoundary(auth: CollabAuthContext, roomId: string): CollabRoom {
    if (auth.roomId !== roomId) {
      throw new CollabIdeError(403, 'CROSS_ROOM_ACCESS', 'Access to another room is forbidden');
    }
    const row = this.db.prepare('SELECT * FROM collab_ide_rooms WHERE id = ?').get(roomId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new CollabIdeError(404, 'ROOM_NOT_FOUND', `Room not found: ${roomId}`);
    }
    const room = this.mapRoom(row);
    if (room.tenantId !== auth.tenantId) {
      throw new CollabIdeError(403, 'CROSS_TENANT_ACCESS', 'Access to another tenant is forbidden');
    }
    return room;
  }

  private assertRole(auth: CollabAuthContext, allowed: readonly CollabRole[]): void {
    if (!allowed.includes(auth.role)) {
      throw new CollabIdeError(
        403,
        'ROLE_FORBIDDEN',
        `Role "${auth.role}" is not permitted to perform this action`,
      );
    }
  }

  private getMemberRow(roomId: string, memberId: string): Record<string, unknown> | undefined {
    return this.db
      .prepare('SELECT * FROM collab_ide_members WHERE room_id = ? AND id = ?')
      .get(roomId, memberId) as Record<string, unknown> | undefined;
  }

  private assertActiveMember(auth: CollabAuthContext): CollabMember {
    const row = this.getMemberRow(auth.roomId, auth.memberId);
    if (!row || row.revoked_at !== null) {
      throw new CollabIdeError(403, 'MEMBER_REVOKED', 'Membership is no longer active');
    }
    return this.mapMember(row);
  }

  /**
   * Finds the event an earlier attempt of the same write recorded. A clientEventId that already
   * belongs to a different member, target or kind of write is refused: treating it as a retry
   * would report success for a change that was never saved.
   */
  private findRetriedEvent(
    auth: CollabAuthContext,
    clientEventId: string | null | undefined,
    types: readonly CollabEventType[],
    targetId?: string,
  ): CollabEvent | null {
    if (!clientEventId || !clientEventId.trim()) return null;
    const row = this.db
      .prepare('SELECT * FROM collab_ide_events WHERE room_id = ? AND client_event_id = ?')
      .get(auth.roomId, clientEventId.trim()) as Record<string, unknown> | undefined;
    if (!row) return null;
    const event = this.mapEvent(row);
    const sameWrite =
      event.actorId === auth.memberId &&
      types.includes(event.type) &&
      (targetId === undefined || event.targetId === targetId);
    if (!sameWrite) {
      throw new CollabIdeError(
        409,
        'CLIENT_EVENT_ID_REUSED',
        'clientEventId was already used for a different change. Retry with a new one.',
      );
    }
    return event;
  }

  private latestSeqForRoom(roomId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM collab_ide_events WHERE room_id = ?')
      .get(roomId) as { max_seq?: number } | undefined;
    return Number(row?.max_seq ?? 0);
  }

  private appendEvent(
    auth: Pick<CollabAuthContext, 'roomId' | 'tenantId' | 'memberId' | 'displayName' | 'role'>,
    type: CollabEventType,
    targetId: string | null,
    payload: Record<string, unknown>,
    clientEventId?: string | null,
  ): CollabEvent {
    const id = randomUUID();
    const createdAt = this.now();
    const safeClientEventId = clientEventId && clientEventId.trim() ? clientEventId.trim() : null;
    const res = this.db
      .prepare(
        `INSERT INTO collab_ide_events (id, room_id, tenant_id, type, actor_id, actor_name, actor_role, client_event_id, target_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        auth.roomId,
        auth.tenantId,
        type,
        auth.memberId,
        auth.displayName,
        auth.role,
        safeClientEventId,
        targetId,
        JSON.stringify(payload),
        createdAt,
      );
    const seq = Number(res.lastInsertRowid);
    const event: CollabEvent = {
      seq,
      id,
      roomId: auth.roomId,
      tenantId: auth.tenantId,
      type,
      actorId: auth.memberId,
      actorName: auth.displayName,
      actorRole: auth.role,
      clientEventId: safeClientEventId,
      targetId,
      payload,
      createdAt,
    };
    this.notifyAfterCommit(() => this.emitEvent(event));
    return event;
  }

  private emitEvent(event: CollabEvent): void {
    if (this.onEvent) {
      try {
        this.onEvent(event);
      } catch {
        // Isolate subscriber failures so event persistence and other subscribers continue cleanly.
      }
    }
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures so one broken listener cannot affect others.
      }
    }
  }

  private appendAudit(
    auth: Pick<CollabAuthContext, 'roomId' | 'tenantId' | 'memberId' | 'displayName' | 'role'>,
    action: string,
    targetType: string,
    targetId: string | null,
    detail: string,
  ): CollabAuditEntry {
    const prevRow = this.db
      .prepare('SELECT entry_hash FROM collab_ide_audit WHERE room_id = ? ORDER BY seq DESC LIMIT 1')
      .get(auth.roomId) as { entry_hash?: string } | undefined;
    const prevHash = prevRow?.entry_hash ?? 'genesis';
    const createdAt = this.now();
    const safeDetail = redactText(detail);
    const id = randomUUID();
    const entryHash = buildAuditEntryHash({
      prevHash,
      roomId: auth.roomId,
      tenantId: auth.tenantId,
      actorId: auth.memberId,
      action,
      targetType,
      targetId,
      detail: safeDetail,
      createdAt,
    });
    const res = this.db
      .prepare(
        `INSERT INTO collab_ide_audit (id, room_id, tenant_id, actor_id, actor_name, actor_role, action, target_type, target_id, detail, prev_hash, entry_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        auth.roomId,
        auth.tenantId,
        auth.memberId,
        auth.displayName,
        auth.role,
        action,
        targetType,
        targetId,
        safeDetail,
        prevHash,
        entryHash,
        createdAt,
      );
    return {
      seq: Number(res.lastInsertRowid),
      id,
      roomId: auth.roomId,
      tenantId: auth.tenantId,
      actorId: auth.memberId,
      actorName: auth.displayName,
      actorRole: auth.role,
      action,
      targetType,
      targetId,
      detail: safeDetail,
      prevHash,
      entryHash,
      createdAt,
    };
  }

  private assertCanMutateBuffer(auth: CollabAuthContext, row: Record<string, unknown>): void {
    this.assertRole(auth, ['host', 'editor']);
    if (auth.role === 'host') return;

    const member = this.assertActiveMember(auth);
    const shareConsent = Boolean(row.share_consent);
    if (!shareConsent) {
      throw new CollabIdeError(
        403,
        'CONSENT_REQUIRED',
        'Host shareConsent is required before editing this local-first buffer',
      );
    }

    const lockedBy = row.locked_by_member_id ? String(row.locked_by_member_id) : null;
    if (lockedBy && lockedBy !== auth.memberId) {
      throw new CollabIdeError(403, 'FILE_LOCKED', 'This file is locked by another member');
    }

    const permitted = parseJson<string[]>(row.permitted_member_ids_json, []);
    if (permitted.length > 0 && !permitted.includes(auth.memberId)) {
      throw new CollabIdeError(403, 'FILE_PERMISSION_DENIED', 'You do not have permission to edit this file');
    }

    const filePath = String(row.file_path);
    if (member.ownedPaths.length > 0 && !pathMatchesOwned(filePath, member.ownedPaths)) {
      throw new CollabIdeError(
        403,
        'OWNERSHIP_DENIED',
        `File "${filePath}" is outside your owned paths (${member.ownedPaths.join(', ')})`,
      );
    }
  }

  private onBufferDigestChanged(
    auth: CollabAuthContext,
    bufferId: string,
    filePath: string,
    taskId: string | null,
    newDigest: string,
  ): void {
    const now = this.now();
    const invalidatedTaskIds = new Set<string>();
    if (taskId) invalidatedTaskIds.add(taskId);

    // Flag stale revision-aware comments bound to older digests
    const staleComments = this.db
      .prepare(
        `SELECT id, task_id FROM collab_ide_comments
         WHERE room_id = ? AND file_path = ? AND content_digest != ? AND stale = 0`,
      )
      .all(auth.roomId, filePath, newDigest) as Array<{ id: string; task_id: string | null }>;

    this.db
      .prepare(
        `UPDATE collab_ide_comments
         SET current_digest = ?, stale = CASE WHEN content_digest != ? THEN 1 ELSE 0 END, updated_at = ?
         WHERE room_id = ? AND file_path = ?`,
      )
      .run(newDigest, newDigest, now, auth.roomId, filePath);

    for (const c of staleComments) {
      if (c.task_id) invalidatedTaskIds.add(String(c.task_id));
      this.appendEvent(auth, 'comment.stale', String(c.id), { filePath, newDigest });
    }

    // Flag stale mission-pinned files
    const stalePins = this.db
      .prepare(
        `SELECT id, task_id, share_consent FROM collab_ide_pinned_files
         WHERE room_id = ? AND file_path = ? AND pinned_digest != ? AND stale = 0`,
      )
      .all(auth.roomId, filePath, newDigest) as Array<{ id: string; task_id: string | null; share_consent: number }>;

    this.db
      .prepare(
        `UPDATE collab_ide_pinned_files
         SET current_digest = ?, stale = CASE WHEN pinned_digest != ? THEN 1 ELSE 0 END, updated_at = ?
         WHERE room_id = ? AND file_path = ?`,
      )
      .run(newDigest, newDigest, now, auth.roomId, filePath);

    for (const p of stalePins) {
      if (p.task_id) invalidatedTaskIds.add(String(p.task_id));
      this.appendEvent(auth, 'context.pin_stale', String(p.id), {
        filePath,
        newDigest,
        shareConsent: Boolean(p.share_consent),
      });
    }

    // Fire verification invalidation hook for each affected task
    if (this.onReviewedContentChanged) {
      const onChanged = this.onReviewedContentChanged;
      for (const tid of invalidatedTaskIds) {
        this.notifyAfterCommit(() => onChanged(tid, filePath, newDigest));
      }
    }

    void bufferId;
  }

  // ---- Rooms & Bootstrap ----
  createRoom(
    input: CreateCollabRoomRequest & {
      hostUserId: string;
      hostDisplayName: string;
      hostEmail?: string | null;
      clientId?: string;
    },
  ): { room: CollabRoom; hostMember: CollabMember; hostSession: CollabSession; sessionToken: string; posture: CollabPosture } {
    const name = redactText(input.name.trim()).slice(0, 80);
    if (!name) throw new CollabIdeError(400, 'INVALID_ROOM_NAME', 'Room name is required');
    const tenantId = (input.tenantId?.trim() || 'local').slice(0, 64);
    const id = randomUUID();
    const code = normalizeRoomCode(generateRoomCode());
    const now = this.now();

    this.db
      .prepare(
        `INSERT INTO collab_ide_rooms (id, tenant_id, project_id, name, code, local_first, share_consent_required, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
      )
      .run(id, tenantId, input.projectId ?? null, name, code, input.hostUserId, now, now);

    const memberId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO collab_ide_members (id, room_id, tenant_id, user_id, display_name, email, role, color, owned_paths_json, share_consent, joined_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, 'host', ?, '[]', 1, ?, ?)`,
      )
      .run(
        memberId,
        id,
        tenantId,
        input.hostUserId,
        input.hostDisplayName.trim().slice(0, 48) || 'Host',
        input.hostEmail ?? null,
        colorForId(memberId),
        now,
        now,
      );

    const sessionToken = generateCollabToken('fcs');
    const sessionId = randomUUID();
    const expiresAt = now + DEFAULT_SESSION_TTL_MIN * 60_000;
    const clientId = input.clientId?.trim() || `host-${randomUUID().slice(0, 8)}`;

    this.db
      .prepare(
        `INSERT INTO collab_ide_sessions (id, room_id, tenant_id, member_id, user_id, display_name, role, client_id, invite_id, token_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'host', ?, NULL, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        id,
        tenantId,
        memberId,
        input.hostUserId,
        input.hostDisplayName.trim().slice(0, 48) || 'Host',
        clientId,
        sha256Hex(sessionToken),
        now,
        now,
        expiresAt,
      );

    const auth: CollabAuthContext = {
      sessionId,
      memberId,
      userId: input.hostUserId,
      displayName: input.hostDisplayName.trim().slice(0, 48) || 'Host',
      roomId: id,
      tenantId,
      role: 'host',
      clientId,
    };
    this.appendEvent(auth, 'room.created', id, { name, code, tenantId });
    this.appendAudit(auth, 'room.created', 'room', id, `Created local-first room "${name}" (${code})`);

    return {
      room: this.getRoomById(id)!,
      hostMember: this.mapMember(this.getMemberRow(id, memberId)!),
      hostSession: this.mapSession(
        this.db.prepare('SELECT * FROM collab_ide_sessions WHERE id = ?').get(sessionId) as Record<string, unknown>,
      ),
      sessionToken,
      posture: this.getPosture(),
    };
  }

  getRoomById(roomId: string): CollabRoom | null {
    const row = this.db.prepare('SELECT * FROM collab_ide_rooms WHERE id = ?').get(roomId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRoom(row) : null;
  }

  listRoomsForTenant(tenantId?: string): CollabRoom[] {
    const rows = (
      tenantId
        ? this.db.prepare('SELECT * FROM collab_ide_rooms WHERE tenant_id = ? ORDER BY updated_at DESC').all(tenantId)
        : this.db.prepare('SELECT * FROM collab_ide_rooms ORDER BY updated_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRoom(r));
  }

  ensureHostAuthForRoom(
    roomId: string,
    hostIdentity: { userId: string; displayName: string; clientId?: string } = { userId: 'host', displayName: 'Host' },
  ): CollabAuthContext {
    const room = this.getRoomById(roomId);
    if (!room) throw new CollabIdeError(404, 'ROOM_NOT_FOUND', `Room not found: ${roomId}`);
    const row = this.db
      .prepare(
        `SELECT * FROM collab_ide_members WHERE room_id = ? AND role = 'host' AND revoked_at IS NULL ORDER BY joined_at ASC LIMIT 1`,
      )
      .get(roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'HOST_MEMBER_MISSING', 'Room has no active host member');
    const member = this.mapMember(row);
    const sessionRow = this.db
      .prepare(
        `SELECT * FROM collab_ide_sessions WHERE room_id = ? AND member_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(roomId, member.id, this.now()) as Record<string, unknown> | undefined;
    return {
      sessionId: sessionRow ? String(sessionRow.id) : `owner:${member.id}`,
      memberId: member.id,
      userId: hostIdentity.userId,
      displayName: hostIdentity.displayName || member.displayName,
      roomId: room.id,
      tenantId: room.tenantId,
      role: 'host',
      clientId: hostIdentity.clientId ?? (sessionRow ? String(sessionRow.client_id) : 'host-owner'),
    };
  }

  // ---- Authentication & Session Resolution ----
  resolveSessionToken(token: string): CollabAuthContext | null {
    if (!token || !token.startsWith('fcs_')) return null;
    const hash = sha256Hex(token.trim());
    const row = this.db.prepare('SELECT * FROM collab_ide_sessions WHERE token_hash = ?').get(hash) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (row.revoked_at !== null && row.revoked_at !== undefined) return null;
    const now = this.now();
    if (Number(row.expires_at) <= now) return null;

    const memberRow = this.getMemberRow(String(row.room_id), String(row.member_id));
    if (!memberRow || (memberRow.revoked_at !== null && memberRow.revoked_at !== undefined)) return null;

    const room = this.getRoomById(String(row.room_id));
    if (!room || room.tenantId !== String(row.tenant_id)) return null;

    this.db.prepare('UPDATE collab_ide_sessions SET last_seen_at = ? WHERE id = ?').run(now, String(row.id));
    this.db.prepare('UPDATE collab_ide_members SET last_seen_at = ? WHERE id = ?').run(now, String(row.member_id));

    return {
      sessionId: String(row.id),
      memberId: String(row.member_id),
      userId: String(row.user_id),
      displayName: String(memberRow.display_name),
      roomId: String(row.room_id),
      tenantId: String(row.tenant_id),
      role: memberRow.role as CollabRole,
      clientId: String(row.client_id),
    };
  }

  // ---- Invitations (SHA-256 Hashed, Expiring, Revocable) ----
  createInvite(auth: CollabAuthContext, roomId: string, req: CreateCollabInviteRequest = {}): CollabInviteCreated {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const role: Exclude<CollabRole, 'host'> = req.role === 'viewer' ? 'viewer' : 'editor';
    const ttlMinutes = Math.max(1, Math.min(MAX_INVITE_TTL_MIN, Math.round(req.ttlMinutes ?? DEFAULT_INVITE_TTL_MIN)));
    const maxUses = Math.max(1, Math.min(500, Math.round(req.maxUses ?? 10)));
    const label = req.label ? redactText(req.label.trim()).slice(0, 80) : null;
    const token = generateCollabToken('fci');
    const id = randomUUID();
    const now = this.now();
    const expiresAt = now + ttlMinutes * 60_000;

    this.db
      .prepare(
        `INSERT INTO collab_ide_invites (id, room_id, tenant_id, token_hash, role, label, created_by, expires_at, max_uses, used_count, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
      )
      .run(id, roomId, auth.tenantId, sha256Hex(token), role, label, auth.memberId, expiresAt, maxUses, now);

    const invite = this.mapInvite(
      this.db.prepare('SELECT * FROM collab_ide_invites WHERE id = ?').get(id) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'invite.created', id, { role, expiresAt, maxUses, label });
    this.appendAudit(auth, 'invite.created', 'invite', id, `Created ${role} invite (ttl=${ttlMinutes}m, maxUses=${maxUses})`);

    return {
      invite,
      token,
      joinUrlHint: `/collab/join?room=${encodeURIComponent(roomId)}#token=${encodeURIComponent(token)}`,
    };
  }

  listInvites(auth: CollabAuthContext, roomId: string): CollabInvite[] {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);
    const rows = this.db
      .prepare('SELECT * FROM collab_ide_invites WHERE room_id = ? ORDER BY created_at DESC')
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapInvite(r));
  }

  /** Takes people out of the room list once their last session is revoked, instead of when their presence expires. */
  private clearSignedOutPresence(roomId: string, revokedAt: number): void {
    this.db
      .prepare(`DELETE FROM collab_ide_presence WHERE room_id = ?
        AND member_id IN (SELECT member_id FROM collab_ide_sessions WHERE room_id = ? AND revoked_at = ?)
        AND member_id NOT IN (SELECT member_id FROM collab_ide_sessions WHERE room_id = ? AND revoked_at IS NULL)`)
      .run(roomId, roomId, revokedAt, roomId);
  }

  revokeInvite(auth: CollabAuthContext, roomId: string, inviteId: string, revokeLinkedSessions = true): CollabInvite {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const row = this.db
      .prepare('SELECT * FROM collab_ide_invites WHERE id = ? AND room_id = ?')
      .get(inviteId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'INVITE_NOT_FOUND', `Invite not found: ${inviteId}`);

    const now = this.now();
    this.db.prepare('UPDATE collab_ide_invites SET revoked_at = ? WHERE id = ?').run(now, inviteId);

    let revokedSessions = 0;
    let revokedSessionIds: string[] = [];
    if (revokeLinkedSessions) {
      const linkedRows = this.db
        .prepare('SELECT id FROM collab_ide_sessions WHERE invite_id = ? AND revoked_at IS NULL')
        .all(inviteId) as Array<{ id: string }>;
      revokedSessionIds = linkedRows.map((r) => String(r.id));
      const res = this.db
        .prepare('UPDATE collab_ide_sessions SET revoked_at = ? WHERE invite_id = ? AND revoked_at IS NULL')
        .run(now, inviteId);
      revokedSessions = Number(res.changes ?? 0);
      this.clearSignedOutPresence(roomId, now);
    }

    const updated = this.mapInvite(
      this.db.prepare('SELECT * FROM collab_ide_invites WHERE id = ?').get(inviteId) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'invite.revoked', inviteId, { revokedSessions });
    this.appendAudit(auth, 'invite.revoked', 'invite', inviteId, `Revoked invite (revokedSessions=${revokedSessions})`);
    if (revokedSessionIds.length > 0) {
      this.emitRevocation({
        roomId,
        kind: 'invite',
        inviteId,
        sessionIds: revokedSessionIds,
        reason: 'Invite revoked',
      });
    }
    return updated;
  }

  acceptInvite(req: AcceptCollabInviteRequest): AcceptCollabInviteResponse {
    const rawToken = req.token?.trim();
    if (!rawToken) throw new CollabIdeError(400, 'INVALID_INVITE', 'Invite token is required');
    const displayName = req.displayName?.trim().slice(0, 48);
    if (!displayName) throw new CollabIdeError(400, 'INVALID_NAME', 'Display name is required');

    const row = this.db
      .prepare('SELECT * FROM collab_ide_invites WHERE token_hash = ?')
      .get(sha256Hex(rawToken)) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(401, 'INVITE_INVALID', 'Invite token is invalid');

    const now = this.now();
    if (row.revoked_at !== null && row.revoked_at !== undefined) {
      throw new CollabIdeError(403, 'INVITE_REVOKED', 'Invite token has been revoked');
    }
    if (Number(row.expires_at) <= now) {
      throw new CollabIdeError(403, 'INVITE_EXPIRED', 'Invite token has expired');
    }
    if (Number(row.used_count) >= Number(row.max_uses)) {
      throw new CollabIdeError(403, 'INVITE_EXHAUSTED', 'Invite token has reached its usage limit');
    }

    const roomId = String(row.room_id);
    if (req.roomId && req.roomId !== roomId) {
      throw new CollabIdeError(403, 'CROSS_ROOM_ACCESS', 'Invite does not belong to the requested room');
    }

    const room = this.getRoomById(roomId);
    if (!room) throw new CollabIdeError(404, 'ROOM_NOT_FOUND', 'Room no longer exists');

    const tenantId = String(row.tenant_id);
    const role = row.role as Exclude<CollabRole, 'host'>;
    const memberId = randomUUID();
    const userId = `u_${memberId.slice(0, 12)}`;
    const clientId = req.clientId?.trim().slice(0, 64) || `client-${randomUUID().slice(0, 8)}`;
    const sessionId = randomUUID();
    const sessionToken = generateCollabToken('fcs');
    const ttlMinutes = Math.max(5, Math.min(MAX_INVITE_TTL_MIN, Math.round(req.ttlMinutes ?? DEFAULT_SESSION_TTL_MIN)));
    const expiresAt = now + ttlMinutes * 60_000;

    this.db.prepare('UPDATE collab_ide_invites SET used_count = used_count + 1 WHERE id = ?').run(String(row.id));

    this.db
      .prepare(
        `INSERT INTO collab_ide_members (id, room_id, tenant_id, user_id, display_name, email, role, color, owned_paths_json, share_consent, joined_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?)`,
      )
      .run(memberId, roomId, tenantId, userId, displayName, req.email?.trim() || null, role, colorForId(memberId), now, now);

    this.db
      .prepare(
        `INSERT INTO collab_ide_sessions (id, room_id, tenant_id, member_id, user_id, display_name, role, client_id, invite_id, token_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        roomId,
        tenantId,
        memberId,
        userId,
        displayName,
        role,
        clientId,
        String(row.id),
        sha256Hex(sessionToken),
        now,
        now,
        expiresAt,
      );

    const auth: CollabAuthContext = {
      sessionId,
      memberId,
      userId,
      displayName,
      roomId,
      tenantId,
      role,
      clientId,
    };
    this.appendEvent(auth, 'member.joined', memberId, { displayName, role, inviteId: String(row.id) });
    this.appendEvent(auth, 'session.created', sessionId, { memberId, clientId, expiresAt });
    this.appendAudit(auth, 'invite.accepted', 'member', memberId, `${displayName} joined as ${role}`);

    return {
      sessionToken,
      session: this.mapSession(
        this.db.prepare('SELECT * FROM collab_ide_sessions WHERE id = ?').get(sessionId) as Record<string, unknown>,
      ),
      member: this.mapMember(this.getMemberRow(roomId, memberId)!),
      room,
      posture: this.getPosture(),
    };
  }

  // ---- Members & Roles ----
  listMembers(auth: CollabAuthContext, roomId: string): CollabMember[] {
    this.assertRoomBoundary(auth, roomId);
    const rows = this.db
      .prepare('SELECT * FROM collab_ide_members WHERE room_id = ? ORDER BY joined_at ASC')
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMember(r));
  }

  updateMember(
    auth: CollabAuthContext,
    roomId: string,
    memberId: string,
    patch: UpdateCollabMemberRequest,
  ): CollabMember {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const row = this.getMemberRow(roomId, memberId);
    if (!row) throw new CollabIdeError(404, 'MEMBER_NOT_FOUND', `Member not found: ${memberId}`);

    const current = this.mapMember(row);
    const nextRole = patch.role ?? current.role;
    const nextOwned = patch.ownedPaths
      ? patch.ownedPaths.map((p) => normalizeRelPath(p.trim())).filter(Boolean)
      : current.ownedPaths;
    const nextConsent = patch.shareConsent !== undefined ? patch.shareConsent : current.shareConsent;
    const nextName = patch.displayName ? patch.displayName.trim().slice(0, 48) : current.displayName;
    const now = this.now();

    this.db
      .prepare(
        `UPDATE collab_ide_members
         SET role = ?, owned_paths_json = ?, share_consent = ?, display_name = ?, last_seen_at = ?
         WHERE id = ? AND room_id = ?`,
      )
      .run(nextRole, JSON.stringify(nextOwned), nextConsent ? 1 : 0, nextName, now, memberId, roomId);

    this.db
      .prepare('UPDATE collab_ide_sessions SET role = ?, display_name = ? WHERE member_id = ? AND room_id = ?')
      .run(nextRole, nextName, memberId, roomId);

    const updated = this.mapMember(this.getMemberRow(roomId, memberId)!);
    this.appendEvent(auth, 'member.updated', memberId, {
      role: nextRole,
      ownedPaths: nextOwned,
      shareConsent: nextConsent,
    });
    this.appendAudit(
      auth,
      'member.updated',
      'member',
      memberId,
      `Updated member ${updated.displayName}: role=${nextRole}, ownedPaths=[${nextOwned.join(', ')}]`,
    );
    return updated;
  }

  removeMember(auth: CollabAuthContext, roomId: string, memberId: string): CollabMember {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const row = this.getMemberRow(roomId, memberId);
    if (!row) throw new CollabIdeError(404, 'MEMBER_NOT_FOUND', `Member not found: ${memberId}`);
    if (String(row.role) === 'host') {
      throw new CollabIdeError(400, 'CANNOT_REMOVE_HOST', 'Cannot remove the room host');
    }

    const now = this.now();
    const sessionRows = this.db
      .prepare('SELECT id FROM collab_ide_sessions WHERE member_id = ? AND room_id = ? AND revoked_at IS NULL')
      .all(memberId, roomId) as Array<{ id: string }>;
    const revokedSessionIds = sessionRows.map((r) => String(r.id));

    this.db
      .prepare('UPDATE collab_ide_members SET revoked_at = ? WHERE id = ? AND room_id = ?')
      .run(now, memberId, roomId);
    this.db
      .prepare('UPDATE collab_ide_sessions SET revoked_at = ? WHERE member_id = ? AND room_id = ? AND revoked_at IS NULL')
      .run(now, memberId, roomId);
    this.db.prepare('DELETE FROM collab_ide_presence WHERE member_id = ? AND room_id = ?').run(memberId, roomId);

    const updated = this.mapMember(this.getMemberRow(roomId, memberId)!);
    this.appendEvent(auth, 'member.removed', memberId, { displayName: updated.displayName });
    this.appendAudit(auth, 'member.removed', 'member', memberId, `Removed member ${updated.displayName} and revoked sessions`);
    this.emitRevocation({
      roomId,
      kind: 'member',
      memberId,
      sessionIds: revokedSessionIds,
      reason: 'Removed from room',
    });
    return updated;
  }

  // ---- Sessions ----
  listSessions(auth: CollabAuthContext, roomId: string): CollabSession[] {
    this.assertRoomBoundary(auth, roomId);
    const rows = (
      auth.role === 'host'
        ? this.db.prepare('SELECT * FROM collab_ide_sessions WHERE room_id = ? ORDER BY created_at DESC').all(roomId)
        : this.db
            .prepare('SELECT * FROM collab_ide_sessions WHERE room_id = ? AND member_id = ? ORDER BY created_at DESC')
            .all(roomId, auth.memberId)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  revokeSession(auth: CollabAuthContext, roomId: string, sessionId: string): CollabSession {
    this.assertRoomBoundary(auth, roomId);
    const row = this.db
      .prepare('SELECT * FROM collab_ide_sessions WHERE id = ? AND room_id = ?')
      .get(sessionId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'SESSION_NOT_FOUND', `Session not found: ${sessionId}`);

    if (auth.role !== 'host' && String(row.member_id) !== auth.memberId) {
      throw new CollabIdeError(403, 'ROLE_FORBIDDEN', 'Only host can revoke other members sessions');
    }

    const now = this.now();
    this.db
      .prepare('UPDATE collab_ide_sessions SET revoked_at = ? WHERE id = ? AND room_id = ?')
      .run(now, sessionId, roomId);
    this.clearSignedOutPresence(roomId, now);
    const updated = this.mapSession(
      this.db.prepare('SELECT * FROM collab_ide_sessions WHERE id = ?').get(sessionId) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'session.revoked', sessionId, { memberId: updated.memberId });
    this.appendAudit(auth, 'session.revoked', 'session', sessionId, `Revoked session for ${updated.displayName}`);
    this.emitRevocation({
      roomId,
      kind: 'session',
      sessionIds: [sessionId],
      memberId: updated.memberId,
      reason: 'Session revoked',
    });
    return updated;
  }

  // ---- Durable Ordered Event Replay ----
  replayEvents(
    auth: CollabAuthContext,
    roomId: string,
    opts: { sinceSeq?: number; limit?: number } = {},
  ): CollabEventReplayResponse {
    this.assertRoomBoundary(auth, roomId);
    const sinceSeq = Math.max(0, Math.floor(opts.sinceSeq ?? 0));
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));

    const rows = this.db
      .prepare(
        `SELECT * FROM collab_ide_events
         WHERE room_id = ? AND tenant_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(roomId, auth.tenantId, sinceSeq, limit + 1) as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const events = slice.map((r) => this.mapEvent(r));
    const latestSeq = this.latestSeqForRoom(roomId);
    const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : sinceSeq;

    return { events, nextSeq, latestSeq, hasMore };
  }

  // ---- Shared Buffers, Conflict-Safe Sync & Undo/Redo ----
  createBuffer(auth: CollabAuthContext, roomId: string, req: CreateCollabBufferRequest): CollabBuffer {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host', 'editor']);

    const filePath = normalizeCollabPath(req.filePath);
    const existing = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE room_id = ? AND file_path = ?')
      .get(roomId, filePath) as Record<string, unknown> | undefined;
    if (existing) {
      return this.mapBuffer(existing, auth.role);
    }

    const dup = this.findRetriedEvent(auth, req.clientEventId, ['buffer.created']);
    if (dup && dup.targetId) {
      const row = this.db
        .prepare('SELECT * FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
        .get(dup.targetId, roomId) as Record<string, unknown> | undefined;
      if (row) return this.mapBuffer(row, auth.role);
    }

    const content = typeof req.content === 'string' ? req.content : '';
    const contentDigest = computeContentDigest(content);
    // Source stays local by default: only host can explicitly grant shareConsent on create
    const shareConsent = auth.role === 'host' ? Boolean(req.shareConsent) : false;
    const id = randomUUID();
    const now = this.now();
    const permitted = Array.isArray(req.permittedMemberIds) ? req.permittedMemberIds : [];

    this.db
      .prepare(
        `INSERT INTO collab_ide_buffers (
           id, room_id, tenant_id, project_id, task_id, file_path, content, content_digest, version,
           share_consent, consent_granted_by, consent_granted_at, locked_by_member_id, permitted_member_ids_json,
           updated_by, updated_by_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        roomId,
        auth.tenantId,
        req.projectId ?? null,
        req.taskId ?? null,
        filePath,
        content,
        contentDigest,
        shareConsent ? 1 : 0,
        shareConsent ? auth.memberId : null,
        shareConsent ? now : null,
        req.lockedByMemberId ?? null,
        JSON.stringify(permitted),
        auth.memberId,
        auth.displayName,
        now,
        now,
      );

    this.db
      .prepare(
        `INSERT INTO collab_ide_buffer_revisions (
           id, buffer_id, room_id, tenant_id, version, prev_version, content, content_digest,
           author_member_id, author_name, client_id, client_event_id, summary, created_at
         ) VALUES (?, ?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        id,
        roomId,
        auth.tenantId,
        content,
        contentDigest,
        auth.memberId,
        auth.displayName,
        auth.clientId,
        req.clientEventId ?? null,
        'Initial buffer',
        now,
      );

    this.appendEvent(
      auth,
      'buffer.created',
      id,
      { filePath, version: 1, contentDigest, shareConsent, taskId: req.taskId ?? null },
      req.clientEventId,
    );
    this.appendAudit(auth, 'buffer.created', 'buffer', id, `Created buffer ${filePath} (shareConsent=${shareConsent})`);

    const row = this.db.prepare('SELECT * FROM collab_ide_buffers WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapBuffer(row, auth.role);
  }

  listBuffers(auth: CollabAuthContext, roomId: string): CollabBuffer[] {
    this.assertRoomBoundary(auth, roomId);
    const rows = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE room_id = ? ORDER BY file_path ASC')
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapBuffer(r, auth.role));
  }

  getBuffer(auth: CollabAuthContext, roomId: string, bufferId: string): CollabBuffer {
    this.assertRoomBoundary(auth, roomId);
    const row = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
      .get(bufferId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'BUFFER_NOT_FOUND', `Buffer not found: ${bufferId}`);
    return this.mapBuffer(row, auth.role);
  }

  patchBuffer(
    auth: CollabAuthContext,
    roomId: string,
    bufferId: string,
    req: PatchCollabBufferRequest,
  ): CollabPatchResult {
    this.assertRoomBoundary(auth, roomId);
    const row = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
      .get(bufferId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'BUFFER_NOT_FOUND', `Buffer not found: ${bufferId}`);

    this.assertCanMutateBuffer(auth, row);

    // Deduplicate retries via clientEventId before mutating
    const existingEvent = this.findRetriedEvent(
      auth,
      req.clientEventId,
      ['buffer.patched', 'buffer.merged'],
      bufferId,
    );
    if (existingEvent) {
      return {
        status: 'duplicate',
        buffer: this.mapBuffer(row, auth.role),
        seq: existingEvent.seq,
        event: existingEvent,
        undoRevisionId: null,
        conflicts: [],
      };
    }

    const currentVersion = Number(row.version);
    const currentContent = String(row.content);
    const currentDigest = String(row.content_digest);
    const filePath = String(row.file_path);
    const taskId = req.taskId ?? (row.task_id ? String(row.task_id) : null);
    const clientId = req.clientId?.trim() || auth.clientId;

    if (!Number.isInteger(req.baseVersion) || req.baseVersion < 1 || req.baseVersion > currentVersion) {
      throw new CollabIdeError(
        409,
        'INVALID_BASE_VERSION',
        `baseVersion ${req.baseVersion} is out of range (current version is ${currentVersion})`,
      );
    }

    let nextContent: string;
    let status: 'applied' | 'merged' = 'applied';

    if (req.baseVersion === currentVersion) {
      nextContent = applyPatchOperations(currentContent, req.operations);
    } else {
      const baseRow = this.db
        .prepare('SELECT content FROM collab_ide_buffer_revisions WHERE buffer_id = ? AND version = ?')
        .get(bufferId, req.baseVersion) as { content?: string } | undefined;
      if (!baseRow || typeof baseRow.content !== 'string') {
        throw new CollabIdeError(
          409,
          'MISSING_BASE_REVISION',
          `Cannot merge from missing base revision ${req.baseVersion}`,
        );
      }
      const baseContent = baseRow.content;
      const theirsContent = applyPatchOperations(baseContent, req.operations);
      const merge = mergeThreeWay(baseContent, currentContent, theirsContent);
      if (merge.conflicts.length > 0 || merge.merged === null) {
        return {
          status: 'conflict',
          buffer: this.mapBuffer(row, auth.role),
          seq: this.latestSeqForRoom(roomId),
          event: null,
          undoRevisionId: null,
          conflicts: merge.conflicts,
          reason: `Patch conflicts with changes since version ${req.baseVersion}`,
        };
      }
      nextContent = merge.merged;
      status = 'merged';
    }

    const nextDigest = computeContentDigest(nextContent);
    const nextVersion = currentVersion + 1;
    const now = this.now();
    const revisionId = randomUUID();
    const summary = req.summary ? redactText(req.summary).slice(0, 120) : null;

    this.db
      .prepare(
        `UPDATE collab_ide_buffers
         SET content = ?, content_digest = ?, version = ?, task_id = ?, updated_by = ?, updated_by_name = ?, updated_at = ?
         WHERE id = ? AND room_id = ?`,
      )
      .run(nextContent, nextDigest, nextVersion, taskId, auth.memberId, auth.displayName, now, bufferId, roomId);

    this.db
      .prepare(
        `INSERT INTO collab_ide_buffer_revisions (
           id, buffer_id, room_id, tenant_id, version, prev_version, content, content_digest,
           author_member_id, author_name, client_id, client_event_id, summary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revisionId,
        bufferId,
        roomId,
        auth.tenantId,
        nextVersion,
        currentVersion,
        nextContent,
        nextDigest,
        auth.memberId,
        auth.displayName,
        clientId,
        req.clientEventId ?? null,
        summary,
        now,
      );

    // Clear previously undone entries for this client (new branch of edits) and push undo entry
    this.db
      .prepare('DELETE FROM collab_ide_undo_stacks WHERE buffer_id = ? AND client_id = ? AND undone = 1')
      .run(bufferId, clientId);
    this.db
      .prepare(
        `INSERT INTO collab_ide_undo_stacks (
           revision_id, buffer_id, room_id, tenant_id, client_id, member_id,
           before_content, after_content, before_digest, after_digest, undone, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        revisionId,
        bufferId,
        roomId,
        auth.tenantId,
        clientId,
        auth.memberId,
        currentContent,
        nextContent,
        currentDigest,
        nextDigest,
        now,
      );

    const event = this.appendEvent(
      auth,
      status === 'merged' ? 'buffer.merged' : 'buffer.patched',
      bufferId,
      {
        filePath,
        baseVersion: req.baseVersion,
        version: nextVersion,
        contentDigest: nextDigest,
        clientId,
        summary,
      },
      req.clientEventId,
    );

    if (nextDigest !== currentDigest) {
      this.onBufferDigestChanged(auth, bufferId, filePath, taskId, nextDigest);
    }

    const updatedRow = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE id = ?')
      .get(bufferId) as Record<string, unknown>;

    return {
      status,
      buffer: this.mapBuffer(updatedRow, auth.role),
      seq: event.seq,
      event,
      undoRevisionId: revisionId,
      conflicts: [],
    };
  }

  undoBuffer(auth: CollabAuthContext, roomId: string, bufferId: string, clientId?: string): CollabUndoRedoResult {
    this.assertRoomBoundary(auth, roomId);
    const row = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
      .get(bufferId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'BUFFER_NOT_FOUND', `Buffer not found: ${bufferId}`);
    this.assertCanMutateBuffer(auth, row);

    const targetClientId = clientId?.trim() || auth.clientId;
    const stackRow = this.db
      .prepare(
        `SELECT * FROM collab_ide_undo_stacks
         WHERE buffer_id = ? AND room_id = ? AND client_id = ? AND undone = 0
         ORDER BY stack_seq DESC LIMIT 1`,
      )
      .get(bufferId, roomId, targetClientId) as Record<string, unknown> | undefined;

    if (!stackRow) {
      return { status: 'noop', buffer: this.mapBuffer(row, auth.role), revisionId: null, seq: null };
    }

    const currentContent = String(row.content);
    const currentVersion = Number(row.version);
    const currentDigest = String(row.content_digest);
    const afterContent = String(stackRow.after_content);
    const beforeContent = String(stackRow.before_content);

    const merge = mergeThreeWay(afterContent, currentContent, beforeContent);
    if (merge.conflicts.length > 0 || merge.merged === null) {
      return {
        status: 'conflict',
        buffer: this.mapBuffer(row, auth.role),
        revisionId: String(stackRow.revision_id),
        seq: this.latestSeqForRoom(roomId),
        conflicts: merge.conflicts,
        reason: 'Undo conflicts with newer edits on the same lines',
      };
    }

    const nextContent = merge.merged;
    const nextDigest = computeContentDigest(nextContent);
    const nextVersion = currentVersion + 1;
    const now = this.now();
    const revId = randomUUID();
    const filePath = String(row.file_path);
    const taskId = row.task_id ? String(row.task_id) : null;

    this.db
      .prepare(
        `UPDATE collab_ide_buffers
         SET content = ?, content_digest = ?, version = ?, updated_by = ?, updated_by_name = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextContent, nextDigest, nextVersion, auth.memberId, auth.displayName, now, bufferId);

    this.db
      .prepare(
        `INSERT INTO collab_ide_buffer_revisions (
           id, buffer_id, room_id, tenant_id, version, prev_version, content, content_digest,
           author_member_id, author_name, client_id, client_event_id, summary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'Undo', ?)`,
      )
      .run(revId, bufferId, roomId, auth.tenantId, nextVersion, currentVersion, nextContent, nextDigest, auth.memberId, auth.displayName, targetClientId, now);

    this.db
      .prepare('UPDATE collab_ide_undo_stacks SET undone = 1 WHERE stack_seq = ?')
      .run(Number(stackRow.stack_seq));

    const event = this.appendEvent(auth, 'buffer.undone', bufferId, {
      filePath,
      version: nextVersion,
      contentDigest: nextDigest,
      undoneRevisionId: String(stackRow.revision_id),
      clientId: targetClientId,
    });

    if (nextDigest !== currentDigest) {
      this.onBufferDigestChanged(auth, bufferId, filePath, taskId, nextDigest);
    }

    const updated = this.db.prepare('SELECT * FROM collab_ide_buffers WHERE id = ?').get(bufferId) as Record<string, unknown>;
    return { status: 'undone', buffer: this.mapBuffer(updated, auth.role), revisionId: String(stackRow.revision_id), seq: event.seq };
  }

  redoBuffer(auth: CollabAuthContext, roomId: string, bufferId: string, clientId?: string): CollabUndoRedoResult {
    this.assertRoomBoundary(auth, roomId);
    const row = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
      .get(bufferId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'BUFFER_NOT_FOUND', `Buffer not found: ${bufferId}`);
    this.assertCanMutateBuffer(auth, row);

    const targetClientId = clientId?.trim() || auth.clientId;
    const stackRow = this.db
      .prepare(
        `SELECT * FROM collab_ide_undo_stacks
         WHERE buffer_id = ? AND room_id = ? AND client_id = ? AND undone = 1
         ORDER BY stack_seq ASC LIMIT 1`,
      )
      .get(bufferId, roomId, targetClientId) as Record<string, unknown> | undefined;

    if (!stackRow) {
      return { status: 'noop', buffer: this.mapBuffer(row, auth.role), revisionId: null, seq: null };
    }

    const currentContent = String(row.content);
    const currentVersion = Number(row.version);
    const currentDigest = String(row.content_digest);
    const beforeContent = String(stackRow.before_content);
    const afterContent = String(stackRow.after_content);

    const merge = mergeThreeWay(beforeContent, currentContent, afterContent);
    if (merge.conflicts.length > 0 || merge.merged === null) {
      return {
        status: 'conflict',
        buffer: this.mapBuffer(row, auth.role),
        revisionId: String(stackRow.revision_id),
        seq: this.latestSeqForRoom(roomId),
        conflicts: merge.conflicts,
        reason: 'Redo conflicts with newer edits on the same lines',
      };
    }

    const nextContent = merge.merged;
    const nextDigest = computeContentDigest(nextContent);
    const nextVersion = currentVersion + 1;
    const now = this.now();
    const filePath = String(row.file_path);
    const taskId = row.task_id ? String(row.task_id) : null;

    this.db
      .prepare(
        `UPDATE collab_ide_buffers
         SET content = ?, content_digest = ?, version = ?, updated_by = ?, updated_by_name = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextContent, nextDigest, nextVersion, auth.memberId, auth.displayName, now, bufferId);

    this.db
      .prepare(
        `INSERT INTO collab_ide_buffer_revisions (
           id, buffer_id, room_id, tenant_id, version, prev_version, content, content_digest,
           author_member_id, author_name, client_id, client_event_id, summary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'Redo', ?)`,
      )
      .run(randomUUID(), bufferId, roomId, auth.tenantId, nextVersion, currentVersion, nextContent, nextDigest, auth.memberId, auth.displayName, targetClientId, now);

    this.db
      .prepare('UPDATE collab_ide_undo_stacks SET undone = 0 WHERE stack_seq = ?')
      .run(Number(stackRow.stack_seq));

    const event = this.appendEvent(auth, 'buffer.redone', bufferId, {
      filePath,
      version: nextVersion,
      contentDigest: nextDigest,
      redoneRevisionId: String(stackRow.revision_id),
      clientId: targetClientId,
    });

    if (nextDigest !== currentDigest) {
      this.onBufferDigestChanged(auth, bufferId, filePath, taskId, nextDigest);
    }

    const updated = this.db.prepare('SELECT * FROM collab_ide_buffers WHERE id = ?').get(bufferId) as Record<string, unknown>;
    return { status: 'redone', buffer: this.mapBuffer(updated, auth.role), revisionId: String(stackRow.revision_id), seq: event.seq };
  }

  setBufferConsent(auth: CollabAuthContext, roomId: string, bufferId: string, shareConsent: boolean): CollabBuffer {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const row = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
      .get(bufferId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'BUFFER_NOT_FOUND', `Buffer not found: ${bufferId}`);

    const now = this.now();
    this.db
      .prepare(
        `UPDATE collab_ide_buffers
         SET share_consent = ?, consent_granted_by = ?, consent_granted_at = ?, updated_at = ?
         WHERE id = ? AND room_id = ?`,
      )
      .run(shareConsent ? 1 : 0, shareConsent ? auth.memberId : null, shareConsent ? now : null, now, bufferId, roomId);

    const updated = this.mapBuffer(
      this.db.prepare('SELECT * FROM collab_ide_buffers WHERE id = ?').get(bufferId) as Record<string, unknown>,
      auth.role,
    );
    this.appendEvent(auth, 'buffer.consent_updated', bufferId, { filePath: updated.filePath, shareConsent });
    this.appendAudit(
      auth,
      'buffer.consent_updated',
      'buffer',
      bufferId,
      `${shareConsent ? 'Granted' : 'Revoked'} shareConsent for ${updated.filePath}`,
    );
    return updated;
  }

  updateBufferPermissions(
    auth: CollabAuthContext,
    roomId: string,
    bufferId: string,
    patch: UpdateCollabBufferPermissionsRequest,
  ): CollabBuffer {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const row = this.db
      .prepare('SELECT * FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
      .get(bufferId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'BUFFER_NOT_FOUND', `Buffer not found: ${bufferId}`);

    const lockedBy = patch.lockedByMemberId !== undefined ? patch.lockedByMemberId : (row.locked_by_member_id as string | null);
    const permitted =
      patch.permittedMemberIds !== undefined
        ? patch.permittedMemberIds
        : parseJson<string[]>(row.permitted_member_ids_json, []);
    const taskId = patch.taskId !== undefined ? patch.taskId : (row.task_id as string | null);
    const now = this.now();

    this.db
      .prepare(
        `UPDATE collab_ide_buffers
         SET locked_by_member_id = ?, permitted_member_ids_json = ?, task_id = ?, updated_at = ?
         WHERE id = ? AND room_id = ?`,
      )
      .run(lockedBy ?? null, JSON.stringify(permitted), taskId ?? null, now, bufferId, roomId);

    const updated = this.mapBuffer(
      this.db.prepare('SELECT * FROM collab_ide_buffers WHERE id = ?').get(bufferId) as Record<string, unknown>,
      auth.role,
    );
    this.appendEvent(auth, 'buffer.permissions_updated', bufferId, {
      filePath: updated.filePath,
      lockedByMemberId: updated.lockedByMemberId,
      permittedMemberIds: updated.permittedMemberIds,
      taskId: updated.taskId,
    });
    this.appendAudit(
      auth,
      'buffer.permissions_updated',
      'buffer',
      bufferId,
      `Updated permissions for ${updated.filePath} (lockedBy=${updated.lockedByMemberId ?? 'none'})`,
    );
    return updated;
  }

  deleteBuffer(auth: CollabAuthContext, roomId: string, bufferId: string): { deleted: true; id: string } {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const row = this.db
      .prepare('SELECT file_path FROM collab_ide_buffers WHERE id = ? AND room_id = ?')
      .get(bufferId, roomId) as { file_path?: string } | undefined;
    if (!row) throw new CollabIdeError(404, 'BUFFER_NOT_FOUND', `Buffer not found: ${bufferId}`);

    this.db.prepare('DELETE FROM collab_ide_buffers WHERE id = ? AND room_id = ?').run(bufferId, roomId);
    this.appendEvent(auth, 'buffer.deleted', bufferId, { filePath: row.file_path ?? '' });
    this.appendAudit(auth, 'buffer.deleted', 'buffer', bufferId, `Deleted buffer ${row.file_path ?? bufferId}`);
    return { deleted: true, id: bufferId };
  }

  // ---- Live Presence & Cursors with TTL ----
  updatePresence(auth: CollabAuthContext, roomId: string, req: UpdateCollabPresenceRequest): CollabPresence {
    this.assertRoomBoundary(auth, roomId);
    const member = this.assertActiveMember(auth);
    const clientId = req.clientId?.trim() || auth.clientId;
    const ttlMs = Math.max(1000, Math.min(MAX_PRESENCE_TTL_MS, Math.round(req.ttlMs ?? DEFAULT_PRESENCE_TTL_MS)));
    const now = this.now();
    const expiresAt = now + ttlMs;
    const activeFilePath = req.activeFilePath ? normalizeCollabPath(req.activeFilePath) : null;
    const status = req.status ?? 'active';

    this.db
      .prepare(
        `INSERT INTO collab_ide_presence (
           room_id, tenant_id, member_id, user_id, display_name, role, color, client_id,
           active_file_path, cursor_json, status, updated_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(room_id, member_id, client_id) DO UPDATE SET
           display_name = excluded.display_name,
           role = excluded.role,
           color = excluded.color,
           active_file_path = excluded.active_file_path,
           cursor_json = excluded.cursor_json,
           status = excluded.status,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
      )
      .run(
        roomId,
        auth.tenantId,
        auth.memberId,
        auth.userId,
        member.displayName,
        member.role,
        member.color,
        clientId,
        activeFilePath,
        req.cursor ? JSON.stringify(req.cursor) : null,
        status,
        now,
        expiresAt,
      );

    const row = this.db
      .prepare('SELECT * FROM collab_ide_presence WHERE room_id = ? AND member_id = ? AND client_id = ?')
      .get(roomId, auth.memberId, clientId) as Record<string, unknown>;
    const presence = this.mapPresence(row);
    this.appendEvent(auth, 'presence.updated', clientId, { activeFilePath, cursor: req.cursor ?? null, status });
    return presence;
  }

  listPresence(auth: CollabAuthContext, roomId: string): CollabPresence[] {
    this.assertRoomBoundary(auth, roomId);
    const now = this.now();
    this.db.prepare('DELETE FROM collab_ide_presence WHERE room_id = ? AND expires_at <= ?').run(roomId, now);
    const rows = this.db
      .prepare('SELECT * FROM collab_ide_presence WHERE room_id = ? AND expires_at > ? ORDER BY updated_at DESC')
      .all(roomId, now) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPresence(r));
  }

  // ---- Revision-Aware Comments & Digest-Checked Approvals ----
  private currentDigestForFile(roomId: string, filePath: string): string | null {
    const row = this.db
      .prepare('SELECT content_digest FROM collab_ide_buffers WHERE room_id = ? AND file_path = ?')
      .get(roomId, filePath) as { content_digest?: string } | undefined;
    return row?.content_digest ?? null;
  }

  createComment(auth: CollabAuthContext, roomId: string, req: CreateCollabCommentRequest): CollabComment {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host', 'editor']);

    const filePath = normalizeCollabPath(req.filePath);
    const body = redactText(req.body.trim());
    if (!body) throw new CollabIdeError(400, 'EMPTY_COMMENT', 'Comment body is required');

    const dup = this.findRetriedEvent(auth, req.clientEventId, ['comment.created']);
    if (dup && dup.targetId) {
      const existing = this.db
        .prepare('SELECT * FROM collab_ide_comments WHERE id = ? AND room_id = ?')
        .get(dup.targetId, roomId) as Record<string, unknown> | undefined;
      if (existing) return this.mapComment(existing);
    }

    const currentDigest = this.currentDigestForFile(roomId, filePath);
    const boundDigest = req.contentDigest?.trim() || currentDigest;
    if (!boundDigest) {
      throw new CollabIdeError(400, 'DIGEST_REQUIRED', 'contentDigest is required when file buffer does not exist');
    }

    const startLine = Math.max(1, Math.floor(req.startLine));
    const endLine = Math.max(startLine, Math.floor(req.endLine ?? startLine));
    const stale = currentDigest !== null && currentDigest !== boundDigest;
    const id = randomUUID();
    const now = this.now();

    this.db
      .prepare(
        `INSERT INTO collab_ide_comments (
           id, room_id, tenant_id, project_id, mission_id, task_id, file_path, content_digest, current_digest,
           start_line, end_line, author_id, author_name, author_role, body, status, stale,
           approved_digest, approved_by, approved_at, resolved_by, resolved_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        roomId,
        auth.tenantId,
        req.projectId ?? null,
        req.missionId ?? null,
        req.taskId ?? null,
        filePath,
        boundDigest,
        currentDigest,
        startLine,
        endLine,
        auth.memberId,
        auth.displayName,
        auth.role,
        body,
        stale ? 1 : 0,
        now,
        now,
      );

    const comment = this.mapComment(
      this.db.prepare('SELECT * FROM collab_ide_comments WHERE id = ?').get(id) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'comment.created', id, { filePath, startLine, endLine, contentDigest: boundDigest, stale }, req.clientEventId);
    this.appendAudit(auth, 'comment.created', 'comment', id, `Commented on ${filePath}:${startLine}-${endLine}`);
    return comment;
  }

  listComments(
    auth: CollabAuthContext,
    roomId: string,
    filter: { filePath?: string; taskId?: string; includeStale?: boolean } = {},
  ): CollabComment[] {
    this.assertRoomBoundary(auth, roomId);
    const clauses = ['room_id = ?'];
    const params: Array<string | number> = [roomId];
    if (filter.filePath) {
      clauses.push('file_path = ?');
      params.push(normalizeCollabPath(filter.filePath));
    }
    if (filter.taskId) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.includeStale === false) {
      clauses.push('stale = 0');
    }
    const rows = this.db
      .prepare(`SELECT * FROM collab_ide_comments WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapComment(r));
  }

  updateComment(auth: CollabAuthContext, roomId: string, commentId: string, patch: UpdateCollabCommentRequest): CollabComment {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host', 'editor']);

    const row = this.db
      .prepare('SELECT * FROM collab_ide_comments WHERE id = ? AND room_id = ?')
      .get(commentId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);

    const nextBody = patch.body !== undefined ? redactText(patch.body.trim()) : String(row.body);
    if (!nextBody) throw new CollabIdeError(400, 'EMPTY_COMMENT', 'Comment body cannot be empty');
    const nextStatus = patch.status ?? (row.status as CollabComment['status']);
    const now = this.now();
    const resolvedBy = nextStatus === 'resolved' ? auth.displayName : null;
    const resolvedAt = nextStatus === 'resolved' ? now : null;

    this.db
      .prepare(
        `UPDATE collab_ide_comments
         SET body = ?, status = ?, resolved_by = ?, resolved_at = ?, updated_at = ?
         WHERE id = ? AND room_id = ?`,
      )
      .run(nextBody, nextStatus, resolvedBy, resolvedAt, now, commentId, roomId);

    const updated = this.mapComment(
      this.db.prepare('SELECT * FROM collab_ide_comments WHERE id = ?').get(commentId) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'comment.updated', commentId, { status: nextStatus, filePath: updated.filePath });
    return updated;
  }

  approveComment(
    auth: CollabAuthContext,
    roomId: string,
    commentId: string,
    req: ApproveCollabCommentRequest,
  ): CollabComment {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host', 'editor']);

    const row = this.db
      .prepare('SELECT * FROM collab_ide_comments WHERE id = ? AND room_id = ?')
      .get(commentId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);

    const filePath = String(row.file_path);
    const commentDigest = String(row.content_digest);
    const currentDigest = this.currentDigestForFile(roomId, filePath) ?? commentDigest;

    if (req.expectedDigest !== currentDigest) {
      throw new CollabIdeError(
        409,
        'STALE_APPROVAL',
        `Approval rejected: expectedDigest (${req.expectedDigest.slice(0, 18)}) does not match currentDigest (${currentDigest.slice(0, 18)})`,
        { expectedDigest: req.expectedDigest, currentDigest, filePath },
      );
    }
    if (commentDigest !== currentDigest || Boolean(row.stale)) {
      throw new CollabIdeError(
        409,
        'STALE_APPROVAL',
        'Approval rejected: comment is bound to a stale revision and must be re-reviewed',
        { commentDigest, currentDigest, filePath },
      );
    }

    const now = this.now();
    this.db
      .prepare(
        `UPDATE collab_ide_comments
         SET status = 'resolved', stale = 0, current_digest = ?, approved_digest = ?, approved_by = ?, approved_at = ?,
             resolved_by = ?, resolved_at = ?, updated_at = ?
         WHERE id = ? AND room_id = ?`,
      )
      .run(currentDigest, currentDigest, auth.displayName, now, auth.displayName, now, now, commentId, roomId);

    const updated = this.mapComment(
      this.db.prepare('SELECT * FROM collab_ide_comments WHERE id = ?').get(commentId) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'comment.approved', commentId, {
      filePath,
      approvedDigest: currentDigest,
      note: req.note ?? null,
    });
    this.appendAudit(auth, 'comment.approved', 'comment', commentId, `Approved ${filePath} at ${currentDigest.slice(0, 19)}`);
    return updated;
  }

  deleteComment(auth: CollabAuthContext, roomId: string, commentId: string): { deleted: true; id: string } {
    this.assertRoomBoundary(auth, roomId);
    const row = this.db
      .prepare('SELECT author_id, file_path FROM collab_ide_comments WHERE id = ? AND room_id = ?')
      .get(commentId, roomId) as { author_id?: string; file_path?: string } | undefined;
    if (!row) throw new CollabIdeError(404, 'COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
    if (auth.role !== 'host' && row.author_id !== auth.memberId) {
      throw new CollabIdeError(403, 'ROLE_FORBIDDEN', 'Only host or comment author can delete this comment');
    }

    this.db.prepare('DELETE FROM collab_ide_comments WHERE id = ? AND room_id = ?').run(commentId, roomId);
    this.appendEvent(auth, 'comment.deleted', commentId, { filePath: row.file_path ?? '' });
    this.appendAudit(auth, 'comment.deleted', 'comment', commentId, `Deleted comment on ${row.file_path ?? commentId}`);
    return { deleted: true, id: commentId };
  }

  // ---- Shared Project Context: Pinned Files, Decisions & Handoffs ----
  pinFile(auth: CollabAuthContext, roomId: string, req: CreateCollabPinnedFileRequest): CollabPinnedFile {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host', 'editor']);

    const filePath = normalizeCollabPath(req.filePath);
    const dup = this.findRetriedEvent(auth, req.clientEventId, ['context.pinned']);
    if (dup && dup.targetId) {
      const existing = this.db
        .prepare('SELECT * FROM collab_ide_pinned_files WHERE id = ? AND room_id = ?')
        .get(dup.targetId, roomId) as Record<string, unknown> | undefined;
      if (existing) return this.mapPinnedFile(existing);
    }

    const currentDigest = this.currentDigestForFile(roomId, filePath) ?? req.pinnedDigest ?? computeContentDigest('');
    const pinnedDigest = req.pinnedDigest?.trim() || currentDigest;
    const stale = pinnedDigest !== currentDigest;
    const shareConsent = auth.role === 'host' ? Boolean(req.shareConsent) : false;
    const note = req.note ? redactText(req.note.trim()).slice(0, 500) : null;
    const id = randomUUID();
    const now = this.now();

    this.db
      .prepare(
        `INSERT INTO collab_ide_pinned_files (
           id, room_id, tenant_id, project_id, mission_id, task_id, file_path,
           pinned_digest, current_digest, stale, note, share_consent, pinned_by, pinned_by_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        roomId,
        auth.tenantId,
        req.projectId ?? null,
        req.missionId ?? null,
        req.taskId ?? null,
        filePath,
        pinnedDigest,
        currentDigest,
        stale ? 1 : 0,
        note,
        shareConsent ? 1 : 0,
        auth.memberId,
        auth.displayName,
        now,
        now,
      );

    const pin = this.mapPinnedFile(
      this.db.prepare('SELECT * FROM collab_ide_pinned_files WHERE id = ?').get(id) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'context.pinned', id, { filePath, missionId: pin.missionId, pinnedDigest, shareConsent }, req.clientEventId);
    this.appendAudit(auth, 'context.pinned', 'pinned_file', id, `Pinned ${filePath} (digest=${pinnedDigest.slice(0, 19)})`);
    return pin;
  }

  listPinnedFiles(auth: CollabAuthContext, roomId: string, missionId?: string | null): CollabPinnedFile[] {
    this.assertRoomBoundary(auth, roomId);
    const clauses = ['room_id = ?'];
    const params: string[] = [roomId];
    if (missionId) {
      clauses.push('mission_id = ?');
      params.push(missionId);
    }
    if (auth.role !== 'host') {
      clauses.push('share_consent = 1');
    }
    const rows = this.db
      .prepare(`SELECT * FROM collab_ide_pinned_files WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPinnedFile(r));
  }

  setPinnedFileConsent(auth: CollabAuthContext, roomId: string, pinId: string, shareConsent: boolean): CollabPinnedFile {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const row = this.db
      .prepare('SELECT * FROM collab_ide_pinned_files WHERE id = ? AND room_id = ?')
      .get(pinId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'PIN_NOT_FOUND', `Pinned file not found: ${pinId}`);

    this.db
      .prepare('UPDATE collab_ide_pinned_files SET share_consent = ?, updated_at = ? WHERE id = ? AND room_id = ?')
      .run(shareConsent ? 1 : 0, this.now(), pinId, roomId);

    const updated = this.mapPinnedFile(
      this.db.prepare('SELECT * FROM collab_ide_pinned_files WHERE id = ?').get(pinId) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'context.pin_consent_updated', pinId, { filePath: updated.filePath, shareConsent });
    this.appendAudit(auth, 'context.pin_consent_updated', 'pinned_file', pinId, `Set shareConsent=${shareConsent} on pinned ${updated.filePath}`);
    return updated;
  }

  deletePinnedFile(auth: CollabAuthContext, roomId: string, pinId: string): { deleted: true; id: string } {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host', 'editor']);

    const row = this.db
      .prepare('SELECT file_path, pinned_by, share_consent FROM collab_ide_pinned_files WHERE id = ? AND room_id = ?')
      .get(pinId, roomId) as { file_path?: string; pinned_by?: string; share_consent?: number } | undefined;
    if (!row) throw new CollabIdeError(404, 'PIN_NOT_FOUND', `Pinned file not found: ${pinId}`);
    if (auth.role !== 'host' && row.pinned_by !== auth.memberId) {
      throw new CollabIdeError(403, 'ROLE_FORBIDDEN', 'Only host or pinner can remove this pinned file');
    }

    this.db.prepare('DELETE FROM collab_ide_pinned_files WHERE id = ? AND room_id = ?').run(pinId, roomId);
    this.appendEvent(auth, 'context.pin_deleted', pinId, {
      filePath: row.file_path ?? '',
      shareConsent: Boolean(row.share_consent),
    });
    this.appendAudit(auth, 'context.pin_deleted', 'pinned_file', pinId, `Removed pinned file ${row.file_path ?? pinId}`);
    return { deleted: true, id: pinId };
  }

  createContextNote(auth: CollabAuthContext, roomId: string, req: CreateCollabContextNoteRequest): CollabContextNote {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host', 'editor']);

    const title = redactText(req.title.trim()).slice(0, 140);
    const body = redactText(req.body.trim());
    if (!title || !body) {
      throw new CollabIdeError(400, 'INVALID_NOTE', 'Title and body are required');
    }
    const kind: CollabContextNoteKind =
      req.kind === 'decision' || req.kind === 'handoff' ? req.kind : 'note';

    const dup = this.findRetriedEvent(auth, req.clientEventId, ['context.note_created']);
    if (dup && dup.targetId) {
      const existing = this.db
        .prepare('SELECT * FROM collab_ide_context_notes WHERE id = ? AND room_id = ?')
        .get(dup.targetId, roomId) as Record<string, unknown> | undefined;
      if (existing) return this.mapContextNote(existing);
    }

    const tags = Array.isArray(req.tags) ? req.tags.map((t) => t.trim().slice(0, 32)).filter(Boolean) : [];
    const scopePaths = Array.isArray(req.scopePaths)
      ? req.scopePaths.map((p) => normalizeRelPath(p.trim())).filter(Boolean)
      : [];
    const shareConsent = auth.role === 'host' ? (req.shareConsent ?? true) : false;
    const id = randomUUID();
    const now = this.now();

    this.db
      .prepare(
        `INSERT INTO collab_ide_context_notes (
           id, room_id, tenant_id, project_id, mission_id, task_id, kind, title, body,
           tags_json, scope_paths_json, from_name, to_name, branch_name, author_id, author_name,
           share_consent, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        roomId,
        auth.tenantId,
        req.projectId ?? null,
        req.missionId ?? null,
        req.taskId ?? null,
        kind,
        title,
        body,
        JSON.stringify(tags),
        JSON.stringify(scopePaths),
        req.fromName?.trim() || auth.displayName,
        req.toName?.trim() || null,
        req.branchName?.trim() || null,
        auth.memberId,
        auth.displayName,
        shareConsent ? 1 : 0,
        now,
        now,
      );

    const note = this.mapContextNote(
      this.db.prepare('SELECT * FROM collab_ide_context_notes WHERE id = ?').get(id) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'context.note_created', id, { kind, title, missionId: note.missionId, shareConsent }, req.clientEventId);
    this.appendAudit(auth, 'context.note_created', 'context_note', id, `Created ${kind}: "${title}"`);
    return note;
  }

  listContextNotes(
    auth: CollabAuthContext,
    roomId: string,
    filter: { kind?: CollabContextNoteKind; missionId?: string; taskId?: string } = {},
  ): CollabContextNote[] {
    this.assertRoomBoundary(auth, roomId);
    const clauses = ['room_id = ?'];
    const params: string[] = [roomId];
    if (filter.kind) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.missionId) {
      clauses.push('mission_id = ?');
      params.push(filter.missionId);
    }
    if (filter.taskId) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (auth.role !== 'host') {
      clauses.push('share_consent = 1');
    }
    const rows = this.db
      .prepare(`SELECT * FROM collab_ide_context_notes WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapContextNote(r));
  }

  setContextNoteConsent(auth: CollabAuthContext, roomId: string, noteId: string, shareConsent: boolean): CollabContextNote {
    this.assertRoomBoundary(auth, roomId);
    this.assertRole(auth, ['host']);

    const row = this.db
      .prepare('SELECT * FROM collab_ide_context_notes WHERE id = ? AND room_id = ?')
      .get(noteId, roomId) as Record<string, unknown> | undefined;
    if (!row) throw new CollabIdeError(404, 'NOTE_NOT_FOUND', `Context note not found: ${noteId}`);

    this.db
      .prepare('UPDATE collab_ide_context_notes SET share_consent = ?, updated_at = ? WHERE id = ? AND room_id = ?')
      .run(shareConsent ? 1 : 0, this.now(), noteId, roomId);

    const updated = this.mapContextNote(
      this.db.prepare('SELECT * FROM collab_ide_context_notes WHERE id = ?').get(noteId) as Record<string, unknown>,
    );
    this.appendEvent(auth, 'context.note_consent_updated', noteId, { shareConsent });
    this.appendAudit(auth, 'context.note_consent_updated', 'context_note', noteId, `Set shareConsent=${shareConsent} on "${updated.title}"`);
    return updated;
  }

  deleteContextNote(auth: CollabAuthContext, roomId: string, noteId: string): { deleted: true; id: string } {
    this.assertRoomBoundary(auth, roomId);
    const row = this.db
      .prepare('SELECT title, author_id, share_consent FROM collab_ide_context_notes WHERE id = ? AND room_id = ?')
      .get(noteId, roomId) as { title?: string; author_id?: string; share_consent?: number } | undefined;
    if (!row) throw new CollabIdeError(404, 'NOTE_NOT_FOUND', `Context note not found: ${noteId}`);
    if (auth.role !== 'host' && row.author_id !== auth.memberId) {
      throw new CollabIdeError(403, 'ROLE_FORBIDDEN', 'Only host or author can delete this note');
    }

    this.db.prepare('DELETE FROM collab_ide_context_notes WHERE id = ? AND room_id = ?').run(noteId, roomId);
    this.appendEvent(auth, 'context.note_deleted', noteId, {
      title: row.title ?? '',
      shareConsent: Boolean(row.share_consent),
    });
    this.appendAudit(auth, 'context.note_deleted', 'context_note', noteId, `Deleted context note "${row.title ?? noteId}"`);
    return { deleted: true, id: noteId };
  }

  searchContext(
    auth: CollabAuthContext,
    roomId: string,
    query: string,
    opts: { missionId?: string; taskId?: string; limit?: number } = {},
  ): CollabSearchResult[] {
    this.assertRoomBoundary(auth, roomId);
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const limit = Math.max(1, Math.min(100, opts.limit ?? 25));

    const scoreText = (title: string, body: string, extra = ''): number => {
      if (terms.length === 0) return 1;
      const tLow = title.toLowerCase();
      const bLow = body.toLowerCase();
      const eLow = extra.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (tLow.includes(term)) score += 3;
        if (bLow.includes(term)) score += 2;
        if (eLow.includes(term)) score += 1;
      }
      return score;
    };

    const results: CollabSearchResult[] = [];

    for (const n of this.listContextNotes(auth, roomId, { missionId: opts.missionId, taskId: opts.taskId })) {
      const score = scoreText(n.title, n.body, `${n.tags.join(' ')} ${n.scopePaths.join(' ')} ${n.toName ?? ''}`);
      if (score > 0) {
        results.push({
          kind: n.kind,
          id: n.id,
          title: n.title,
          snippet: n.body.slice(0, 180),
          filePath: n.scopePaths[0] ?? null,
          taskId: n.taskId,
          missionId: n.missionId,
          stale: false,
          score,
          createdAt: n.createdAt,
        });
      }
    }

    for (const p of this.listPinnedFiles(auth, roomId, opts.missionId)) {
      if (opts.taskId && p.taskId !== opts.taskId) continue;
      const score = scoreText(p.filePath, p.note ?? '', p.pinnedDigest);
      if (score > 0) {
        results.push({
          kind: 'pinned-file',
          id: p.id,
          title: p.filePath,
          snippet: p.note ?? `Pinned at ${p.pinnedDigest.slice(0, 19)}`,
          filePath: p.filePath,
          taskId: p.taskId,
          missionId: p.missionId,
          stale: p.stale,
          score,
          createdAt: p.createdAt,
        });
      }
    }

    for (const c of this.listComments(auth, roomId, { taskId: opts.taskId })) {
      if (opts.missionId && c.missionId !== opts.missionId) continue;
      const score = scoreText(c.filePath, c.body, c.contentDigest);
      if (score > 0) {
        results.push({
          kind: 'comment',
          id: c.id,
          title: `${c.filePath}:${c.startLine}`,
          snippet: c.body.slice(0, 180),
          filePath: c.filePath,
          taskId: c.taskId,
          missionId: c.missionId,
          stale: c.stale,
          score,
          createdAt: c.createdAt,
        });
      }
    }

    results.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
    return results.slice(0, limit);
  }

  // ---- Immutable Hash-Chained Audit Log ----
  listAudit(auth: CollabAuthContext, roomId: string, limit = 100): CollabAuditEntry[] {
    this.assertRoomBoundary(auth, roomId);
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    // Entries quote note titles and file names, so guests get the same view as filterEventForAuth.
    const visible = auth.role === 'host' ? '' : `
      AND target_type IS NOT 'invite'
      AND NOT (target_type IS 'context_note' AND target_id NOT IN
        (SELECT id FROM collab_ide_context_notes WHERE share_consent = 1))
      AND NOT (target_type IS 'pinned_file' AND target_id NOT IN
        (SELECT id FROM collab_ide_pinned_files WHERE share_consent = 1))`;
    const rows = this.db
      .prepare(`SELECT * FROM collab_ide_audit WHERE room_id = ? ${visible} ORDER BY seq DESC LIMIT ?`)
      .all(roomId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAudit(r));
  }

  verifyAuditIntegrity(auth: CollabAuthContext, roomId: string): CollabAuditVerifyResult {
    this.assertRoomBoundary(auth, roomId);
    const rows = this.db
      .prepare('SELECT * FROM collab_ide_audit WHERE room_id = ? ORDER BY seq ASC')
      .all(roomId) as Array<Record<string, unknown>>;

    let prevHash = 'genesis';
    for (const r of rows) {
      const entry = this.mapAudit(r);
      const expected = buildAuditEntryHash({
        prevHash,
        roomId: entry.roomId,
        tenantId: entry.tenantId,
        actorId: entry.actorId,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        detail: entry.detail,
        createdAt: entry.createdAt,
      });
      if (entry.prevHash !== prevHash || entry.entryHash !== expected) {
        return { valid: false, total: rows.length, headHash: prevHash, brokenAtSeq: entry.seq };
      }
      prevHash = entry.entryHash;
    }

    return { valid: true, total: rows.length, headHash: prevHash, brokenAtSeq: null };
  }

  // ---- Full Room Snapshot ----
  getRoomSnapshot(auth: CollabAuthContext, roomId: string): CollabRoomSnapshot {
    const room = this.assertRoomBoundary(auth, roomId);
    const members = this.listMembers(auth, roomId);
    const currentMember = members.find((m) => m.id === auth.memberId) ?? null;
    const invites = auth.role === 'host' ? this.listInvites(auth, roomId) : [];
    const sessions = this.listSessions(auth, roomId);
    const buffers = this.listBuffers(auth, roomId);
    const presence = this.listPresence(auth, roomId);
    const comments = this.listComments(auth, roomId);
    const pinnedFiles = this.listPinnedFiles(auth, roomId);
    const notes = this.listContextNotes(auth, roomId);
    const audit = this.listAudit(auth, roomId, 100);
    return {
      posture: this.getPosture(),
      room,
      currentMember,
      members,
      invites,
      sessions,
      buffers,
      presence,
      comments,
      pinnedFiles,
      notes,
      audit,
      latestSeq: this.latestSeqForRoom(roomId),
    };
  }
}
