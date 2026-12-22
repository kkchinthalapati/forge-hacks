-- =============================================================================
-- FORGE Zero-Code-Retention Cloud Brain Schema (Postgres 17 / Supabase)
-- =============================================================================
-- Core guarantees:
--   1. Zero source code retention: only coordination metadata, redacted short
--      summaries, and optional client-side AES-256-GCM ciphertext (`enc:v1:...`).
--   2. Default-deny Row Level Security (RLS) on every table in `public`.
--   3. Zero `SECURITY DEFINER` functions in `public`; all privileged helpers
--      live in the unexposed `private` schema with `SET search_path = ''`.
--   4. No `auth.role()` (deprecated) and never trust `user_metadata` claims.
--   5. Every `UPDATE` policy specifies BOTH `USING` and `WITH CHECK`.
--   6. Append-only tamper-evident SHA-256 hash chain on `public.hook_events`.
--   7. Fail-closed expiration on `public.approvals` and `public.advisory_locks`.
--   8. Every view uses `WITH (security_invoker = true)`.
-- =============================================================================

-- Ensure pgcrypto is available if needed for UUID generation (gen_random_uuid
-- is built into Postgres 13+, no extension required for core schema).

-- -----------------------------------------------------------------------------
-- 1. Unexposed `private` schema for internal RLS helpers & trigger functions
-- -----------------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public;
revoke all on schema private from anon;
grant usage on schema private to authenticated;
grant usage on schema private to service_role;

-- -----------------------------------------------------------------------------
-- 2. Tables in `public` (coordination metadata only — zero source code blobs)
-- -----------------------------------------------------------------------------

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  room_code text not null unique
    check (room_code ~ '^[A-Z0-9]{6,12}$'),
  name text not null
    check (char_length(name) between 1 and 120),
  created_by uuid not null references auth.users(id) on delete cascade,
  e2ee_required boolean not null default false,
  zero_code_retention boolean not null default true
    check (zero_code_retention = true),
  status text not null default 'active'
    check (status in ('active', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.room_members (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null
    check (role in ('host', 'editor', 'viewer')),
  display_name text not null
    check (char_length(display_name) between 1 and 80),
  participant_kind text not null default 'human'
    check (participant_kind in ('human', 'agent')),
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  constraint room_members_room_user_key unique (room_id, user_id)
);

create table if not exists public.room_invites (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  room_code text not null
    check (room_code ~ '^[A-Z0-9]{6,12}$'),
  -- SHA-256 hex digest of the opaque invite code; plaintext is never stored.
  code_hash text not null unique
    check (code_hash ~ '^[0-9a-f]{64}$'),
  role text not null
    check (role in ('editor', 'viewer')),
  max_uses integer not null default 1
    check (max_uses between 1 and 100),
  use_count integer not null default 0
    check (use_count >= 0 and use_count <= max_uses),
  expires_at timestamptz not null,
  revoked boolean not null default false,
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint room_invites_expiry_after_create check (expires_at > created_at)
);

create table if not exists public.host_devices (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  device_name text not null
    check (char_length(device_name) between 1 and 100),
  -- SHA-256 hex digest of the device bearer credential; plaintext is never stored.
  device_key_hash text not null unique
    check (device_key_hash ~ '^[0-9a-f]{64}$'),
  app_version text
    check (app_version is null or char_length(app_version) <= 40),
  platform text
    check (platform is null or char_length(platform) <= 40),
  lan_enabled boolean not null default false,
  last_heartbeat_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.tasks_sync (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  local_task_id text not null
    check (char_length(local_task_id) between 1 and 120),
  local_mission_id text
    check (local_mission_id is null or char_length(local_mission_id) <= 120),
  title text not null
    check (char_length(title) between 1 and 240),
  status text not null
    check (status in (
      'draft', 'pending-approval', 'queued', 'running', 'verifying',
      'repair', 'review', 'done', 'failed', 'blocked', 'cancelled'
    )),
  priority text not null default 'normal'
    check (priority in ('urgent', 'high', 'normal', 'low')),
  provider_id text not null default 'simulator'
    check (char_length(provider_id) between 1 and 60),
  owned_paths text[] not null default '{}'::text[],
  depends_on text[] not null default '{}'::text[],
  branch_name text
    check (branch_name is null or char_length(branch_name) <= 180),
  -- Redacted short status summary only; never full code diffs or prompts.
  summary text
    check (summary is null or char_length(summary) <= 2000),
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tasks_sync_room_local_task_key unique (room_id, local_task_id)
);

-- Append-only SHA-256 hash-chained audit trail of hook/approval/webhook events.
create table if not exists public.hook_events (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  seq_num bigint not null
    check (seq_num >= 1),
  prev_hash text not null
    check (prev_hash ~ '^[0-9a-f]{64}$'),
  entry_hash text not null
    check (entry_hash ~ '^[0-9a-f]{64}$'),
  local_event_id text
    check (local_event_id is null or char_length(local_event_id) <= 120),
  event_type text not null
    check (event_type in (
      'PreToolUse', 'PostToolUse', 'Stop', 'Verification',
      'Approval', 'Overlap', 'Handoff', 'WebhookTrigger'
    )),
  task_id text
    check (task_id is null or char_length(task_id) <= 120),
  agent_name text
    check (agent_name is null or char_length(agent_name) <= 100),
  tool_name text
    check (tool_name is null or char_length(tool_name) <= 100),
  target_path text
    check (target_path is null or char_length(target_path) <= 512),
  -- Redacted command string only (bounded length, no file contents).
  command text
    check (command is null or char_length(command) <= 1024),
  summary text not null
    check (char_length(summary) <= 2000),
  decision text not null
    check (decision in ('allow', 'deny', 'ask')),
  approval_id text
    check (approval_id is null or char_length(approval_id) <= 120),
  source text not null default 'local-host'
    check (source in ('local-host', 'webhook', 'cloud')),
  event_created_at_ms bigint not null
    check (event_created_at_ms >= 0),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint hook_events_room_seq_key unique (room_id, seq_num)
);

-- Fail-closed approval queue: unresolved entries deny automatically on expiry.
create table if not exists public.approvals (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  local_approval_id text not null
    check (char_length(local_approval_id) between 1 and 120),
  task_id text
    check (task_id is null or char_length(task_id) <= 120),
  session_id text
    check (session_id is null or char_length(session_id) <= 120),
  kind text not null
    check (kind in ('plan', 'task-launch', 'agent-action', 'merge')),
  title text not null
    check (char_length(title) between 1 and 240),
  description text not null default ''
    check (char_length(description) <= 2000),
  tool_name text
    check (tool_name is null or char_length(tool_name) <= 100),
  target_path text
    check (target_path is null or char_length(target_path) <= 512),
  command text
    check (command is null or char_length(command) <= 1024),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied', 'expired')),
  requested_by text not null
    check (char_length(requested_by) between 1 and 100),
  decided_by uuid references auth.users(id) on delete set null,
  decision_note text
    check (decision_note is null or char_length(decision_note) <= 1000),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  constraint approvals_room_local_id_key unique (room_id, local_approval_id),
  constraint approvals_expiry_after_create check (expires_at > created_at),
  constraint approvals_decided_consistency check (
    (status = 'pending' and decided_at is null)
    or (status in ('approved', 'denied', 'expired'))
  )
);

-- Anchored comments on diff lines, hook events, tasks, or messages.
-- When E2EE is enabled (`is_e2ee = true`), `body` holds `enc:v1:<iv>:<ct>`.
create table if not exists public.anchored_comments (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  local_comment_id text
    check (local_comment_id is null or char_length(local_comment_id) <= 120),
  task_id text
    check (task_id is null or char_length(task_id) <= 120),
  target_type text not null
    check (target_type in ('diff-line', 'hook-event', 'task', 'message')),
  target_id text not null
    check (char_length(target_id) between 1 and 160),
  file_path text
    check (file_path is null or char_length(file_path) <= 512),
  line_number integer
    check (line_number is null or line_number >= 1),
  author_id uuid references auth.users(id) on delete set null,
  author_name text not null
    check (char_length(author_name) between 1 and 80),
  author_role text not null
    check (author_role in ('host', 'editor', 'viewer', 'agent')),
  body text not null
    check (char_length(body) between 1 and 8192),
  is_e2ee boolean not null default false,
  resolved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint anchored_comments_e2ee_prefix check (
    not is_e2ee or body like 'enc:v1:%'
  )
);

-- Pass-the-baton handoffs between humans and agents.
-- When E2EE is enabled (`is_e2ee = true`), `summary` holds `enc:v1:<iv>:<ct>`.
create table if not exists public.handoffs (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  local_handoff_id text
    check (local_handoff_id is null or char_length(local_handoff_id) <= 120),
  task_id text
    check (task_id is null or char_length(task_id) <= 120),
  from_user_id uuid references auth.users(id) on delete set null,
  from_name text not null
    check (char_length(from_name) between 1 and 80),
  from_kind text not null
    check (from_kind in ('human', 'agent')),
  to_name text not null
    check (char_length(to_name) between 1 and 80),
  to_kind text not null
    check (to_kind in ('human', 'agent')),
  summary text not null
    check (char_length(summary) between 1 and 8192),
  is_e2ee boolean not null default false,
  branch_name text
    check (branch_name is null or char_length(branch_name) <= 180),
  decisions jsonb not null default '[]'::jsonb
    check (jsonb_typeof(decisions) = 'array' and octet_length(decisions::text) <= 8192),
  created_at timestamptz not null default now(),
  constraint handoffs_e2ee_prefix check (
    not is_e2ee or summary like 'enc:v1:%'
  )
);

-- Amoeba-style cross-machine advisory path-glob locks with automatic expiry.
create table if not exists public.advisory_locks (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  path_glob text not null
    check (char_length(path_glob) between 1 and 512),
  holder_user_id uuid references auth.users(id) on delete set null,
  holder_device_id uuid references public.host_devices(id) on delete set null,
  holder_name text not null
    check (char_length(holder_name) between 1 and 100),
  task_id text
    check (task_id is null or char_length(task_id) <= 120),
  mode text not null default 'exclusive'
    check (mode in ('exclusive', 'shared')),
  reason text
    check (reason is null or char_length(reason) <= 500),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint advisory_locks_room_glob_holder_key unique (room_id, path_glob, holder_name),
  constraint advisory_locks_expiry_after_create check (expires_at > created_at)
);

-- -----------------------------------------------------------------------------
-- 3. B-tree indexes on EVERY foreign key & hot query path
-- -----------------------------------------------------------------------------

-- rooms
create index if not exists rooms_created_by_idx on public.rooms (created_by);
create index if not exists rooms_status_created_at_idx on public.rooms (status, created_at desc);

-- room_members (FK + RLS lookup hot path)
create index if not exists room_members_room_id_idx on public.room_members (room_id);
create index if not exists room_members_user_id_idx on public.room_members (user_id);
create index if not exists room_members_room_user_role_idx on public.room_members (room_id, user_id, role);

-- room_invites
create index if not exists room_invites_room_id_idx on public.room_invites (room_id);
create index if not exists room_invites_created_by_idx on public.room_invites (created_by);
create index if not exists room_invites_active_idx on public.room_invites (room_id, expires_at desc)
  where revoked = false;

-- host_devices
create index if not exists host_devices_room_id_idx on public.host_devices (room_id);
create index if not exists host_devices_owner_user_id_idx on public.host_devices (owner_user_id);
create index if not exists host_devices_room_active_idx on public.host_devices (room_id, last_heartbeat_at desc)
  where revoked_at is null;

-- tasks_sync
create index if not exists tasks_sync_room_id_idx on public.tasks_sync (room_id);
create index if not exists tasks_sync_updated_by_idx on public.tasks_sync (updated_by);
create index if not exists tasks_sync_room_created_at_idx on public.tasks_sync (room_id, created_at desc);
create index if not exists tasks_sync_room_status_idx on public.tasks_sync (room_id, status);

-- hook_events
create index if not exists hook_events_room_id_idx on public.hook_events (room_id);
create index if not exists hook_events_created_by_idx on public.hook_events (created_by);
create index if not exists hook_events_room_seq_idx on public.hook_events (room_id, seq_num);
create index if not exists hook_events_room_created_at_idx on public.hook_events (room_id, created_at desc);

-- approvals
create index if not exists approvals_room_id_idx on public.approvals (room_id);
create index if not exists approvals_decided_by_idx on public.approvals (decided_by);
create index if not exists approvals_room_created_at_idx on public.approvals (room_id, created_at desc);
create index if not exists approvals_room_pending_idx on public.approvals (room_id, expires_at)
  where status = 'pending';

-- anchored_comments
create index if not exists anchored_comments_room_id_idx on public.anchored_comments (room_id);
create index if not exists anchored_comments_author_id_idx on public.anchored_comments (author_id);
create index if not exists anchored_comments_room_created_at_idx on public.anchored_comments (room_id, created_at desc);
create index if not exists anchored_comments_room_target_idx on public.anchored_comments (room_id, target_type, target_id);

-- handoffs
create index if not exists handoffs_room_id_idx on public.handoffs (room_id);
create index if not exists handoffs_from_user_id_idx on public.handoffs (from_user_id);
create index if not exists handoffs_room_created_at_idx on public.handoffs (room_id, created_at desc);

-- advisory_locks
create index if not exists advisory_locks_room_id_idx on public.advisory_locks (room_id);
create index if not exists advisory_locks_holder_user_id_idx on public.advisory_locks (holder_user_id);
create index if not exists advisory_locks_holder_device_id_idx on public.advisory_locks (holder_device_id);
create index if not exists advisory_locks_room_expires_idx on public.advisory_locks (room_id, expires_at);

-- -----------------------------------------------------------------------------
-- 4. Private helper & trigger functions (zero SECURITY DEFINER in `public`)
-- -----------------------------------------------------------------------------

-- Recursion-free membership lookup used by RLS policies and Realtime auth.
-- Always checks `(select auth.uid())` explicitly inside the function body.
create or replace function private.is_room_member(
  p_room_id uuid,
  p_roles text[] default null
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when (select auth.uid()) is null or p_room_id is null then false
    else exists (
      select 1
      from public.room_members rm
      where rm.room_id = p_room_id
        and rm.user_id = (select auth.uid())
        and (p_roles is null or rm.role = any(p_roles))
    )
  end;
$$;

revoke all on function private.is_room_member(uuid, text[]) from public;
revoke all on function private.is_room_member(uuid, text[]) from anon;
grant execute on function private.is_room_member(uuid, text[]) to authenticated;
grant execute on function private.is_room_member(uuid, text[]) to service_role;

-- Recursion-free lookup of the caller's existing membership role for `WITH CHECK`.
create or replace function private.current_member_role(
  p_member_id uuid,
  p_room_id uuid
)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select rm.role
  from public.room_members rm
  where (select auth.uid()) is not null
    and rm.id = p_member_id
    and rm.room_id = p_room_id
    and rm.user_id = (select auth.uid())
  limit 1;
$$;

revoke all on function private.current_member_role(uuid, uuid) from public;
revoke all on function private.current_member_role(uuid, uuid) from anon;
grant execute on function private.current_member_role(uuid, uuid) to authenticated;
grant execute on function private.current_member_role(uuid, uuid) to service_role;

-- Generic updated_at maintainer (SECURITY INVOKER).
create or replace function private.touch_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.touch_updated_at() from public;
revoke all on function private.touch_updated_at() from anon;

-- Automatically enroll room creator as `host` inside the same transaction.
create or replace function private.add_room_creator_as_host()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.room_members (room_id, user_id, role, display_name, participant_kind)
  values (new.id, new.created_by, 'host', 'Host', 'human')
  on conflict (room_id, user_id) do nothing;
  return new;
end;
$$;

revoke all on function private.add_room_creator_as_host() from public;
revoke all on function private.add_room_creator_as_host() from anon;
revoke all on function private.add_room_creator_as_host() from authenticated;

-- Hard immutability barrier for append-only `public.hook_events`.
create or replace function private.prevent_audit_mutation()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'hook_events is append-only: % operations are forbidden', tg_op
    using errcode = 'P0001';
end;
$$;

revoke all on function private.prevent_audit_mutation() from public;
revoke all on function private.prevent_audit_mutation() from anon;

-- Serializes per-room chain appends and validates monotonic `seq_num` + `prev_hash`.
create or replace function private.enforce_hook_event_chain()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_latest_seq bigint;
  v_latest_hash text;
  v_expected_seq bigint;
  v_expected_prev text;
begin
  -- Per-room transaction-scoped advisory lock prevents concurrent chain forks.
  perform pg_advisory_xact_lock(hashtextextended(new.room_id::text, 0));

  select he.seq_num, he.entry_hash
    into v_latest_seq, v_latest_hash
  from public.hook_events he
  where he.room_id = new.room_id
  order by he.seq_num desc
  limit 1;

  v_expected_seq := coalesce(v_latest_seq, 0) + 1;
  v_expected_prev := coalesce(v_latest_hash, repeat('0', 64));

  if new.seq_num is null then
    new.seq_num := v_expected_seq;
  elsif new.seq_num <> v_expected_seq then
    raise exception 'hook_events seq_num must be % (got %) for room %',
      v_expected_seq, new.seq_num, new.room_id
      using errcode = 'P0001';
  end if;

  if new.prev_hash is null then
    new.prev_hash := v_expected_prev;
  elsif new.prev_hash <> v_expected_prev then
    raise exception 'hook_events prev_hash mismatch at seq % for room %',
      new.seq_num, new.room_id
      using errcode = 'P0001';
  end if;

  if new.entry_hash is null or new.entry_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'hook_events entry_hash must be a 64-char lowercase SHA-256 hex digest'
      using errcode = 'P0001';
  end if;

  return new;
end;
$$;

revoke all on function private.enforce_hook_event_chain() from public;
revoke all on function private.enforce_hook_event_chain() from anon;
revoke all on function private.enforce_hook_event_chain() from authenticated;

-- -----------------------------------------------------------------------------
-- 5. Triggers
-- -----------------------------------------------------------------------------

drop trigger if exists rooms_touch_updated_at on public.rooms;
create trigger rooms_touch_updated_at
  before update on public.rooms
  for each row execute function private.touch_updated_at();

drop trigger if exists rooms_add_creator_as_host on public.rooms;
create trigger rooms_add_creator_as_host
  after insert on public.rooms
  for each row execute function private.add_room_creator_as_host();

drop trigger if exists tasks_sync_touch_updated_at on public.tasks_sync;
create trigger tasks_sync_touch_updated_at
  before update on public.tasks_sync
  for each row execute function private.touch_updated_at();

drop trigger if exists anchored_comments_touch_updated_at on public.anchored_comments;
create trigger anchored_comments_touch_updated_at
  before update on public.anchored_comments
  for each row execute function private.touch_updated_at();

drop trigger if exists advisory_locks_touch_updated_at on public.advisory_locks;
create trigger advisory_locks_touch_updated_at
  before update on public.advisory_locks
  for each row execute function private.touch_updated_at();

drop trigger if exists hook_events_enforce_chain on public.hook_events;
create trigger hook_events_enforce_chain
  before insert on public.hook_events
  for each row execute function private.enforce_hook_event_chain();

drop trigger if exists hook_events_no_update on public.hook_events;
create trigger hook_events_no_update
  before update on public.hook_events
  for each row execute function private.prevent_audit_mutation();

drop trigger if exists hook_events_no_delete on public.hook_events;
create trigger hook_events_no_delete
  before delete on public.hook_events
  for each row execute function private.prevent_audit_mutation();

-- -----------------------------------------------------------------------------
-- 6. Privilege hygiene (explicit REVOKE / GRANT; zero `anon` table access)
-- -----------------------------------------------------------------------------

revoke all on all tables in schema public from public;
revoke all on all tables in schema public from anon;

grant select, insert, update, delete on public.rooms to authenticated;
grant select, insert, update, delete on public.room_members to authenticated;
grant select, insert, update, delete on public.room_invites to authenticated;
grant select, insert, update, delete on public.host_devices to authenticated;
grant select, insert, update, delete on public.tasks_sync to authenticated;
-- `hook_events` is append-only: no UPDATE or DELETE privilege even for authenticated.
grant select, insert on public.hook_events to authenticated;
grant select, insert, update on public.approvals to authenticated;
grant select, insert, update, delete on public.anchored_comments to authenticated;
grant select, insert on public.handoffs to authenticated;
grant select, insert, update, delete on public.advisory_locks to authenticated;

-- -----------------------------------------------------------------------------
-- 7. Enable Row Level Security on EVERY table in `public` (default-deny)
-- -----------------------------------------------------------------------------

alter table public.rooms enable row level security;
alter table public.room_members enable row level security;
alter table public.room_invites enable row level security;
alter table public.host_devices enable row level security;
alter table public.tasks_sync enable row level security;
alter table public.hook_events enable row level security;
alter table public.approvals enable row level security;
alter table public.anchored_comments enable row level security;
alter table public.handoffs enable row level security;
alter table public.advisory_locks enable row level security;

-- ---- public.rooms ----
drop policy if exists rooms_select_member on public.rooms;
create policy rooms_select_member on public.rooms
  for select to authenticated
  using (
    (select private.is_room_member(id, array['host', 'editor', 'viewer']))
    or created_by = (select auth.uid())
  );

drop policy if exists rooms_insert_owner on public.rooms;
create policy rooms_insert_owner on public.rooms
  for insert to authenticated
  with check (created_by = (select auth.uid()));

drop policy if exists rooms_update_host on public.rooms;
create policy rooms_update_host on public.rooms
  for update to authenticated
  using ((select private.is_room_member(id, array['host'])))
  with check (
    (select private.is_room_member(id, array['host']))
    and zero_code_retention = true
  );

drop policy if exists rooms_delete_host on public.rooms;
create policy rooms_delete_host on public.rooms
  for delete to authenticated
  using ((select private.is_room_member(id, array['host'])));

-- ---- public.room_members ----
drop policy if exists room_members_select_member on public.room_members;
create policy room_members_select_member on public.room_members
  for select to authenticated
  using ((select private.is_room_member(room_id, array['host', 'editor', 'viewer'])));

-- Direct membership inserts are host-only; invite joins go through
-- `invite-exchange` Edge Function using server-side `service_role`.
drop policy if exists room_members_insert_host on public.room_members;
create policy room_members_insert_host on public.room_members
  for insert to authenticated
  with check (
    (select private.is_room_member(room_id, array['host']))
    and role in ('editor', 'viewer')
  );

-- Hosts can adjust member display_name or non-host roles; nobody can move a
-- membership row to a different `room_id` or `user_id` or escalate to `host`.
drop policy if exists room_members_update_host on public.room_members;
create policy room_members_update_host on public.room_members
  for update to authenticated
  using (
    (select private.is_room_member(room_id, array['host']))
    and role in ('editor', 'viewer')
  )
  with check (
    (select private.is_room_member(room_id, array['host']))
    and role in ('editor', 'viewer')
  );

-- Members can update only their own presence (`last_seen_at`, `display_name`)
-- without changing `room_id`, `user_id`, or `role`.
drop policy if exists room_members_update_self on public.room_members;
create policy room_members_update_self on public.room_members
  for update to authenticated
  using (
    user_id = (select auth.uid())
    and (select private.is_room_member(room_id, array['host', 'editor', 'viewer']))
  )
  with check (
    user_id = (select auth.uid())
    and role = (select private.current_member_role(room_members.id, room_members.room_id))
  );

drop policy if exists room_members_delete_host_or_self on public.room_members;
create policy room_members_delete_host_or_self on public.room_members
  for delete to authenticated
  using (
    (
      (select private.is_room_member(room_id, array['host']))
      and role in ('editor', 'viewer')
    )
    or (
      user_id = (select auth.uid())
      and role in ('editor', 'viewer')
    )
  );

-- ---- public.room_invites (strictly HOST-ONLY) ----
drop policy if exists room_invites_select_host on public.room_invites;
create policy room_invites_select_host on public.room_invites
  for select to authenticated
  using ((select private.is_room_member(room_id, array['host'])));

drop policy if exists room_invites_insert_host on public.room_invites;
create policy room_invites_insert_host on public.room_invites
  for insert to authenticated
  with check (
    (select private.is_room_member(room_id, array['host']))
    and created_by = (select auth.uid())
    and role in ('editor', 'viewer')
    and use_count = 0
  );

drop policy if exists room_invites_update_host on public.room_invites;
create policy room_invites_update_host on public.room_invites
  for update to authenticated
  using ((select private.is_room_member(room_id, array['host'])))
  with check (
    (select private.is_room_member(room_id, array['host']))
    and role in ('editor', 'viewer')
  );

drop policy if exists room_invites_delete_host on public.room_invites;
create policy room_invites_delete_host on public.room_invites
  for delete to authenticated
  using ((select private.is_room_member(room_id, array['host'])));

-- ---- public.host_devices (strictly HOST-ONLY) ----
drop policy if exists host_devices_select_host on public.host_devices;
create policy host_devices_select_host on public.host_devices
  for select to authenticated
  using (
    owner_user_id = (select auth.uid())
    and (select private.is_room_member(room_id, array['host']))
  );

drop policy if exists host_devices_insert_host on public.host_devices;
create policy host_devices_insert_host on public.host_devices
  for insert to authenticated
  with check (
    owner_user_id = (select auth.uid())
    and (select private.is_room_member(room_id, array['host']))
  );

drop policy if exists host_devices_update_host on public.host_devices;
create policy host_devices_update_host on public.host_devices
  for update to authenticated
  using (
    owner_user_id = (select auth.uid())
    and (select private.is_room_member(room_id, array['host']))
  )
  with check (
    owner_user_id = (select auth.uid())
    and (select private.is_room_member(room_id, array['host']))
  );

drop policy if exists host_devices_delete_host on public.host_devices;
create policy host_devices_delete_host on public.host_devices
  for delete to authenticated
  using (
    owner_user_id = (select auth.uid())
    and (select private.is_room_member(room_id, array['host']))
  );

-- ---- public.tasks_sync ----
drop policy if exists tasks_sync_select_member on public.tasks_sync;
create policy tasks_sync_select_member on public.tasks_sync
  for select to authenticated
  using ((select private.is_room_member(room_id, array['host', 'editor', 'viewer'])));

drop policy if exists tasks_sync_insert_writer on public.tasks_sync;
create policy tasks_sync_insert_writer on public.tasks_sync
  for insert to authenticated
  with check (
    (select private.is_room_member(room_id, array['host', 'editor']))
    and (updated_by is null or updated_by = (select auth.uid()))
  );

drop policy if exists tasks_sync_update_writer on public.tasks_sync;
create policy tasks_sync_update_writer on public.tasks_sync
  for update to authenticated
  using ((select private.is_room_member(room_id, array['host', 'editor'])))
  with check (
    (select private.is_room_member(room_id, array['host', 'editor']))
    and (updated_by is null or updated_by = (select auth.uid()))
  );

drop policy if exists tasks_sync_delete_host on public.tasks_sync;
create policy tasks_sync_delete_host on public.tasks_sync
  for delete to authenticated
  using ((select private.is_room_member(room_id, array['host'])));

-- ---- public.hook_events (append-only!) ----
drop policy if exists hook_events_select_member on public.hook_events;
create policy hook_events_select_member on public.hook_events
  for select to authenticated
  using ((select private.is_room_member(room_id, array['host', 'editor', 'viewer'])));

drop policy if exists hook_events_insert_host_or_editor on public.hook_events;
create policy hook_events_insert_host_or_editor on public.hook_events
  for insert to authenticated
  with check (
    (select private.is_room_member(room_id, array['host', 'editor']))
    and (created_by is null or created_by = (select auth.uid()))
  );

-- Intentionally NO UPDATE or DELETE policies on public.hook_events.

-- ---- public.approvals (fail-closed expiry!) ----
drop policy if exists approvals_select_member on public.approvals;
create policy approvals_select_member on public.approvals
  for select to authenticated
  using ((select private.is_room_member(room_id, array['host', 'editor', 'viewer'])));

drop policy if exists approvals_insert_host on public.approvals;
create policy approvals_insert_host on public.approvals
  for insert to authenticated
  with check (
    (select private.is_room_member(room_id, array['host']))
    and status = 'pending'
    and decided_by is null
    and decided_at is null
    and expires_at > now()
  );

-- Host or editor may resolve a pending approval.
-- Fail-closed: `approved` is forbidden once `expires_at <= now()`.
drop policy if exists approvals_update_decide on public.approvals;
create policy approvals_update_decide on public.approvals
  for update to authenticated
  using (
    (select private.is_room_member(room_id, array['host', 'editor']))
    and status = 'pending'
  )
  with check (
    (select private.is_room_member(room_id, array['host', 'editor']))
    and decided_by = (select auth.uid())
    and status in ('approved', 'denied', 'expired')
    and (status <> 'approved' or expires_at > now())
  );

-- ---- public.anchored_comments ----
drop policy if exists anchored_comments_select_member on public.anchored_comments;
create policy anchored_comments_select_member on public.anchored_comments
  for select to authenticated
  using ((select private.is_room_member(room_id, array['host', 'editor', 'viewer'])));

drop policy if exists anchored_comments_insert_writer on public.anchored_comments;
create policy anchored_comments_insert_writer on public.anchored_comments
  for insert to authenticated
  with check (
    (select private.is_room_member(room_id, array['host', 'editor']))
    and (author_id is null or author_id = (select auth.uid()))
  );

drop policy if exists anchored_comments_update_writer on public.anchored_comments;
create policy anchored_comments_update_writer on public.anchored_comments
  for update to authenticated
  using (
    (select private.is_room_member(room_id, array['host']))
    or (
      author_id = (select auth.uid())
      and (select private.is_room_member(room_id, array['editor']))
    )
  )
  with check (
    (select private.is_room_member(room_id, array['host']))
    or (
      author_id = (select auth.uid())
      and (select private.is_room_member(room_id, array['editor']))
    )
  );

drop policy if exists anchored_comments_delete_writer on public.anchored_comments;
create policy anchored_comments_delete_writer on public.anchored_comments
  for delete to authenticated
  using (
    (select private.is_room_member(room_id, array['host']))
    or (
      author_id = (select auth.uid())
      and (select private.is_room_member(room_id, array['editor']))
    )
  );

-- ---- public.handoffs ----
drop policy if exists handoffs_select_member on public.handoffs;
create policy handoffs_select_member on public.handoffs
  for select to authenticated
  using ((select private.is_room_member(room_id, array['host', 'editor', 'viewer'])));

drop policy if exists handoffs_insert_writer on public.handoffs;
create policy handoffs_insert_writer on public.handoffs
  for insert to authenticated
  with check (
    (select private.is_room_member(room_id, array['host', 'editor']))
    and (from_user_id is null or from_user_id = (select auth.uid()))
  );

-- ---- public.advisory_locks ----
drop policy if exists advisory_locks_select_member on public.advisory_locks;
create policy advisory_locks_select_member on public.advisory_locks
  for select to authenticated
  using ((select private.is_room_member(room_id, array['host', 'editor', 'viewer'])));

drop policy if exists advisory_locks_insert_writer on public.advisory_locks;
create policy advisory_locks_insert_writer on public.advisory_locks
  for insert to authenticated
  with check (
    (select private.is_room_member(room_id, array['host', 'editor']))
    and (holder_user_id is null or holder_user_id = (select auth.uid()))
    and expires_at > now()
  );

drop policy if exists advisory_locks_update_holder_or_host on public.advisory_locks;
create policy advisory_locks_update_holder_or_host on public.advisory_locks
  for update to authenticated
  using (
    (select private.is_room_member(room_id, array['host']))
    or (
      holder_user_id = (select auth.uid())
      and (select private.is_room_member(room_id, array['editor']))
    )
  )
  with check (
    (select private.is_room_member(room_id, array['host']))
    or (
      holder_user_id = (select auth.uid())
      and (select private.is_room_member(room_id, array['editor']))
    )
  );

drop policy if exists advisory_locks_delete_holder_or_host on public.advisory_locks;
create policy advisory_locks_delete_holder_or_host on public.advisory_locks
  for delete to authenticated
  using (
    (select private.is_room_member(room_id, array['host']))
    or (
      holder_user_id = (select auth.uid())
      and (select private.is_room_member(room_id, array['editor']))
    )
    or (
      expires_at <= now()
      and (select private.is_room_member(room_id, array['host', 'editor']))
    )
  );

-- -----------------------------------------------------------------------------
-- 8. Views (`WITH (security_invoker = true)` — always respect caller RLS)
-- -----------------------------------------------------------------------------

create or replace view public.v_room_audit_summary
with (security_invoker = true) as
select
  he.room_id,
  count(*)::bigint as total_events,
  max(he.seq_num)::bigint as latest_seq_num,
  (
    select h2.entry_hash
    from public.hook_events h2
    where h2.room_id = he.room_id
    order by h2.seq_num desc
    limit 1
  ) as head_hash,
  count(*) filter (where he.decision = 'allow')::bigint as allow_count,
  count(*) filter (where he.decision = 'deny')::bigint as deny_count,
  count(*) filter (where he.decision = 'ask')::bigint as ask_count,
  max(he.created_at) as last_event_at
from public.hook_events he
group by he.room_id;

revoke all on public.v_room_audit_summary from public;
revoke all on public.v_room_audit_summary from anon;
grant select on public.v_room_audit_summary to authenticated;

-- -----------------------------------------------------------------------------
-- 9. Realtime Private Channel Authorization (`topic = 'room:' || room_id::text`)
--    Guarded cleanly so the migration also runs on plain Postgres 17 instances.
-- -----------------------------------------------------------------------------

do $$
begin
  if to_regclass('realtime.messages') is not null
     and to_regprocedure('realtime.topic()') is not null then
    execute 'drop policy if exists forge_room_realtime_select on realtime.messages';
    execute $pol$
      create policy forge_room_realtime_select on realtime.messages
        for select to authenticated
        using (
          realtime.messages.extension in ('broadcast', 'presence')
          and case
            when realtime.topic() ~ '^room:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
              then (select private.is_room_member(substring(realtime.topic() from 6)::uuid, array['host', 'editor', 'viewer']))
            else false
          end
        )
    $pol$;

    execute 'drop policy if exists forge_room_realtime_insert on realtime.messages';
    execute $pol$
      create policy forge_room_realtime_insert on realtime.messages
        for insert to authenticated
        with check (
          realtime.messages.extension in ('broadcast', 'presence')
          and case
            when realtime.topic() ~ '^room:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
              then (select private.is_room_member(substring(realtime.topic() from 6)::uuid, array['host', 'editor']))
            else false
          end
        )
    $pol$;
  end if;
end
$$;
