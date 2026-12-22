// FORGE Cloud Brain — `forge-sync` Edge Function
// Offline-first zero-code-retention relay receiver for local FORGE hosts.
//
// Security model:
//   - `verify_jwt = false` in `supabase/config.toml` because local host daemons
//     authenticate with a per-laptop `x-forge-device-key` header (no user JWT).
//   - Hashes `x-forge-device-key` with SHA-256 and looks up `public.host_devices`
//     where `revoked_at IS NULL` using `SUPABASE_SERVICE_ROLE_KEY` (never leaked).
//   - Resolves the trusted `room_id` strictly from the matched `host_devices` row
//     (never trusts a client-supplied `room_id` for DB writes; returns 403 on mismatch).
//   - Strict CORS allowlist, 512 KiB request body cap, 100 items/request cap.
//   - Explicit allow-listed columns per table (zero source-code fields accepted).
//   - Secondary defense-in-depth secret scan rejects stray credentials before write.
//   - Verifies canonical SHA-256 `hook_events` chain hashes before insert,
//     enforces `enc:v1:` AES-256-GCM envelopes when `is_e2ee = true` (or room requires E2EE),
//     and enforces fail-closed `expires_at` semantics on `approvals`.

import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2.49.1';

const MAX_BODY_BYTES = 512 * 1024; // 512 KiB cap
const MAX_BATCH_ITEMS = 100;
const MIN_DEVICE_KEY_LEN = 16;
const MAX_DEVICE_KEY_LEN = 512;

const HEX64_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Strict match for `apps/host/src/cloud/e2ee.ts`: `enc:v1:<12B iv b64u>:<>=16B ct+tag b64u>`.
const E2EE_ENVELOPE_RE = /^enc:v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22,}$/;

const ALLOWED_TABLES = new Set([
  'hook_events',
  'anchored_comments',
  'handoffs',
  'approvals',
]);

const ALLOWED_HOOK_EVENT_TYPES = new Set([
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'Verification',
  'Approval',
  'Overlap',
  'Handoff',
  'WebhookTrigger',
]);
const ALLOWED_DECISIONS = new Set(['allow', 'deny', 'ask']);
const ALLOWED_COMMENT_TARGETS = new Set(['diff-line', 'hook-event', 'task', 'message']);
const ALLOWED_AUTHOR_ROLES = new Set(['host', 'editor', 'viewer', 'agent']);
const ALLOWED_PARTICIPANT_KINDS = new Set(['human', 'agent']);
const ALLOWED_APPROVAL_KINDS = new Set(['plan', 'task-launch', 'agent-action', 'merge']);
const ALLOWED_APPROVAL_STATUSES = new Set(['pending', 'approved', 'denied', 'expired']);

// Zero-code-retention guard: reject any item carrying raw source, diff, or dump keys.
const DISALLOWED_FIELDS = new Set([
  'payload_json',
  'payloadjson',
  'content',
  'diff',
  'patch',
  'stdout',
  'stderr',
  'file_content',
  'filecontent',
  'source',
  'source_code',
  'sourcecode',
  'code',
  'raw_body',
  'rawbody',
  'body_raw',
]);

// Secondary defense-in-depth secret patterns (mirrors `apps/host/src/runtime/redact.ts`).
const SECRET_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'forge_agent_token', re: /\bfa_[A-Za-z0-9_-]{24,}\b/ },
  { name: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'stripe_key', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: 'api_key_sk', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'npm_token', re: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  {
    name: 'database_url',
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:/@]+:[^\s/@]+@/,
  },
  { name: 'private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  {
    name: 'pgp_private_key',
    re: new RegExp('-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----'),
  },
  {
    name: 'generic_secret_assignment',
    re: /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|secret[_-]?key|password|passwd)\s*[:=]\s*(['"]?)(?!\[redacted\])(?=[A-Za-z0-9._~+/=-]*\d)(?=[A-Za-z0-9._~+/=-]*[A-Za-z])[A-Za-z0-9._~+/=-]{16,}\1/i,
  },
];

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

function getAllowedOrigins(): Set<string> {
  const raw = Deno.env.get('FORGE_ALLOWED_ORIGINS') ?? '';
  const configured = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return new Set(configured.length > 0 ? configured : DEFAULT_ALLOWED_ORIGINS);
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  const allowed = getAllowedOrigins();
  const headers: Record<string, string> = {
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type, x-forge-device-key, x-forge-room-id, x-forge-zero-code-retention',
    'Content-Type': 'application/json; charset=utf-8',
  };
  if (origin && allowed.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(
  req: Request,
  status: number,
  body: Record<string, unknown>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders(req),
  });
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function detectSecretName(value: string, deviceKey: string): string | null {
  if (!value) return null;
  if (deviceKey.length >= 8 && value.includes(deviceKey)) {
    return 'device_key_echo';
  }
  for (const rule of SECRET_PATTERNS) {
    if (rule.re.test(value)) return rule.name;
  }
  return null;
}

function checkDisallowedFields(data: Record<string, unknown>): string | null {
  for (const key of Object.keys(data)) {
    if (DISALLOWED_FIELDS.has(key.toLowerCase())) {
      return key;
    }
  }
  return null;
}

function checkStringSecrets(
  fields: ReadonlyArray<string | null | undefined>,
  deviceKey: string,
): string | null {
  for (const field of fields) {
    if (typeof field !== 'string' || !field) continue;
    const hit = detectSecretName(field, deviceKey);
    if (hit) return hit;
  }
  return null;
}

function asOptionalString(value: unknown, maxLen: number): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  if (value.length > maxLen) return { ok: false };
  return { ok: true, value };
}

function asRequiredString(
  value: unknown,
  minLen: number,
  maxLen: number,
): { ok: true; value: string } | { ok: false } {
  if (typeof value !== 'string') return { ok: false };
  if (value.length < minLen || value.length > maxLen) return { ok: false };
  return { ok: true, value };
}

function parseTimestampIso(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const d = new Date(Math.trunc(value));
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return new Date(ms).toISOString();
  }
  return null;
}

// Byte-for-byte canonical record matching `apps/host/src/cloud/auditChain.ts`
// and `supabase/functions/audit-verify/index.ts`.
function canonicalHookRecord(
  seq: number,
  event: {
    eventType: string;
    taskId: string | null;
    agentName: string | null;
    toolName: string | null;
    targetPath: string | null;
    command: string | null;
    summary: string;
    decision: string;
    approvalId: string | null;
    eventCreatedAtMs: number;
  },
  prevHash: string,
): string {
  return JSON.stringify({
    seq,
    prevHash,
    eventType: event.eventType,
    taskId: event.taskId ?? null,
    agentName: event.agentName ?? null,
    toolName: event.toolName ?? null,
    targetPath: event.targetPath ?? null,
    command: event.command ?? null,
    summary: event.summary ?? null,
    decision: event.decision,
    approvalId: event.approvalId ?? null,
    createdAt: String(Math.trunc(event.eventCreatedAtMs)),
  });
}

function matchesTrustedRoom(
  clientRoomId: string,
  trustedRoomId: string,
  trustedRoomCode: string,
): boolean {
  const trimmed = clientRoomId.trim();
  if (!trimmed) return true;
  if (UUID_RE.test(trimmed)) {
    return trimmed.toLowerCase() === trustedRoomId.toLowerCase();
  }
  return trimmed.toUpperCase() === trustedRoomCode.toUpperCase();
}

interface SyncCounts {
  hook_events: number;
  anchored_comments: number;
  handoffs: number;
  approvals: number;
}

interface RejectedItem {
  index: number;
  table: string;
  reason: string;
}

async function processHookEvent(
  adminClient: SupabaseClient,
  trustedRoomId: string,
  deviceKey: string,
  data: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const seqNum = typeof data.seq_num === 'number' && Number.isInteger(data.seq_num) && data.seq_num >= 1
    ? data.seq_num
    : null;
  if (seqNum === null) return { ok: false, reason: 'invalid_seq_num' };

  const prevHash = typeof data.prev_hash === 'string' && HEX64_RE.test(data.prev_hash)
    ? data.prev_hash
    : null;
  const entryHash = typeof data.entry_hash === 'string' && HEX64_RE.test(data.entry_hash)
    ? data.entry_hash
    : null;
  if (!prevHash || !entryHash) return { ok: false, reason: 'invalid_chain_hash' };

  const eventType = typeof data.event_type === 'string' && ALLOWED_HOOK_EVENT_TYPES.has(data.event_type)
    ? data.event_type
    : null;
  if (!eventType) return { ok: false, reason: 'invalid_event_type' };

  const decision = typeof data.decision === 'string' && ALLOWED_DECISIONS.has(data.decision)
    ? data.decision
    : null;
  if (!decision) return { ok: false, reason: 'invalid_decision' };

  const rawMs = data.event_created_at_ms;
  if (typeof rawMs !== 'number' || !Number.isFinite(rawMs) || rawMs < 0) {
    return { ok: false, reason: 'invalid_event_created_at_ms' };
  }
  const eventCreatedAtMs = Math.trunc(rawMs);

  const localEventId = asOptionalString(data.event_id, 120);
  const taskId = asOptionalString(data.task_id, 120);
  const agentName = asOptionalString(data.agent_name, 100);
  const toolName = asOptionalString(data.tool_name, 100);
  const targetPath = asOptionalString(data.target_path, 512);
  const command = asOptionalString(data.command, 1024);
  const summary = asRequiredString(data.summary, 0, 2000);
  const approvalId = asOptionalString(data.approval_id, 120);

  if (
    !localEventId.ok || !taskId.ok || !agentName.ok || !toolName.ok ||
    !targetPath.ok || !command.ok || !summary.ok || !approvalId.ok
  ) {
    return { ok: false, reason: 'field_type_or_length_violation' };
  }

  // Secondary secret check: reject (never mutate) so the SHA-256 chain stays consistent.
  const secretHit = checkStringSecrets(
    [
      localEventId.value,
      taskId.value,
      agentName.value,
      toolName.value,
      targetPath.value,
      command.value,
      summary.value,
      approvalId.value,
    ],
    deviceKey,
  );
  if (secretHit) return { ok: false, reason: `secret_detected:${secretHit}` };

  // Verify the submitted entry_hash reproduces canonically before writing.
  const expectedHash = await sha256Hex(
    canonicalHookRecord(
      seqNum,
      {
        eventType,
        taskId: taskId.value,
        agentName: agentName.value,
        toolName: toolName.value,
        targetPath: targetPath.value,
        command: command.value,
        summary: summary.value,
        decision,
        approvalId: approvalId.value,
        eventCreatedAtMs,
      },
      prevHash,
    ),
  );
  if (expectedHash !== entryHash) {
    return { ok: false, reason: 'entry_hash_mismatch' };
  }

  const { error } = await adminClient.from('hook_events').insert({
    room_id: trustedRoomId,
    seq_num: seqNum,
    prev_hash: prevHash,
    entry_hash: entryHash,
    local_event_id: localEventId.value,
    event_type: eventType,
    task_id: taskId.value,
    agent_name: agentName.value,
    tool_name: toolName.value,
    target_path: targetPath.value,
    command: command.value,
    summary: summary.value,
    decision,
    approval_id: approvalId.value,
    source: 'local-host',
    event_created_at_ms: eventCreatedAtMs,
  });

  if (error) {
    if (error.code === '23505') return { ok: false, reason: 'duplicate_seq_num' };
    if (error.code === 'P0001') return { ok: false, reason: 'audit_chain_violation' };
    return { ok: false, reason: 'db_insert_failed' };
  }

  return { ok: true };
}

async function processAnchoredComment(
  adminClient: SupabaseClient,
  trustedRoomId: string,
  roomRequiresE2ee: boolean,
  deviceKey: string,
  data: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const localCommentId = asOptionalString(data.comment_id, 120);
  const taskId = asOptionalString(data.task_id, 120);
  const targetType = typeof data.target_type === 'string' && ALLOWED_COMMENT_TARGETS.has(data.target_type)
    ? data.target_type
    : null;
  const targetId = asRequiredString(data.target_id, 1, 160);
  const filePath = asOptionalString(data.file_path, 512);
  const authorName = asRequiredString(data.author_name, 1, 80);
  const authorRole = typeof data.author_role === 'string' && ALLOWED_AUTHOR_ROLES.has(data.author_role)
    ? data.author_role
    : null;
  const body = asRequiredString(data.body, 1, 8192);
  const isE2ee = Boolean(data.is_e2ee);
  const resolved = Boolean(data.resolved);
  const lineNumber =
    data.line_number === null || data.line_number === undefined
      ? null
      : typeof data.line_number === 'number' && Number.isInteger(data.line_number) && data.line_number >= 1
        ? data.line_number
        : undefined;

  if (
    !localCommentId.ok || !taskId.ok || !targetType || !targetId.ok ||
    !filePath.ok || !authorName.ok || !authorRole || !body.ok || lineNumber === undefined
  ) {
    return { ok: false, reason: 'field_type_or_length_violation' };
  }

  if (roomRequiresE2ee && !isE2ee) {
    return { ok: false, reason: 'e2ee_required' };
  }
  if (isE2ee && !E2EE_ENVELOPE_RE.test(body.value)) {
    return { ok: false, reason: 'invalid_e2ee_envelope' };
  }

  const secretFields: Array<string | null> = [
    localCommentId.value,
    taskId.value,
    targetId.value,
    filePath.value,
    authorName.value,
  ];
  if (!isE2ee) {
    secretFields.push(body.value);
  }
  const secretHit = checkStringSecrets(secretFields, deviceKey);
  if (secretHit) return { ok: false, reason: `secret_detected:${secretHit}` };

  const createdAtIso = parseTimestampIso(data.created_at) ?? new Date().toISOString();
  const row = {
    room_id: trustedRoomId,
    local_comment_id: localCommentId.value,
    task_id: taskId.value,
    target_type: targetType,
    target_id: targetId.value,
    file_path: filePath.value,
    line_number: lineNumber,
    author_id: null,
    author_name: authorName.value,
    author_role: authorRole,
    body: body.value,
    is_e2ee: isE2ee,
    resolved,
    created_at: createdAtIso,
  };

  if (localCommentId.value) {
    const { data: existing, error: lookupErr } = await adminClient
      .from('anchored_comments')
      .select('id')
      .eq('room_id', trustedRoomId)
      .eq('local_comment_id', localCommentId.value)
      .maybeSingle();

    if (lookupErr) return { ok: false, reason: 'db_lookup_failed' };
    if (existing) {
      const { error: updateErr } = await adminClient
        .from('anchored_comments')
        .update({
          task_id: row.task_id,
          target_type: row.target_type,
          target_id: row.target_id,
          file_path: row.file_path,
          line_number: row.line_number,
          author_name: row.author_name,
          author_role: row.author_role,
          body: row.body,
          is_e2ee: row.is_e2ee,
          resolved: row.resolved,
        })
        .eq('id', existing.id)
        .eq('room_id', trustedRoomId);

      return updateErr ? { ok: false, reason: 'db_update_failed' } : { ok: true };
    }
  }

  const { error } = await adminClient.from('anchored_comments').insert(row);
  return error ? { ok: false, reason: 'db_insert_failed' } : { ok: true };
}

async function processHandoff(
  adminClient: SupabaseClient,
  trustedRoomId: string,
  roomRequiresE2ee: boolean,
  deviceKey: string,
  data: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const localHandoffId = asOptionalString(data.handoff_id, 120);
  const taskId = asOptionalString(data.task_id, 120);
  const fromName = asRequiredString(data.from_name, 1, 80);
  const fromKind = typeof data.from_kind === 'string' && ALLOWED_PARTICIPANT_KINDS.has(data.from_kind)
    ? data.from_kind
    : null;
  const toName = asRequiredString(data.to_name, 1, 80);
  const toKind = typeof data.to_kind === 'string' && ALLOWED_PARTICIPANT_KINDS.has(data.to_kind)
    ? data.to_kind
    : null;
  const summary = asRequiredString(data.summary, 1, 8192);
  const branchName = asOptionalString(data.branch_name, 180);
  const isE2ee = Boolean(data.is_e2ee);

  if (
    !localHandoffId.ok || !taskId.ok || !fromName.ok || !fromKind ||
    !toName.ok || !toKind || !summary.ok || !branchName.ok
  ) {
    return { ok: false, reason: 'field_type_or_length_violation' };
  }

  if (roomRequiresE2ee && !isE2ee) {
    return { ok: false, reason: 'e2ee_required' };
  }
  if (isE2ee && !E2EE_ENVELOPE_RE.test(summary.value)) {
    return { ok: false, reason: 'invalid_e2ee_envelope' };
  }

  let decisions: string[] = [];
  if (data.decisions !== undefined && data.decisions !== null) {
    if (!Array.isArray(data.decisions) || data.decisions.length > 25) {
      return { ok: false, reason: 'invalid_decisions' };
    }
    for (const item of data.decisions) {
      if (typeof item !== 'string' || item.length > 1000) {
        return { ok: false, reason: 'invalid_decisions' };
      }
      decisions.push(item);
    }
    if (new TextEncoder().encode(JSON.stringify(decisions)).byteLength > 8192) {
      return { ok: false, reason: 'decisions_too_large' };
    }
  }

  const secretFields: Array<string | null> = [
    localHandoffId.value,
    taskId.value,
    fromName.value,
    toName.value,
    branchName.value,
    ...decisions,
  ];
  if (!isE2ee) {
    secretFields.push(summary.value);
  }
  const secretHit = checkStringSecrets(secretFields, deviceKey);
  if (secretHit) return { ok: false, reason: `secret_detected:${secretHit}` };

  const createdAtIso = parseTimestampIso(data.created_at) ?? new Date().toISOString();
  const row = {
    room_id: trustedRoomId,
    local_handoff_id: localHandoffId.value,
    task_id: taskId.value,
    from_user_id: null,
    from_name: fromName.value,
    from_kind: fromKind,
    to_name: toName.value,
    to_kind: toKind,
    summary: summary.value,
    is_e2ee: isE2ee,
    branch_name: branchName.value,
    decisions,
    created_at: createdAtIso,
  };

  if (localHandoffId.value) {
    const { data: existing, error: lookupErr } = await adminClient
      .from('handoffs')
      .select('id')
      .eq('room_id', trustedRoomId)
      .eq('local_handoff_id', localHandoffId.value)
      .maybeSingle();

    if (lookupErr) return { ok: false, reason: 'db_lookup_failed' };
    if (existing) {
      const { error: updateErr } = await adminClient
        .from('handoffs')
        .update({
          task_id: row.task_id,
          from_name: row.from_name,
          from_kind: row.from_kind,
          to_name: row.to_name,
          to_kind: row.to_kind,
          summary: row.summary,
          is_e2ee: row.is_e2ee,
          branch_name: row.branch_name,
          decisions: row.decisions,
        })
        .eq('id', existing.id)
        .eq('room_id', trustedRoomId);

      return updateErr ? { ok: false, reason: 'db_update_failed' } : { ok: true };
    }
  }

  const { error } = await adminClient.from('handoffs').insert(row);
  return error ? { ok: false, reason: 'db_insert_failed' } : { ok: true };
}

async function processApproval(
  adminClient: SupabaseClient,
  trustedRoomId: string,
  deviceKey: string,
  data: Record<string, unknown>,
  nowMs: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const localApprovalId = asRequiredString(data.approval_id, 1, 120);
  const taskId = asOptionalString(data.task_id, 120);
  const sessionId = asOptionalString(data.session_id, 120);
  const kind = typeof data.kind === 'string' && ALLOWED_APPROVAL_KINDS.has(data.kind)
    ? data.kind
    : null;
  const title = asRequiredString(data.title, 1, 240);
  const description = asRequiredString(data.description ?? '', 0, 2000);
  const toolName = asOptionalString(data.tool_name, 100);
  const targetPath = asOptionalString(data.target_path, 512);
  const command = asOptionalString(data.command, 1024);
  const rawStatus = typeof data.status === 'string' && ALLOWED_APPROVAL_STATUSES.has(data.status)
    ? data.status
    : null;
  const requestedBy = asRequiredString(data.requested_by, 1, 100);
  const decisionNote = asOptionalString(data.decision_note, 1000);

  if (
    !localApprovalId.ok || !taskId.ok || !sessionId.ok || !kind || !title.ok ||
    !description.ok || !toolName.ok || !targetPath.ok || !command.ok ||
    !rawStatus || !requestedBy.ok || !decisionNote.ok
  ) {
    return { ok: false, reason: 'field_type_or_length_violation' };
  }

  // Fail-closed expiration validation: reject missing/invalid/non-increasing `expires_at`.
  const expiresAtIso = parseTimestampIso(data.expires_at);
  if (!expiresAtIso) {
    return { ok: false, reason: 'invalid_expires_at' };
  }
  const expiresAtMs = Date.parse(expiresAtIso);
  const createdAtIso = parseTimestampIso(data.created_at) ?? new Date(nowMs).toISOString();
  const createdAtMs = Date.parse(createdAtIso);
  if (expiresAtMs <= createdAtMs) {
    return { ok: false, reason: 'expires_at_before_created_at' };
  }

  // Fail-closed status enforcement against current server clock.
  let effectiveStatus = rawStatus;
  let decidedAtIso = parseTimestampIso(data.decided_at);
  if (expiresAtMs <= nowMs) {
    if (effectiveStatus === 'approved') {
      return { ok: false, reason: 'approval_expired' };
    }
    if (effectiveStatus === 'pending') {
      effectiveStatus = 'expired';
      decidedAtIso = new Date(nowMs).toISOString();
    }
  }
  if (effectiveStatus === 'pending') {
    decidedAtIso = null;
  }

  const secretHit = checkStringSecrets(
    [
      localApprovalId.value,
      taskId.value,
      sessionId.value,
      title.value,
      description.value,
      toolName.value,
      targetPath.value,
      command.value,
      requestedBy.value,
      decisionNote.value,
    ],
    deviceKey,
  );
  if (secretHit) return { ok: false, reason: `secret_detected:${secretHit}` };

  const { error } = await adminClient
    .from('approvals')
    .upsert(
      {
        room_id: trustedRoomId,
        local_approval_id: localApprovalId.value,
        task_id: taskId.value,
        session_id: sessionId.value,
        kind,
        title: title.value,
        description: description.value,
        tool_name: toolName.value,
        target_path: targetPath.value,
        command: command.value,
        status: effectiveStatus,
        requested_by: requestedBy.value,
        decided_by: null,
        decision_note: decisionNote.value,
        expires_at: expiresAtIso,
        created_at: createdAtIso,
        decided_at: decidedAtIso,
      },
      { onConflict: 'room_id,local_approval_id' },
    );

  return error ? { ok: false, reason: 'db_upsert_failed' } : { ok: true };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== 'POST') {
    return jsonResponse(req, 405, { error: 'Method not allowed' });
  }

  const origin = req.headers.get('origin');
  if (origin && !getAllowedOrigins().has(origin)) {
    return jsonResponse(req, 403, { error: 'Origin not allowed' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseServiceKey) {
    return jsonResponse(req, 500, { error: 'Server configuration incomplete' });
  }

  // Enforce device-key authentication (`x-forge-device-key`).
  const rawDeviceKey = (req.headers.get('x-forge-device-key') ?? '').trim();
  if (rawDeviceKey.length < MIN_DEVICE_KEY_LEN || rawDeviceKey.length > MAX_DEVICE_KEY_LEN) {
    return jsonResponse(req, 401, { error: 'Missing or invalid device key' });
  }

  // Early Content-Length check + exact UTF-8 byte cap.
  const declaredLen = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    return jsonResponse(req, 413, { error: 'Request payload exceeds 512 KiB limit' });
  }
  const rawBody = await req.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return jsonResponse(req, 413, { error: 'Request payload exceeds 512 KiB limit' });
  }

  const deviceKeyHash = await sha256Hex(rawDeviceKey);
  const adminClient = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Look up active host device solely by SHA-256 digest (`revoked_at IS NULL`).
  const { data: device, error: deviceErr } = await adminClient
    .from('host_devices')
    .select('id, room_id, revoked_at')
    .eq('device_key_hash', deviceKeyHash)
    .maybeSingle();

  if (deviceErr) {
    return jsonResponse(req, 500, { error: 'Device authentication failed' });
  }
  if (!device || device.revoked_at !== null) {
    return jsonResponse(req, 401, { error: 'Invalid or revoked device key' });
  }

  const trustedRoomId = String(device.room_id);
  const { data: room, error: roomErr } = await adminClient
    .from('rooms')
    .select('id, room_code, status, e2ee_required')
    .eq('id', trustedRoomId)
    .maybeSingle();

  if (roomErr) {
    return jsonResponse(req, 500, { error: 'Room lookup failed' });
  }
  if (!room || room.status !== 'active') {
    return jsonResponse(req, 403, { error: 'Room is not active' });
  }

  const trustedRoomCode = String(room.room_code);
  const roomRequiresE2ee = Boolean(room.e2ee_required);

  // Reject client-supplied room mismatch immediately; never trust client `room_id` for writes.
  const headerRoomId = req.headers.get('x-forge-room-id') ?? '';
  if (!matchesTrustedRoom(headerRoomId, trustedRoomId, trustedRoomCode)) {
    return jsonResponse(req, 403, { error: 'Room mismatch' });
  }

  if (req.headers.get('x-forge-zero-code-retention') === '0') {
    return jsonResponse(req, 400, { error: 'zero_code_retention must be enabled' });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonResponse(req, 400, { error: 'Invalid JSON request body' });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return jsonResponse(req, 400, { error: 'Request body must be a JSON object' });
  }
  const envelope = parsed as Record<string, unknown>;

  if (envelope.zero_code_retention === false) {
    return jsonResponse(req, 400, { error: 'zero_code_retention must be true' });
  }
  if (typeof envelope.room_id === 'string') {
    if (!matchesTrustedRoom(envelope.room_id, trustedRoomId, trustedRoomCode)) {
      return jsonResponse(req, 403, { error: 'Room mismatch' });
    }
  }

  if (!Array.isArray(envelope.items)) {
    return jsonResponse(req, 400, { error: 'items must be an array' });
  }
  if (envelope.items.length > MAX_BATCH_ITEMS) {
    return jsonResponse(req, 413, {
      error: `Batch exceeds maximum of ${MAX_BATCH_ITEMS} items`,
    });
  }

  // Record host device heartbeat (actual schema column: `host_devices.last_heartbeat_at`).
  const nowMs = Date.now();
  await adminClient
    .from('host_devices')
    .update({ last_heartbeat_at: new Date(nowMs).toISOString() })
    .eq('id', device.id);

  const synced: SyncCounts = {
    hook_events: 0,
    anchored_comments: 0,
    handoffs: 0,
    approvals: 0,
  };
  const rejected: RejectedItem[] = [];

  for (let i = 0; i < envelope.items.length; i++) {
    const rawItem = envelope.items[i];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      rejected.push({ index: i, table: 'unknown', reason: 'invalid_item_envelope' });
      continue;
    }

    const item = rawItem as Record<string, unknown>;
    const table = typeof item.table === 'string' ? item.table : 'unknown';
    if (!ALLOWED_TABLES.has(table)) {
      rejected.push({ index: i, table, reason: 'disallowed_table' });
      continue;
    }

    if (!item.data || typeof item.data !== 'object' || Array.isArray(item.data)) {
      rejected.push({ index: i, table, reason: 'invalid_item_data' });
      continue;
    }
    const data = item.data as Record<string, unknown>;

    const disallowedKey = checkDisallowedFields(data);
    if (disallowedKey) {
      rejected.push({ index: i, table, reason: `disallowed_field:${disallowedKey}` });
      continue;
    }

    let result: { ok: true } | { ok: false; reason: string };
    if (table === 'hook_events') {
      result = await processHookEvent(adminClient, trustedRoomId, rawDeviceKey, data);
    } else if (table === 'anchored_comments') {
      result = await processAnchoredComment(
        adminClient,
        trustedRoomId,
        roomRequiresE2ee,
        rawDeviceKey,
        data,
      );
    } else if (table === 'handoffs') {
      result = await processHandoff(
        adminClient,
        trustedRoomId,
        roomRequiresE2ee,
        rawDeviceKey,
        data,
      );
    } else {
      result = await processApproval(adminClient, trustedRoomId, rawDeviceKey, data, nowMs);
    }

    if (result.ok) {
      synced[table as keyof SyncCounts] += 1;
    } else {
      rejected.push({ index: i, table, reason: result.reason });
    }
  }

  return jsonResponse(req, 200, {
    ok: true,
    synced,
    rejected,
  });
});
