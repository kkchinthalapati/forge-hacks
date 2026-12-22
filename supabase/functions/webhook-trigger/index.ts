// FORGE Cloud Brain — `webhook-trigger` Edge Function (Orca-Bots style)
// Receives GitHub, Slack, or generic webhook deliveries, verifies HMAC-SHA256
// signatures with constant-time comparison against FORGE_WEBHOOK_SECRET, parses
// `@forge <prompt>` commands, and appends a queued `WebhookTrigger` event to
// `public.hook_events` for the room's local host to pick up.
//
// Zero source code retention: stores only the redacted, length-bounded command
// summary — never full PR diffs, raw webhook payloads, or credentials.

import { createClient } from 'jsr:@supabase/supabase-js@2.49.1';

const GENESIS_HASH = '0'.repeat(64);
const MAX_BODY_BYTES = 256 * 1024; // 256 KiB cap
const MAX_PROMPT_CHARS = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacSha256Bytes(secret: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return new Uint8Array(sig);
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

function redactSummary(text: string): string {
  return text
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{24,}\b/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/\bfa_[A-Za-z0-9_-]{24,}\b/g, '[REDACTED]')
    .slice(0, MAX_PROMPT_CHARS);
}

function parseForgePrompt(text: string): string | null {
  const match = text.match(/(?:^|\s)@forge\s+([^\r\n]+)/i);
  if (!match) return null;
  const prompt = match[1].trim();
  return prompt.length > 0 ? redactSummary(prompt) : null;
}

function extractWebhookText(payload: Record<string, unknown>): {
  text: string;
  actor: string;
  sourceKind: string;
} {
  // GitHub issue_comment / pull_request_review_comment
  if (payload.comment && typeof payload.comment === 'object') {
    const c = payload.comment as Record<string, unknown>;
    const body = typeof c.body === 'string' ? c.body : '';
    const user = c.user && typeof c.user === 'object' ? (c.user as Record<string, unknown>) : {};
    const actor = typeof user.login === 'string' ? user.login : 'github';
    return { text: body, actor, sourceKind: 'github' };
  }
  // Slack event_callback or slash command
  if (payload.event && typeof payload.event === 'object') {
    const ev = payload.event as Record<string, unknown>;
    const body = typeof ev.text === 'string' ? ev.text : '';
    const actor = typeof ev.user === 'string' ? ev.user : 'slack';
    return { text: body, actor, sourceKind: 'slack' };
  }
  // Generic `{ text | command | message, actor? }`
  const body =
    typeof payload.text === 'string'
      ? payload.text
      : typeof payload.command === 'string'
        ? payload.command
        : typeof payload.message === 'string'
          ? payload.message
          : '';
  const actor = typeof payload.actor === 'string' ? payload.actor : 'webhook';
  return { text: body, actor, sourceKind: 'generic' };
}

async function verifySignature(
  req: Request,
  rawBody: string,
  secret: string,
): Promise<{ ok: boolean; error?: string }> {
  // 1. GitHub: X-Hub-Signature-256: sha256=<hex>
  const ghSig = req.headers.get('x-hub-signature-256');
  if (ghSig) {
    if (!ghSig.startsWith('sha256=')) {
      return { ok: false, error: 'Invalid GitHub signature scheme' };
    }
    const provided = hexToBytes(ghSig.slice('sha256='.length));
    if (!provided) return { ok: false, error: 'Malformed GitHub signature hex' };
    const expected = await hmacSha256Bytes(secret, rawBody);
    return timingSafeEqualBytes(provided, expected)
      ? { ok: true }
      : { ok: false, error: 'Signature mismatch' };
  }

  // 2. Slack: X-Slack-Signature: v0=<hex> + X-Slack-Request-Timestamp
  const slackSig = req.headers.get('x-slack-signature');
  const slackTs = req.headers.get('x-slack-request-timestamp');
  if (slackSig && slackTs) {
    const tsSec = Number(slackTs);
    if (!Number.isFinite(tsSec) || Math.abs(Math.floor(Date.now() / 1000) - tsSec) > 300) {
      return { ok: false, error: 'Stale Slack request timestamp' };
    }
    if (!slackSig.startsWith('v0=')) {
      return { ok: false, error: 'Invalid Slack signature scheme' };
    }
    const provided = hexToBytes(slackSig.slice('v0='.length));
    if (!provided) return { ok: false, error: 'Malformed Slack signature hex' };
    const expected = await hmacSha256Bytes(secret, `v0:${slackTs}:${rawBody}`);
    return timingSafeEqualBytes(provided, expected)
      ? { ok: true }
      : { ok: false, error: 'Signature mismatch' };
  }

  // 3. Generic: X-Forge-Signature-256: sha256=<hex> (or raw <hex>)
  const forgeSig = req.headers.get('x-forge-signature-256');
  if (forgeSig) {
    const hex = forgeSig.startsWith('sha256=') ? forgeSig.slice('sha256='.length) : forgeSig;
    const provided = hexToBytes(hex);
    if (!provided) return { ok: false, error: 'Malformed webhook signature hex' };
    const expected = await hmacSha256Bytes(secret, rawBody);
    return timingSafeEqualBytes(provided, expected)
      ? { ok: true }
      : { ok: false, error: 'Signature mismatch' };
  }

  return { ok: false, error: 'Missing HMAC signature header' };
}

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
    createdAt: number | string | null;
  },
  prevHash: string,
): string {
  const createdAt =
    event.createdAt === null || event.createdAt === undefined
      ? null
      : typeof event.createdAt === 'number' && Number.isFinite(event.createdAt)
        ? String(Math.trunc(event.createdAt))
        : String(event.createdAt);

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
    createdAt,
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  const webhookSecret = Deno.env.get('FORGE_WEBHOOK_SECRET');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!webhookSecret || !supabaseUrl || !supabaseServiceKey) {
    return jsonResponse(500, { error: 'Webhook configuration incomplete' });
  }

  const rawBody = await req.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: 'Webhook payload too large' });
  }

  const verification = await verifySignature(req, rawBody, webhookSecret);
  if (!verification.ok) {
    return jsonResponse(401, { error: verification.error ?? 'Unauthorized' });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON payload' });
  }
  const payload = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};

  // Support Slack URL verification challenge after HMAC check.
  if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
    return jsonResponse(200, { challenge: payload.challenge });
  }

  const url = new URL(req.url);
  const roomId =
    (typeof payload.roomId === 'string' ? payload.roomId : null) ??
    url.searchParams.get('roomId') ??
    Deno.env.get('FORGE_DEFAULT_ROOM_ID') ??
    '';
  if (!UUID_RE.test(roomId)) {
    return jsonResponse(400, { error: 'Missing or invalid roomId' });
  }

  const { text, actor, sourceKind } = extractWebhookText(payload);
  const prompt = parseForgePrompt(text);
  if (!prompt) {
    return jsonResponse(200, { accepted: false, reason: 'No @forge command found' });
  }

  const adminClient = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Read current chain head to compute matching SHA-256 entry_hash.
  // The DB trigger enforces serialization and rejects any concurrent fork.
  const { data: latest } = await adminClient
    .from('hook_events')
    .select('seq_num, entry_hash')
    .eq('room_id', roomId)
    .order('seq_num', { ascending: false })
    .limit(1)
    .maybeSingle();

  const nextSeq = latest ? Number(latest.seq_num) + 1 : 1;
  const prevHash = latest ? String(latest.entry_hash) : GENESIS_HASH;
  const eventCreatedAtMs = Date.now();
  const safeActor = actor.slice(0, 80);
  const eventPayload = {
    eventType: 'WebhookTrigger',
    taskId: null,
    agentName: `${sourceKind}:${safeActor}`.slice(0, 100),
    toolName: `webhook:${sourceKind}`,
    targetPath: null,
    command: `@forge ${prompt}`.slice(0, 1024),
    summary: `[${sourceKind}] @forge command queued from ${safeActor}: ${prompt}`.slice(0, 2000),
    decision: 'ask',
    approvalId: null,
    createdAt: eventCreatedAtMs,
  };
  const entryHash = await sha256Hex(canonicalHookRecord(nextSeq, eventPayload, prevHash));

  const { data: inserted, error: insertErr } = await adminClient
    .from('hook_events')
    .insert({
      room_id: roomId,
      seq_num: nextSeq,
      prev_hash: prevHash,
      entry_hash: entryHash,
      event_type: eventPayload.eventType,
      task_id: eventPayload.taskId,
      agent_name: eventPayload.agentName,
      tool_name: eventPayload.toolName,
      target_path: eventPayload.targetPath,
      command: eventPayload.command,
      summary: eventPayload.summary,
      decision: eventPayload.decision,
      approval_id: eventPayload.approvalId,
      source: 'webhook',
      event_created_at_ms: eventPayload.createdAt,
    })
    .select('id, seq_num, entry_hash')
    .single();

  if (insertErr) {
    return jsonResponse(500, { error: 'Failed to queue webhook trigger' });
  }

  return jsonResponse(202, {
    accepted: true,
    roomId,
    eventId: inserted.id,
    seqNum: inserted.seq_num,
    entryHash: inserted.entry_hash,
    prompt,
  });
});
