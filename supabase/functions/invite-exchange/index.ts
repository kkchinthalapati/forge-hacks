// FORGE Cloud Brain — `invite-exchange` Edge Function
// Exchanges a short-lived invite code for a scoped `room_members` row.
// Security:
//   - Verifies caller JWT via user-scoped client (never trusts body userId).
//   - Hashes invite code with SHA-256 before lookup (plaintext never stored).
//   - Atomically increments `use_count` with optimistic CAS (prevents races).
//   - Uses server-side SUPABASE_SERVICE_ROLE_KEY strictly inside the function;
//     never returns service credentials to the caller.

import { createClient } from 'jsr:@supabase/supabase-js@2.49.1';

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

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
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
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceKey) {
    return jsonResponse(req, 500, { error: 'Server configuration incomplete' });
  }

  const authHeader = req.headers.get('authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonResponse(req, 401, { error: 'Missing bearer session token' });
  }

  // Validate caller identity using user-scoped client.
  const userClient = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) {
    return jsonResponse(req, 401, { error: 'Invalid or expired session' });
  }
  const userId = userData.user.id;

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return jsonResponse(req, 400, { error: 'Invalid JSON request body' });
  }

  const body = (payload && typeof payload === 'object')
    ? (payload as Record<string, unknown>)
    : {};
  const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode.trim() : '';
  const rawName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
  const displayName = rawName.length > 0 ? rawName.slice(0, 80) : 'Collaborator';

  if (inviteCode.length < 8 || inviteCode.length > 200) {
    return jsonResponse(req, 400, { error: 'Invalid inviteCode format' });
  }

  const codeHash = await sha256Hex(inviteCode);

  const adminClient = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Optimistic CAS loop guarantees atomic single/bounded use enforcement without
  // exposing any SECURITY DEFINER RPC in the public schema.
  let redeemed: { id: string; room_id: string; room_code: string; role: string } | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: invite, error: lookupErr } = await adminClient
      .from('room_invites')
      .select('id, room_id, room_code, role, max_uses, use_count, expires_at, revoked')
      .eq('code_hash', codeHash)
      .maybeSingle();

    if (lookupErr) {
      return jsonResponse(req, 500, { error: 'Invite lookup failed' });
    }
    if (!invite) {
      return jsonResponse(req, 404, { error: 'Invite not found' });
    }
    if (invite.revoked) {
      return jsonResponse(req, 403, { error: 'Invite has been revoked' });
    }
    if (new Date(invite.expires_at).getTime() <= Date.now()) {
      return jsonResponse(req, 410, { error: 'Invite has expired' });
    }
    if (invite.use_count >= invite.max_uses) {
      return jsonResponse(req, 409, { error: 'Invite usage limit reached' });
    }

    const { data: updated, error: updateErr } = await adminClient
      .from('room_invites')
      .update({ use_count: invite.use_count + 1 })
      .eq('id', invite.id)
      .eq('revoked', false)
      .eq('use_count', invite.use_count)
      .gt('expires_at', new Date().toISOString())
      .select('id, room_id, room_code, role')
      .maybeSingle();

    if (updateErr) {
      return jsonResponse(req, 500, { error: 'Failed to consume invite' });
    }
    if (updated) {
      redeemed = updated;
      break;
    }
  }

  if (!redeemed) {
    return jsonResponse(req, 409, { error: 'Invite redemption conflicted; retry' });
  }

  // Never downgrade an existing `host` membership via an invite exchange.
  const { data: existingMember } = await adminClient
    .from('room_members')
    .select('id, role')
    .eq('room_id', redeemed.room_id)
    .eq('user_id', userId)
    .maybeSingle();

  let effectiveRole = redeemed.role;
  if (existingMember?.role === 'host') {
    effectiveRole = 'host';
  } else {
    const { error: memberErr } = await adminClient
      .from('room_members')
      .upsert(
        {
          room_id: redeemed.room_id,
          user_id: userId,
          role: redeemed.role,
          display_name: displayName,
          participant_kind: 'human',
          last_seen_at: new Date().toISOString(),
        },
        { onConflict: 'room_id,user_id' },
      );

    if (memberErr) {
      return jsonResponse(req, 500, { error: 'Failed to enroll room member' });
    }
  }

  return jsonResponse(req, 200, {
    roomId: redeemed.room_id,
    role: effectiveRole,
    roomCode: redeemed.room_code,
  });
});
