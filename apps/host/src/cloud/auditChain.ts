// Tamper-evident SHA-256 hash chain for FORGE hook audit events.
// Canonical JSON uses an explicit fixed key order so Deno/Postgres verifiers reproduce identical hashes.

import { createHash } from 'node:crypto';

export const GENESIS_HASH = '0'.repeat(64);

export interface AuditHookEventInput {
  eventType: string;
  taskId?: string | null;
  agentName?: string | null;
  toolName?: string | null;
  targetPath?: string | null;
  command?: string | null;
  summary?: string | null;
  decision: string;
  approvalId?: string | null;
  createdAt: number | string;
}

export interface ChainedHookEvent<T extends AuditHookEventInput = AuditHookEventInput> {
  seq: number;
  prevHash: string;
  entryHash: string;
  event: T;
}

export interface AuditVerificationResult {
  valid: boolean;
  total: number;
  headHash: string;
  brokenAtSeq?: number;
  reason?: string;
}

function normStr(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  return String(value);
}

function normCreatedAt(value: number | string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return String(Math.trunc(value));
  }
  return value;
}

/**
 * Produces a canonical deterministic JSON string for a hook audit record.
 * Field order is fixed and null-normalized for cross-runtime parity (Node, Deno, Postgres).
 */
export function canonicalHookRecord(
  seq: number,
  event: AuditHookEventInput,
  prevHash: string,
): string {
  return JSON.stringify({
    seq,
    prevHash,
    eventType: normStr(event.eventType),
    taskId: normStr(event.taskId),
    agentName: normStr(event.agentName),
    toolName: normStr(event.toolName),
    targetPath: normStr(event.targetPath),
    command: normStr(event.command),
    summary: normStr(event.summary),
    decision: normStr(event.decision),
    approvalId: normStr(event.approvalId),
    createdAt: normCreatedAt(event.createdAt),
  });
}

/** Computes the lowercase hex SHA-256 hash for a single chained hook event. */
export function computeAuditEntryHash(
  seq: number,
  event: AuditHookEventInput,
  prevHash: string,
): string {
  return createHash('sha256')
    .update(canonicalHookRecord(seq, event, prevHash), 'utf8')
    .digest('hex');
}

/** Builds a sequential SHA-256 hash chain (`seq: startSeq..startSeq+N-1`) from hook events. */
export function buildAuditChain<T extends AuditHookEventInput>(
  events: readonly T[],
  startSeq = 1,
  initialPrevHash: string = GENESIS_HASH,
): ChainedHookEvent<T>[] {
  const chain: ChainedHookEvent<T>[] = [];
  let prevHash = initialPrevHash;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    const seq = startSeq + i;
    const entryHash = computeAuditEntryHash(seq, event, prevHash);
    chain.push({ seq, prevHash, entryHash, event });
    prevHash = entryHash;
  }
  return chain;
}

/** Verifies monotonic `seq`, `prevHash` continuity, and recomputed SHA-256 `entryHash` for every entry. */
export function verifyAuditChain(
  chainedEvents: readonly ChainedHookEvent[],
  expectedStartSeq = 1,
  expectedInitialPrevHash: string = GENESIS_HASH,
): AuditVerificationResult {
  const total = chainedEvents.length;
  let prevHash = expectedInitialPrevHash;

  for (let i = 0; i < total; i += 1) {
    const entry = chainedEvents[i]!;
    const expectedSeq = expectedStartSeq + i;
    if (!Number.isInteger(entry.seq) || entry.seq !== expectedSeq) {
      return {
        valid: false,
        total,
        headHash: prevHash,
        brokenAtSeq: entry.seq,
        reason: `Expected seq ${expectedSeq}, got ${String(entry.seq)}`,
      };
    }
    if (entry.prevHash !== prevHash) {
      return {
        valid: false,
        total,
        headHash: prevHash,
        brokenAtSeq: entry.seq,
        reason: `prevHash mismatch at seq ${entry.seq}`,
      };
    }
    const recomputed = computeAuditEntryHash(entry.seq, entry.event, entry.prevHash);
    if (entry.entryHash !== recomputed) {
      return {
        valid: false,
        total,
        headHash: prevHash,
        brokenAtSeq: entry.seq,
        reason: `entryHash mismatch at seq ${entry.seq}`,
      };
    }
    prevHash = entry.entryHash;
  }

  return { valid: true, total, headHash: prevHash };
}
