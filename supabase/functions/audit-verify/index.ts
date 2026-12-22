// FORGE Cloud Brain — `audit-verify` Edge Function
// Authenticates the caller JWT via a user-scoped Supabase client (strictly
// respecting RLS), loads the room's `hook_events` ordered by `seq_num`, and
// recomputes the SHA-256 hash chain byte-for-byte matching
// `apps/host/src/cloud/auditChain.ts`.

import { createClient } from 'jsr:@supabase/supabase-js@2.49.1';

const GENESIS_HASH = '0'.repeat(64);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 500;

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
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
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

interface HookEventRow {
  seq_num: number;
  prev_hash: string;
  entry_hash: string;
  event_type: string;
  task_id: string | null;
  agent_name: string | null;
  tool_name: string | null;
  target_path: string | null;
  command: string | null;
  summary: string | null;
  decision: string;
  approval_id: string | null;
  event_created_at_ms: number | string | null;
}

// Byte-for-byte canonical record matching `apps/host/src/cloud/auditChain.ts`.
function canonicalHookRecord(seq: number, row: HookEventRow, prevHash: string): string {
  const createdAt =
    row.event_created_at_ms === null || row.event_created_at_ms === undefined
      ? null
      : typeof row.event_created_at_ms === 'number' && Number.isFinite(row.event_created_at_ms)
        ? String(Math.trunc(row.event_created_at_ms))
        : String(row.event_created_at_ms);

  return JSON.stringify({
    seq,
    prevHash,
    eventType: row.event_type,
    taskId: row.task_id ?? null,
    agentName: row.agent_name ?? null,
    toolName: row.tool_name ?? null,
    targetPath: row.target_path ?? null,
    command: row.command ?? null,
    summary: row.summary ?? null,
    decision: row.decision,
    approvalId: row.approval_id ?? null,
    createdAt,
  });
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return jsonResponse(req, 405, { error: 'Method not allowed' });
  }

  const origin = req.headers.get('origin');
  if (origin && !getAllowedOrigins().has(origin)) {
    return jsonResponse(req, 403, { error: 'Origin not allowed' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!supabaseUrl || !supabaseAnonKey) {
    return jsonResponse(req, 500, { error: 'Server configuration incomplete' });
  }

  const authHeader = req.headers.get('authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonResponse(req, 401, { error: 'Missing bearer session token' });
  }

  // User-scoped client: RLS enforces room membership on every query.
  const userClient = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) {
    return jsonResponse(req, 401, { error: 'Invalid or expired session' });
  }

  let roomId = new URL(req.url).searchParams.get('roomId') ?? '';
  if (!roomId && req.method === 'POST') {
    try {
      const body = (await req.json()) as Record<string, unknown>;
      if (typeof body?.roomId === 'string') {
        roomId = body.roomId.trim();
      }
    } catch {
      return jsonResponse(req, 400, { error: 'Invalid JSON request body' });
    }
  }
  if (!UUID_RE.test(roomId)) {
    return jsonResponse(req, 400, { error: 'Missing or invalid roomId UUID' });
  }

  // Explicitly confirm caller can see the room (distinguishes unauthorized vs empty).
  const { data: roomRow, error: roomErr } = await userClient
    .from('rooms')
    .select('id')
    .eq('id', roomId)
    .maybeSingle();

  if (roomErr) {
    return jsonResponse(req, 500, { error: 'Failed to verify room access' });
  }
  if (!roomRow) {
    return jsonResponse(req, 403, { error: 'Room not found or access denied' });
  }

  let expectedSeq = 1;
  let expectedPrevHash = GENESIS_HASH;
  let total = 0;
  let offset = 0;

  while (true) {
    const { data: rows, error: fetchErr } = await userClient
      .from('hook_events')
      .select(
        'seq_num, prev_hash, entry_hash, event_type, task_id, agent_name, tool_name, target_path, command, summary, decision, approval_id, event_created_at_ms',
      )
      .eq('room_id', roomId)
      .order('seq_num', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (fetchErr) {
      return jsonResponse(req, 500, { error: 'Failed to read audit chain' });
    }
    if (!rows || rows.length === 0) {
      break;
    }

    for (const rawRow of rows) {
      const row = rawRow as HookEventRow;
      const actualSeq = Number(row.seq_num);
      total++;

      if (actualSeq !== expectedSeq) {
        return jsonResponse(req, 200, {
          valid: false,
          total,
          headHash: expectedPrevHash,
          firstBrokenSeq: actualSeq,
          reason: `Expected seq_num ${expectedSeq}, got ${actualSeq}`,
        });
      }

      if (row.prev_hash !== expectedPrevHash) {
        return jsonResponse(req, 200, {
          valid: false,
          total,
          headHash: expectedPrevHash,
          firstBrokenSeq: actualSeq,
          reason: `prev_hash mismatch at seq_num ${actualSeq}`,
        });
      }

      const recomputed = await sha256Hex(canonicalHookRecord(actualSeq, row, expectedPrevHash));
      if (row.entry_hash !== recomputed) {
        return jsonResponse(req, 200, {
          valid: false,
          total,
          headHash: expectedPrevHash,
          firstBrokenSeq: actualSeq,
          reason: `entry_hash mismatch at seq_num ${actualSeq}`,
        });
      }

      expectedPrevHash = row.entry_hash;
      expectedSeq++;
    }

    if (rows.length < PAGE_SIZE) {
      break;
    }
    offset += PAGE_SIZE;
  }

  return jsonResponse(req, 200, {
    valid: true,
    total,
    headHash: expectedPrevHash,
  });
});
