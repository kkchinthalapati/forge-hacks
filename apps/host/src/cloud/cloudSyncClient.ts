// Offline-first, zero-code-retention cloud sync runtime with strict outbound redaction,
// optional AES-256-GCM room E2EE, and tamper-evident SHA-256 hook audit chaining.

import { createHash, randomUUID } from 'node:crypto';
import type {
  AnchoredComment,
  ApprovalRequest,
  CloudSyncStatus,
  HandoffRecord,
  HookEvent,
} from '@forge/protocol';
import type { ForgeDb } from '../db/database.ts';
import { redactText } from '../runtime/redact.ts';
import {
  GENESIS_HASH,
  computeAuditEntryHash,
  type AuditHookEventInput,
} from './auditChain.ts';
import { encryptRoomText, isValidRoomKey } from './e2ee.ts';

export type CloudBrainMode = 'local' | 'lan' | 'cloud';

export interface CloudBrainStatus extends Omit<CloudSyncStatus, 'lastError'> {
  queuedCount: number;
  lastError?: string | null;
}

export interface CloudSyncClientOptions {
  /** Base HTTPS URL of the FORGE Cloud endpoint (defaults to `FORGE_CLOUD_URL`). */
  cloudUrl?: string;
  /** Device authentication key (defaults to `FORGE_CLOUD_DEVICE_KEY`). */
  deviceKey?: string;
  /** Logical room identifier (defaults to `FORGE_CLOUD_ROOM_ID` or `'default'`). */
  roomId?: string;
  /** Optional 256-bit base64url room key for AES-256-GCM E2EE (defaults to `FORGE_CLOUD_ROOM_KEY`). */
  roomKey?: string;
  /** When unconfigured, report `mode: 'lan'` instead of `'local'`. */
  lanEnabled?: boolean;
  /** Permit `http://localhost`, `http://127.0.0.1`, or `http://[::1]` for local dev/tests. */
  allowInsecureLocalhost?: boolean;
  /** Maximum queued items retained in memory; oldest items are dropped when exceeded. */
  maxQueueSize?: number;
  /** Maximum items transmitted per POST request. */
  batchSize?: number;
  /** Base delay (ms) for exponential backoff after failed flushes. */
  baseBackoffMs?: number;
  /** Maximum delay (ms) for exponential backoff after failed flushes. */
  maxBackoffMs?: number;
  /** Maximum delivery attempts before marking an outbox entry as dead-letter (never dropped). */
  maxRetries?: number;
  /** Optional SQLite database enabling durable persistent cloud_outbox storage. */
  db?: ForgeDb;
  /** Optional background flush interval (ms). Disabled (0) by default. */
  autoFlushIntervalMs?: number;
  /** Request timeout (ms) for outbound POST calls. */
  requestTimeoutMs?: number;
  /** Injectable fetch implementation for deterministic tests. */
  fetchImpl?: typeof fetch;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Additional literal secrets to scrub before outbound transmission. */
  extraRedactLiterals?: readonly string[];
}

export interface CloudFlushResult {
  flushed: number;
  remaining: number;
  skipped: boolean;
  error?: string;
}

export type CloudHookEventInput = Partial<
  Pick<
    HookEvent,
    | 'id'
    | 'projectId'
    | 'missionId'
    | 'taskId'
    | 'sessionId'
    | 'agentName'
    | 'toolName'
    | 'targetPath'
    | 'command'
    | 'summary'
    | 'approvalId'
    | 'durationMs'
  >
> &
  Pick<HookEvent, 'eventType' | 'decision'> & {
    createdAt?: number | string;
    /** Ignored intentionally (zero-code-retention): never transmitted. */
    payloadJson?: string | null;
    /** Ignored intentionally (zero-code-retention): never transmitted. */
    content?: string | null;
    /** Ignored intentionally (zero-code-retention): never transmitted. */
    diff?: string | null;
  };

export type CloudCommentInput = Pick<
  AnchoredComment,
  | 'targetType'
  | 'targetId'
  | 'authorId'
  | 'authorName'
  | 'authorRole'
  | 'body'
  | 'resolved'
> &
  Partial<
    Pick<
      AnchoredComment,
      'id' | 'projectId' | 'missionId' | 'taskId' | 'lineNumber' | 'filePath' | 'createdAt'
    >
  >;

export type CloudHandoffInput = Pick<
  HandoffRecord,
  'fromName' | 'fromKind' | 'toName' | 'toKind' | 'summary'
> &
  Partial<
    Pick<
      HandoffRecord,
      'id' | 'projectId' | 'missionId' | 'taskId' | 'branchName' | 'decisions' | 'createdAt'
    >
  >;

export type CloudApprovalInput = Pick<
  ApprovalRequest,
  'kind' | 'title' | 'description' | 'status' | 'requestedBy'
> &
  Partial<
    Pick<
      ApprovalRequest,
      | 'id'
      | 'projectId'
      | 'missionId'
      | 'taskId'
      | 'sessionId'
      | 'decidedBy'
      | 'decisionNote'
      | 'toolName'
      | 'targetPath'
      | 'command'
      | 'hookEventId'
      | 'createdAt'
      | 'decidedAt'
    >
  > & {
    expiresAt?: string | number | Date | null;
  };

export interface CloudSyncItem {
  table: 'hook_events' | 'anchored_comments' | 'handoffs' | 'approvals';
  data: Record<string, unknown>;
  dedupeKey?: string;
}

const DEFAULT_MAX_QUEUE_SIZE = 500;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_MAX_RETRIES = 8;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const FORGE_TOKEN_RE = /\b(?:fa|fp|fj)_[A-Za-z0-9_-]{16,}\b/g;
const MAX_SUMMARY_LEN = 1000;
const MAX_BODY_LEN = 4000;
const MAX_PATH_LEN = 256;
const MAX_NAME_LEN = 100;
const MAX_DISPLAY_NAME_LEN = 80;
const MAX_ID_LEN = 120;
const MAX_TARGET_ID_LEN = 160;
const MAX_TITLE_LEN = 240;
const MAX_BRANCH_LEN = 180;
const MAX_DESCRIPTION_LEN = 2000;
const MAX_DECISIONS = 25;

/**
 * Fail-closed approval expiration check.
 * Returns `true` (expired -> deny) on missing, invalid, non-finite, or past/current timestamps.
 */
export function isApprovalExpired(
  expiresAt: string | number | Date | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!Number.isFinite(now)) return true;
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return true;

  let ts: number;
  if (typeof expiresAt === 'number') {
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) return true;
    ts = expiresAt;
  } else if (expiresAt instanceof Date) {
    ts = expiresAt.getTime();
    if (!Number.isFinite(ts) || ts <= 0) return true;
  } else if (typeof expiresAt === 'string') {
    const trimmed = expiresAt.trim();
    if (!trimmed) return true;
    ts = Date.parse(trimmed);
    if (!Number.isFinite(ts) || ts <= 0) return true;
  } else {
    return true;
  }

  return ts <= now;
}

function isLocalhostHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function validateCloudUrl(rawUrl: string, allowInsecureLocalhost: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid FORGE_CLOUD_URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid FORGE_CLOUD_URL: embedded credentials are not allowed');
  }
  const isHttps = parsed.protocol === 'https:';
  const isAllowedLocalHttp =
    allowInsecureLocalhost && parsed.protocol === 'http:' && isLocalhostHost(parsed.hostname);
  if (!isHttps && !isAllowedLocalHttp) {
    throw new Error(
      `Insecure FORGE_CLOUD_URL rejected (${parsed.protocol}//${parsed.host}): HTTPS is required for remote endpoints`,
    );
  }
  // Normalize without trailing slash.
  return parsed.toString().replace(/\/+$/, '');
}

function boundText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen);
}

/**
 * Offline-first Cloud Sync Client for FORGE.
 * - Defaults to `mode: 'local'` (or `'lan'`) with zero network calls when unconfigured.
 * - Strictly allow-lists metadata fields (zero raw source/diff retention).
 * - Redacts secrets and `fa_` agent tokens before outbound queueing.
 * - Optionally encrypts comment bodies and handoff summaries with AES-256-GCM (`enc:v1:`).
 * - Chains hook events with tamper-evident SHA-256 hashes.
 */
export class CloudSyncClient {
  private readonly mode: CloudBrainMode;
  private readonly configured: boolean;
  private readonly endpointUrl: string | null;
  private readonly deviceKey: string | null;
  private readonly roomId: string;
  private readonly roomKey: string | null;
  private readonly db: ForgeDb | null;
  private readonly maxQueueSize: number;
  private readonly batchSize: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRetries: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly redactLiterals: readonly string[];
  private readonly backgroundEnabled: boolean;

  private queue: CloudSyncItem[] = [];
  private memoryDedupeKeys = new Set<string>();
  private syncedCount = 0;
  private redactedCount = 0;
  private droppedCount = 0;
  private connected = false;
  private lastSyncedAt: number | null = null;
  private lastError: string | undefined;
  private auditSeq = 1;
  private auditHeadHash: string = GENESIS_HASH;
  private consecutiveFailures = 0;
  private nextAttemptAt = 0;
  private inFlight: Promise<CloudFlushResult> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(options: CloudSyncClientOptions = {}) {
    const rawUrl = (options.cloudUrl ?? process.env.FORGE_CLOUD_URL ?? '').trim();
    const rawDeviceKey = (options.deviceKey ?? process.env.FORGE_CLOUD_DEVICE_KEY ?? '').trim();
    const rawRoomKey = (options.roomKey ?? process.env.FORGE_CLOUD_ROOM_KEY ?? '').trim();
    const allowInsecureLocalhost = options.allowInsecureLocalhost ?? true;

    this.roomId = (options.roomId ?? process.env.FORGE_CLOUD_ROOM_ID ?? 'default').trim() || 'default';
    this.db = options.db ?? null;
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    this.baseBackoffMs = Math.max(10, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.maxRetries = Math.max(1, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.requestTimeoutMs = Math.max(500, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;

    if (rawRoomKey) {
      if (!isValidRoomKey(rawRoomKey)) {
        throw new Error('Invalid roomKey: expected 256-bit base64url key (43 chars)');
      }
      this.roomKey = rawRoomKey;
    } else {
      this.roomKey = null;
    }

    const literals = new Set<string>(options.extraRedactLiterals ?? []);
    if (rawDeviceKey) literals.add(rawDeviceKey);
    if (rawRoomKey) literals.add(rawRoomKey);
    this.redactLiterals = [...literals].filter((l) => l.length >= 8);

    if (rawUrl && rawDeviceKey) {
      const base = validateCloudUrl(rawUrl, allowInsecureLocalhost);
      this.endpointUrl = `${base}/functions/v1/forge-sync`;
      this.deviceKey = rawDeviceKey;
      this.configured = true;
      this.mode = 'cloud';
    } else {
      this.endpointUrl = null;
      this.deviceKey = null;
      this.configured = false;
      this.mode = options.lanEnabled ? 'lan' : 'local';
    }

    if (this.db) {
      const lastAudit = this.db.getLastCloudAuditState(this.roomId);
      if (lastAudit) {
        this.auditSeq = lastAudit.seq + 1;
        this.auditHeadHash = lastAudit.headHash;
      }
      const stats = this.db.getCloudOutboxStats(this.roomId);
      this.syncedCount = stats.syncedCount;
      this.lastSyncedAt = stats.lastSyncedAt;
      this.lastError = stats.lastError ?? undefined;
      this.nextAttemptAt = stats.nextAttemptAt;
    }

    const intervalMs = options.autoFlushIntervalMs ?? 0;
    this.backgroundEnabled = Boolean(this.configured && intervalMs > 0);
    if (this.backgroundEnabled) {
      this.timer = setInterval(() => {
        if (!this.closed && this.getPendingCount() > 0 && this.now() >= this.nextAttemptAt) {
          void this.flush({ ignoreBackoff: false });
        }
      }, intervalMs);
      this.timer.unref?.();
    }
  }

  private getPendingCount(): number {
    if (this.db) {
      return this.db.getCloudOutboxStats(this.roomId).pendingCount;
    }
    return this.queue.length;
  }

  private computeDedupeKey(table: CloudSyncItem['table'], id: string | null | undefined, data: Record<string, unknown>): string {
    if (id) {
      if (table === 'approvals' && typeof data.status === 'string') {
        return `${table}:${this.roomId}:${id}:${data.status}`;
      }
      return `${table}:${this.roomId}:${id}`;
    }
    const digest = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32);
    return `${table}:${this.roomId}:sha256:${digest}`;
  }

  private scrubExtraTokens(text: string): string {
    return text.replace(FORGE_TOKEN_RE, '[REDACTED_FORGE_TOKEN]');
  }

  private sanitizeText(value: string, maxLen: number): string {
    const redacted = this.scrubExtraTokens(redactText(value, this.redactLiterals));
    if (redacted !== value) {
      this.redactedCount += 1;
    }
    return boundText(redacted, maxLen);
  }

  private sanitizeOptional(value: string | null | undefined, maxLen: number): string | null {
    if (value === undefined || value === null) return null;
    return this.sanitizeText(String(value), maxLen);
  }

  private pushQueue(item: CloudSyncItem, explicitId?: string | null): boolean {
    const dedupeKey = item.dedupeKey ?? this.computeDedupeKey(item.table, explicitId, item.data);
    item.dedupeKey = dedupeKey;
    if (this.db) {
      const { inserted } = this.db.enqueueCloudOutbox({
        id: randomUUID(),
        roomId: this.roomId,
        tableName: item.table,
        dedupeKey,
        payloadJson: JSON.stringify(item.data),
        createdAt: Math.trunc(this.now()),
      });
      return inserted;
    }
    if (this.memoryDedupeKeys.has(dedupeKey)) {
      return false;
    }
    if (this.queue.length >= this.maxQueueSize) {
      const dropped = this.queue.shift();
      if (dropped?.dedupeKey) this.memoryDedupeKeys.delete(dropped.dedupeKey);
      this.droppedCount += 1;
    }
    this.memoryDedupeKeys.add(dedupeKey);
    this.queue.push(item);
    return true;
  }

  /**
   * Records a hook event into the SHA-256 audit chain and queues a redacted,
   * zero-code-retention copy for outbound sync.
   */
  enqueueHookEvent(event: CloudHookEventInput): {
    seq: number;
    prevHash: string;
    entryHash: string;
  } {
    const createdAtRaw = event.createdAt ?? this.now();
    const eventCreatedAtMs =
      typeof createdAtRaw === 'number' && Number.isFinite(createdAtRaw)
        ? Math.trunc(createdAtRaw)
        : typeof createdAtRaw === 'string' && Number.isFinite(Date.parse(createdAtRaw))
          ? Math.trunc(Date.parse(createdAtRaw))
          : Math.trunc(this.now());
    const createdAtForChain =
      typeof createdAtRaw === 'number' ? Math.trunc(createdAtRaw) : createdAtRaw;
    const sanitized: AuditHookEventInput = {
      eventType: this.sanitizeText(String(event.eventType), MAX_NAME_LEN),
      taskId: this.sanitizeOptional(event.taskId, MAX_ID_LEN),
      agentName: this.sanitizeOptional(event.agentName, MAX_NAME_LEN),
      toolName: this.sanitizeOptional(event.toolName, MAX_NAME_LEN),
      targetPath: this.sanitizeOptional(event.targetPath, MAX_PATH_LEN),
      command: this.sanitizeOptional(event.command, MAX_SUMMARY_LEN),
      summary: this.sanitizeText(event.summary ?? '', MAX_SUMMARY_LEN),
      decision: this.sanitizeText(String(event.decision), MAX_NAME_LEN),
      approvalId: this.sanitizeOptional(event.approvalId, MAX_ID_LEN),
      createdAt: createdAtForChain,
    };

    const eventId = this.sanitizeOptional(event.id, MAX_ID_LEN);
    const dedupeKey = eventId ? `hook_events:${this.roomId}:${eventId}` : undefined;
    if (dedupeKey && (this.db ? this.db.hasCloudOutboxDedupeKey(dedupeKey) : this.memoryDedupeKeys.has(dedupeKey))) {
      return { seq: this.auditSeq - 1, prevHash: this.auditHeadHash, entryHash: this.auditHeadHash };
    }

    const seq = this.auditSeq;
    const prevHash = this.auditHeadHash;
    const entryHash = computeAuditEntryHash(seq, sanitized, prevHash);

    const inserted = this.pushQueue(
      {
        table: 'hook_events',
        dedupeKey,
        data: {
          room_id: this.roomId,
          event_id: eventId,
          project_id: this.sanitizeOptional(event.projectId, MAX_ID_LEN),
          mission_id: this.sanitizeOptional(event.missionId, MAX_ID_LEN),
          task_id: sanitized.taskId,
          session_id: this.sanitizeOptional(event.sessionId, MAX_ID_LEN),
          agent_name: sanitized.agentName,
          event_type: sanitized.eventType,
          tool_name: sanitized.toolName,
          target_path: sanitized.targetPath,
          command: sanitized.command,
          summary: sanitized.summary,
          decision: sanitized.decision,
          approval_id: sanitized.approvalId,
          duration_ms:
            typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
              ? Math.trunc(event.durationMs)
              : null,
          created_at: new Date(eventCreatedAtMs).toISOString(),
          event_created_at_ms: eventCreatedAtMs,
          seq_num: seq,
          prev_hash: prevHash,
          entry_hash: entryHash,
        },
      },
      eventId,
    );

    if (inserted) {
      this.auditSeq = seq + 1;
      this.auditHeadHash = entryHash;
    }

    return { seq, prevHash, entryHash };
  }

  /**
   * Redacts (and AES-256-GCM encrypts when `roomKey` is configured) an anchored comment
   * before placing it in the outbound sync queue.
   */
  async enqueueComment(comment: CloudCommentInput): Promise<void> {
    const cleanBody = this.sanitizeText(comment.body, MAX_BODY_LEN);
    const isE2ee = this.roomKey !== null;
    const wireBody = isE2ee ? await encryptRoomText(cleanBody, this.roomKey!) : cleanBody;

    const commentId = this.sanitizeOptional(comment.id, MAX_ID_LEN);
    this.pushQueue(
      {
        table: 'anchored_comments',
        data: {
          room_id: this.roomId,
          comment_id: commentId,
          project_id: this.sanitizeOptional(comment.projectId, MAX_ID_LEN),
          mission_id: this.sanitizeOptional(comment.missionId, MAX_ID_LEN),
          task_id: this.sanitizeOptional(comment.taskId, MAX_ID_LEN),
          target_type: this.sanitizeText(String(comment.targetType), MAX_NAME_LEN),
          target_id: this.sanitizeText(String(comment.targetId), MAX_TARGET_ID_LEN),
          line_number:
            typeof comment.lineNumber === 'number' && Number.isFinite(comment.lineNumber)
              ? Math.trunc(comment.lineNumber)
              : null,
          file_path: this.sanitizeOptional(comment.filePath, MAX_PATH_LEN),
          author_id: this.sanitizeText(comment.authorId, MAX_ID_LEN),
          author_name: this.sanitizeText(comment.authorName, MAX_DISPLAY_NAME_LEN),
          author_role: this.sanitizeText(String(comment.authorRole), MAX_NAME_LEN),
          body: wireBody,
          is_e2ee: isE2ee,
          resolved: Boolean(comment.resolved),
          created_at: comment.createdAt ?? this.now(),
        },
      },
      commentId,
    );
  }

  /**
   * Redacts (and AES-256-GCM encrypts `summary` when `roomKey` is configured) a handoff
   * record before placing it in the outbound sync queue.
   */
  async enqueueHandoff(handoff: CloudHandoffInput): Promise<void> {
    const cleanSummary = this.sanitizeText(handoff.summary, MAX_BODY_LEN);
    const isE2ee = this.roomKey !== null;
    const wireSummary = isE2ee ? await encryptRoomText(cleanSummary, this.roomKey!) : cleanSummary;
    const decisions = (handoff.decisions ?? [])
      .slice(0, MAX_DECISIONS)
      .map((d) => this.sanitizeText(String(d), MAX_SUMMARY_LEN));

    const handoffId = this.sanitizeOptional(handoff.id, MAX_ID_LEN);
    this.pushQueue(
      {
        table: 'handoffs',
        data: {
          room_id: this.roomId,
          handoff_id: handoffId,
          project_id: this.sanitizeOptional(handoff.projectId, MAX_ID_LEN),
          mission_id: this.sanitizeOptional(handoff.missionId, MAX_ID_LEN),
          task_id: this.sanitizeOptional(handoff.taskId, MAX_ID_LEN),
          from_name: this.sanitizeText(handoff.fromName, MAX_DISPLAY_NAME_LEN),
          from_kind: this.sanitizeText(String(handoff.fromKind), MAX_NAME_LEN),
          to_name: this.sanitizeText(handoff.toName, MAX_DISPLAY_NAME_LEN),
          to_kind: this.sanitizeText(String(handoff.toKind), MAX_NAME_LEN),
          summary: wireSummary,
          is_e2ee: isE2ee,
          branch_name: this.sanitizeOptional(handoff.branchName, MAX_BRANCH_LEN),
          decisions,
          created_at: handoff.createdAt ?? this.now(),
        },
      },
      handoffId,
    );
  }

  /** Redacts and queues an approval request metadata record (no source/diff blobs). */
  enqueueApproval(approval: CloudApprovalInput): void {
    const approvalId = this.sanitizeOptional(approval.id, MAX_ID_LEN);
    this.pushQueue(
      {
        table: 'approvals',
        data: {
          room_id: this.roomId,
          approval_id: approvalId,
          project_id: this.sanitizeOptional(approval.projectId, MAX_ID_LEN),
          mission_id: this.sanitizeOptional(approval.missionId, MAX_ID_LEN),
          task_id: this.sanitizeOptional(approval.taskId, MAX_ID_LEN),
          session_id: this.sanitizeOptional(approval.sessionId, MAX_ID_LEN),
          kind: this.sanitizeText(String(approval.kind), MAX_NAME_LEN),
          title: this.sanitizeText(approval.title, MAX_TITLE_LEN),
          description: this.sanitizeText(approval.description, MAX_DESCRIPTION_LEN),
          status: this.sanitizeText(String(approval.status), MAX_NAME_LEN),
          requested_by: this.sanitizeText(approval.requestedBy, MAX_NAME_LEN),
          decided_by: this.sanitizeOptional(approval.decidedBy, MAX_NAME_LEN),
          decision_note: this.sanitizeOptional(approval.decisionNote, MAX_SUMMARY_LEN),
          tool_name: this.sanitizeOptional(approval.toolName, MAX_NAME_LEN),
          target_path: this.sanitizeOptional(approval.targetPath, MAX_PATH_LEN),
          command: this.sanitizeOptional(approval.command, MAX_SUMMARY_LEN),
          hook_event_id: this.sanitizeOptional(approval.hookEventId, MAX_ID_LEN),
          created_at: approval.createdAt ?? this.now(),
          decided_at: approval.decidedAt ?? null,
          expires_at:
            approval.expiresAt instanceof Date
              ? approval.expiresAt.toISOString()
              : approval.expiresAt ?? null,
        },
      },
      approvalId,
    );
  }

  /** Flushes queued metadata batches to the configured cloud endpoint. No-op in local/lan mode. */
  async flush(opts?: { ignoreBackoff?: boolean }): Promise<CloudFlushResult> {
    if (!this.configured || !this.endpointUrl || !this.deviceKey) {
      return { flushed: 0, remaining: this.getPendingCount(), skipped: true };
    }
    if (this.getPendingCount() === 0) {
      return { flushed: 0, remaining: 0, skipped: false };
    }
    if (this.inFlight) {
      return this.inFlight;
    }

    this.inFlight = this.doFlush(opts?.ignoreBackoff ?? false).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doFlush(ignoreBackoff: boolean): Promise<CloudFlushResult> {
    let flushed = 0;

    while (!this.closed) {
      const nowMs = Math.trunc(this.now());
      let rowIds: string[] = [];
      let batch: CloudSyncItem[] = [];

      if (this.db) {
        const rows = this.db.listDueCloudOutbox(this.roomId, nowMs, this.batchSize, ignoreBackoff);
        if (rows.length === 0) {
          const remaining = this.db.getCloudOutboxStats(this.roomId).pendingCount;
          if (remaining > 0) {
            return { flushed, remaining, skipped: true, error: this.lastError };
          }
          break;
        }
        rowIds = rows.map((r) => r.id);
        batch = rows.map((r) => ({
          table: r.tableName as CloudSyncItem['table'],
          dedupeKey: r.dedupeKey,
          data: JSON.parse(r.payloadJson) as Record<string, unknown>,
        }));
      } else {
        if (this.queue.length === 0) break;
        if (!ignoreBackoff && this.nextAttemptAt > nowMs) {
          return { flushed, remaining: this.queue.length, skipped: true, error: this.lastError };
        }
        batch = this.queue.slice(0, this.batchSize);
      }

      const idempotencyKey = createHash('sha256')
        .update(batch.map((b) => b.dedupeKey ?? '').join('|'))
        .digest('hex');

      const body = JSON.stringify({
        room_id: this.roomId,
        zero_code_retention: true,
        idempotency_key: idempotencyKey,
        items: batch,
      });

      try {
        const res = await this.fetchImpl(this.endpointUrl!, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forge-device-key': this.deviceKey!,
            'x-forge-room-id': this.roomId,
            'x-forge-idempotency-key': idempotencyKey,
            'x-forge-zero-code-retention': '1',
          },
          body,
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });

        if (!res.ok) {
          const errMsg = `HTTP ${res.status}`;
          if (this.db) {
            const failInfo = this.db.markCloudOutboxFailed(rowIds, {
              error: errMsg,
              baseBackoffMs: this.baseBackoffMs,
              maxBackoffMs: this.maxBackoffMs,
              maxRetries: this.maxRetries,
              nowMs,
            });
            this.nextAttemptAt = failInfo.nextAttemptAt;
            this.connected = false;
            this.lastError = errMsg;
            return {
              flushed,
              remaining: this.db.getCloudOutboxStats(this.roomId).pendingCount,
              skipped: false,
              error: this.lastError,
            };
          }
          this.recordFailure(errMsg);
          return {
            flushed,
            remaining: this.queue.length,
            skipped: false,
            error: this.lastError,
          };
        }

        let acceptedCount = batch.length;
        try {
          const payload = (await res.json()) as {
            synced?: Partial<Record<CloudSyncItem['table'], number>>;
            rejected?: Array<{ table?: string; reason?: string }>;
          };
          if (payload && payload.synced && typeof payload.synced === 'object') {
            const total = Object.values(payload.synced).reduce<number>(
              (acc, n) => acc + (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0),
              0,
            );
            acceptedCount = total;
          }
        } catch {
          // Response body may be empty or non-JSON in lightweight mocks; fall back to batch.length.
        }

        if (this.db) {
          this.db.markCloudOutboxSynced(rowIds, nowMs);
        } else {
          this.queue.splice(0, batch.length);
        }
        flushed += acceptedCount;
        this.syncedCount += acceptedCount;
        this.consecutiveFailures = 0;
        this.nextAttemptAt = 0;
        this.connected = true;
        this.lastSyncedAt = nowMs;
        this.lastError = undefined;
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = boundText(this.scrubExtraTokens(redactText(rawMsg, this.redactLiterals)), 300);
        if (this.db) {
          const failInfo = this.db.markCloudOutboxFailed(rowIds, {
            error: safeMsg,
            baseBackoffMs: this.baseBackoffMs,
            maxBackoffMs: this.maxBackoffMs,
            maxRetries: this.maxRetries,
            nowMs,
          });
          this.nextAttemptAt = failInfo.nextAttemptAt;
          this.connected = false;
          this.lastError = safeMsg;
          return {
            flushed,
            remaining: this.db.getCloudOutboxStats(this.roomId).pendingCount,
            skipped: false,
            error: this.lastError,
          };
        }
        this.recordFailure(safeMsg);
        return {
          flushed,
          remaining: this.queue.length,
          skipped: false,
          error: this.lastError,
        };
      }
    }

    return { flushed, remaining: this.getPendingCount(), skipped: false };
  }

  private recordFailure(message: string): void {
    this.consecutiveFailures += 1;
    const backoff = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** (this.consecutiveFailures - 1),
    );
    this.nextAttemptAt = this.now() + backoff;
    this.connected = false;
    this.lastError = boundText(message, 300);
  }

  /** Returns current outbound queue depth and sync/redaction diagnostics. */
  getStatus(): CloudBrainStatus {
    if (this.db) {
      const stats = this.db.getCloudOutboxStats(this.roomId);
      const lastError = stats.lastError ?? this.lastError ?? null;
      return {
        mode: this.mode,
        configured: this.configured,
        connected: this.connected,
        durable: true,
        e2eeEnabled: this.roomKey !== null,
        zeroCodeRetention: true,
        backgroundEnabled: this.backgroundEnabled,
        queuedCount: stats.pendingCount,
        pendingCount: stats.pendingCount,
        failedCount: stats.failedCount,
        deadLetterCount: stats.deadLetterCount,
        syncedCount: stats.syncedCount,
        droppedCount: 0,
        redactedCount: this.redactedCount,
        auditHeadHash: this.auditHeadHash,
        lastSyncedAt: stats.lastSyncedAt ?? this.lastSyncedAt,
        lastFlushedAt: stats.lastSyncedAt ?? this.lastSyncedAt,
        lastError,
      };
    }

    const status: CloudBrainStatus = {
      mode: this.mode,
      configured: this.configured,
      connected: this.connected,
      durable: false,
      e2eeEnabled: this.roomKey !== null,
      zeroCodeRetention: true,
      backgroundEnabled: this.backgroundEnabled,
      queuedCount: this.queue.length,
      pendingCount: this.queue.length,
      failedCount: this.consecutiveFailures > 0 && this.queue.length > 0 ? this.queue.length : 0,
      deadLetterCount: 0,
      syncedCount: this.syncedCount,
      droppedCount: this.droppedCount,
      redactedCount: this.redactedCount,
      auditHeadHash: this.auditHeadHash,
      lastSyncedAt: this.lastSyncedAt,
      lastFlushedAt: this.lastSyncedAt,
      lastError: this.lastError ?? null,
    };
    return status;
  }

  /** Returns count of oldest queued items dropped because `maxQueueSize` was reached. */
  getDroppedCount(): number {
    return this.droppedCount;
  }

  /** Returns the current exponential backoff timestamp (epoch ms), or 0 when healthy. */
  getNextAttemptAt(): number {
    return this.nextAttemptAt;
  }

  /** Clears background timers cleanly without blocking shutdown. */
  close(): void {
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
