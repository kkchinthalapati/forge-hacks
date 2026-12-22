-- =============================================================================
-- FORGE Cloud Brain — SQL Security & RLS Verification Test Suite
-- =============================================================================
-- Run against a local Supabase Postgres 17 instance after applying migrations:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_security.sql
--
-- Wraps all assertions in a transaction that ROLLS BACK cleanly at the end so
-- zero fixture rows remain. Fails immediately with a descriptive exception on
-- any invariant violation.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. Catalog invariants (zero SECURITY DEFINER in public, RLS on all tables,
--    security_invoker on views, zero anon privileges, FK indexes present)
-- -----------------------------------------------------------------------------
do $$
declare
  v_bad text;
  v_count integer;
begin
  -- (a) Zero SECURITY DEFINER functions in `public`
  select string_agg(p.proname, ', ')
    into v_bad
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prosecdef = true;
  if v_bad is not null then
    raise exception 'SECURITY FAIL: SECURITY DEFINER functions found in public: %', v_bad;
  end if;

  -- (b) Every table in `public` has RLS enabled (`relrowsecurity = true`)
  select string_agg(c.relname, ', ')
    into v_bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind = 'r'
    and not c.relrowsecurity;
  if v_bad is not null then
    raise exception 'SECURITY FAIL: Tables in public without RLS: %', v_bad;
  end if;

  -- (c) Every view in `public` has `security_invoker=true`
  select string_agg(c.relname, ', ')
    into v_bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind = 'v'
    and not coalesce('security_invoker=true' = any(c.reloptions), false);
  if v_bad is not null then
    raise exception 'SECURITY FAIL: Views in public without security_invoker=true: %', v_bad;
  end if;

  -- (d) `anon` has ZERO table privileges in `public`
  select count(*)
    into v_count
  from information_schema.role_table_grants
  where grantee = 'anon'
    and table_schema = 'public';
  if v_count > 0 then
    raise exception 'SECURITY FAIL: anon role holds % grants on public tables', v_count;
  end if;

  -- (e) Every FK column in `public` is covered by an index
  select string_agg(c.conrelid::regclass::text || '.' || a.attname, ', ')
    into v_bad
  from pg_constraint c
  join pg_namespace n on n.oid = c.connamespace
  join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
  where n.nspname = 'public'
    and c.contype = 'f'
    and not exists (
      select 1
      from pg_index i
      where i.indrelid = c.conrelid
        and a.attnum = any(i.indkey)
    );
  if v_bad is not null then
    raise exception 'PERF FAIL: Unindexed FK columns in public: %', v_bad;
  end if;

  -- (f) `private.is_room_member` is NOT executable by `anon`
  if has_function_privilege('anon', 'private.is_room_member(uuid, text[])', 'EXECUTE') then
    raise exception 'SECURITY FAIL: anon can execute private.is_room_member';
  end if;

  raise notice 'PASS: Catalog security invariants verified.';
end
$$;

-- -----------------------------------------------------------------------------
-- 2. Seed synthetic users & two isolated rooms (superuser/postgres setup)
-- -----------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('11111111-1111-4111-8111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'host-a@forge.test', now(), now()),
  ('22222222-2222-4222-8222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'editor-a@forge.test', now(), now()),
  ('33333333-3333-4333-8333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'viewer-a@forge.test', now(), now()),
  ('44444444-4444-4444-8444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'host-b@forge.test', now(), now())
on conflict (id) do nothing;

insert into public.rooms (id, room_code, name, created_by)
values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'ROOMAA', 'Room A', '11111111-1111-4111-8111-111111111111'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'ROOMBB', 'Room B', '44444444-4444-4444-8444-444444444444');

-- Trigger auto-enrolls creators as `host`. Add editor & viewer to Room A.
insert into public.room_members (room_id, user_id, role, display_name, participant_kind)
values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '22222222-2222-4222-8222-222222222222', 'editor', 'Editor A', 'human'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '33333333-3333-4333-8333-333333333333', 'viewer', 'Viewer A', 'human');

insert into public.room_invites (room_id, room_code, code_hash, role, max_uses, expires_at, created_by)
values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'ROOMAA', repeat('a', 64), 'editor', 5, now() + interval '1 hour', '11111111-1111-4111-8111-111111111111'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'ROOMBB', repeat('b', 64), 'viewer', 1, now() + interval '1 hour', '44444444-4444-4444-8444-444444444444');

insert into public.host_devices (room_id, owner_user_id, device_name, device_key_hash)
values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'Host A Laptop', repeat('c', 64)),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '44444444-4444-4444-8444-444444444444', 'Host B Laptop', repeat('d', 64));

insert into public.tasks_sync (id, room_id, local_task_id, title, status, updated_by)
values
  ('10000000-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'task-a1', 'Room A Task', 'running', '11111111-1111-4111-8111-111111111111'),
  ('20000000-0000-4000-8000-000000000002', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'task-b1', 'Room B Secret Task', 'running', '44444444-4444-4444-8444-444444444444');

-- Insert initial chained hook event in each room
insert into public.hook_events (
  room_id, seq_num, prev_hash, entry_hash, event_type, summary, decision, event_created_at_ms, created_by
) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1, repeat('0', 64), repeat('1', 64), 'PreToolUse', 'Checked path scope', 'allow', 1766360000000, '11111111-1111-4111-8111-111111111111'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 1, repeat('0', 64), repeat('2', 64), 'PreToolUse', 'Room B private event', 'deny', 1766360000001, '44444444-4444-4444-8444-444444444444');

-- Insert pending approvals: one valid, one already expired
insert into public.approvals (
  id, room_id, local_approval_id, kind, title, status, requested_by, expires_at, created_at
) values
  ('30000000-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'appr-live', 'agent-action', 'Run npm install chalk', 'pending', 'claude', now() + interval '10 minutes', now()),
  ('30000000-0000-4000-8000-000000000002', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'appr-expired', 'agent-action', 'Expired command', 'pending', 'claude', now() - interval '1 minute', now() - interval '5 minutes');

insert into public.anchored_comments (
  id, room_id, target_type, target_id, author_id, author_name, author_role, body, is_e2ee
) values
  ('40000000-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'task', 'task-a1', '22222222-2222-4222-8222-222222222222', 'Editor A', 'editor', 'enc:v1:abc:def', true);

-- -----------------------------------------------------------------------------
-- 3. Chain integrity & immutability triggers (even outside RLS)
-- -----------------------------------------------------------------------------
do $$
declare
  v_failed boolean := false;
begin
  -- (a) UPDATE on hook_events MUST raise
  begin
    update public.hook_events
    set summary = 'tampered'
    where room_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' and seq_num = 1;
  exception when sqlstate 'P0001' then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'SECURITY FAIL: UPDATE on hook_events was allowed';
  end if;

  -- (b) DELETE on hook_events MUST raise
  v_failed := false;
  begin
    delete from public.hook_events
    where room_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' and seq_num = 1;
  exception when sqlstate 'P0001' then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'SECURITY FAIL: DELETE on hook_events was allowed';
  end if;

  -- (c) Non-monotonic seq_num MUST raise
  v_failed := false;
  begin
    insert into public.hook_events (
      room_id, seq_num, prev_hash, entry_hash, event_type, summary, decision, event_created_at_ms
    ) values (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 99, repeat('1', 64), repeat('9', 64), 'Stop', 'skip', 'allow', 1766360000010
    );
  exception when sqlstate 'P0001' then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'SECURITY FAIL: skipped seq_num in hook_events was allowed';
  end if;

  -- (d) Broken prev_hash MUST raise
  v_failed := false;
  begin
    insert into public.hook_events (
      room_id, seq_num, prev_hash, entry_hash, event_type, summary, decision, event_created_at_ms
    ) values (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 2, repeat('f', 64), repeat('9', 64), 'Stop', 'bad prev', 'allow', 1766360000010
    );
  exception when sqlstate 'P0001' then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'SECURITY FAIL: broken prev_hash in hook_events was allowed';
  end if;

  -- (e) E2EE prefix check on anchored_comments MUST reject plaintext when is_e2ee=true
  v_failed := false;
  begin
    insert into public.anchored_comments (
      room_id, target_type, target_id, author_name, author_role, body, is_e2ee
    ) values (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'task', 'task-a1', 'Host', 'host', 'plaintext leak', true
    );
  exception when check_violation then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'SECURITY FAIL: plaintext body allowed with is_e2ee=true';
  end if;

  -- (f) E2EE prefix check on handoffs MUST reject plaintext when is_e2ee=true
  v_failed := false;
  begin
    insert into public.handoffs (
      room_id, from_name, from_kind, to_name, to_kind, summary, is_e2ee
    ) values (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Builder', 'agent', 'Host', 'human', 'plaintext leak', true
    );
  exception when check_violation then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'SECURITY FAIL: plaintext handoff summary allowed with is_e2ee=true';
  end if;

  -- (g) host_devices MUST enforce 64-char lowercase SHA-256 hex digest on device_key_hash
  v_failed := false;
  begin
    insert into public.host_devices (
      room_id, owner_user_id, device_name, device_key_hash
    ) values (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'Bad Key Device', 'not-a-sha256-hash'
    );
  exception when check_violation then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'SECURITY FAIL: malformed device_key_hash accepted in host_devices';
  end if;

  -- (h) host_devices revocation & heartbeat columns used by `forge-sync` must exist and work
  update public.host_devices
  set last_heartbeat_at = now(), revoked_at = now()
  where room_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    and device_key_hash = repeat('d', 64);

  raise notice 'PASS: Append-only chain, E2EE envelope, and host_devices constraints verified.';
end
$$;

-- -----------------------------------------------------------------------------
-- 4. Viewer role tests (Room A viewer)
-- -----------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}', true);

do $$
declare
  v_count integer;
  v_blocked boolean;
begin
  -- Can read Room A, CANNOT see Room B
  select count(*) into v_count from public.rooms where id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  if v_count <> 1 then raise exception 'RLS FAIL: Viewer A cannot read Room A'; end if;

  select count(*) into v_count from public.rooms where id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  if v_count <> 0 then raise exception 'RLS FAIL: Viewer A can see Room B!'; end if;

  select count(*) into v_count from public.tasks_sync where room_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  if v_count <> 0 then raise exception 'RLS FAIL: Viewer A can see Room B tasks!'; end if;

  select count(*) into v_count from public.v_room_audit_summary where room_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  if v_count <> 0 then raise exception 'RLS FAIL: View leaked Room B audit summary to Viewer A!'; end if;

  -- Blocked from reading host-only tables
  select count(*) into v_count from public.room_invites;
  if v_count <> 0 then raise exception 'RLS FAIL: Viewer A can see room_invites!'; end if;

  select count(*) into v_count from public.host_devices;
  if v_count <> 0 then raise exception 'RLS FAIL: Viewer A can see host_devices!'; end if;

  -- Blocked from INSERT on tasks_sync
  v_blocked := false;
  begin
    insert into public.tasks_sync (room_id, local_task_id, title, status, updated_by)
    values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'viewer-hack', 'nope', 'draft', auth.uid());
  exception when insufficient_privilege then
    v_blocked := true;
  end;
  if not v_blocked then raise exception 'RLS FAIL: Viewer A inserted into tasks_sync!'; end if;

  -- Blocked from INSERT on hook_events
  v_blocked := false;
  begin
    insert into public.hook_events (room_id, seq_num, prev_hash, entry_hash, event_type, summary, decision, event_created_at_ms)
    values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 2, repeat('1', 64), repeat('3', 64), 'Stop', 'viewer spoof', 'allow', 1766360000099);
  exception when insufficient_privilege then
    v_blocked := true;
  end;
  if not v_blocked then raise exception 'RLS FAIL: Viewer A inserted into hook_events!'; end if;

  -- Blocked from INSERT on anchored_comments
  v_blocked := false;
  begin
    insert into public.anchored_comments (room_id, target_type, target_id, author_id, author_name, author_role, body)
    values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'task', 'task-a1', auth.uid(), 'Viewer A', 'viewer', 'nope');
  exception when insufficient_privilege then
    v_blocked := true;
  end;
  if not v_blocked then raise exception 'RLS FAIL: Viewer A inserted into anchored_comments!'; end if;

  -- Blocked from UPDATE on tasks_sync (0 rows affected)
  update public.tasks_sync set title = 'hacked' where id = '10000000-0000-4000-8000-000000000001';
  get diagnostics v_count = row_count;
  if v_count <> 0 then raise exception 'RLS FAIL: Viewer A updated tasks_sync!'; end if;

  -- Blocked from DELETE on tasks_sync (0 rows affected)
  delete from public.tasks_sync where id = '10000000-0000-4000-8000-000000000001';
  get diagnostics v_count = row_count;
  if v_count <> 0 then raise exception 'RLS FAIL: Viewer A deleted tasks_sync!'; end if;

  raise notice 'PASS: Viewer isolation & read-only enforcement verified.';
end
$$;

-- -----------------------------------------------------------------------------
-- 5. Editor role tests (Room A editor)
-- -----------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);

do $$
declare
  v_count integer;
  v_blocked boolean;
begin
  -- Blocked from reading/creating room_invites & host_devices
  select count(*) into v_count from public.room_invites;
  if v_count <> 0 then raise exception 'RLS FAIL: Editor A can see room_invites!'; end if;

  select count(*) into v_count from public.host_devices;
  if v_count <> 0 then raise exception 'RLS FAIL: Editor A can see host_devices!'; end if;

  v_blocked := false;
  begin
    insert into public.room_invites (room_id, room_code, code_hash, role, max_uses, expires_at, created_by)
    values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'ROOMAA', repeat('e', 64), 'editor', 1, now() + interval '1 hour', auth.uid());
  exception when insufficient_privilege then
    v_blocked := true;
  end;
  if not v_blocked then raise exception 'RLS FAIL: Editor A created a room_invite!'; end if;

  -- Blocked from updating rooms
  update public.rooms set name = 'Hijacked' where id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  get diagnostics v_count = row_count;
  if v_count <> 0 then raise exception 'RLS FAIL: Editor A updated rooms!'; end if;

  -- Blocked from escalating own role `editor -> host` via WITH CHECK
  v_blocked := false;
  begin
    update public.room_members
    set role = 'host'
    where room_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' and user_id = auth.uid();
  exception when insufficient_privilege then
    v_blocked := true;
  end;
  if not v_blocked then raise exception 'RLS FAIL: Editor A escalated own role to host!'; end if;

  -- Blocked from reassigning anchored_comment to Room B via WITH CHECK
  v_blocked := false;
  begin
    update public.anchored_comments
    set room_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    where id = '40000000-0000-4000-8000-000000000001';
  exception when insufficient_privilege then
    v_blocked := true;
  end;
  if not v_blocked then raise exception 'RLS FAIL: Editor A reassigned comment across rooms!'; end if;

  -- Fail-closed approval: CANNOT approve expired approval
  v_blocked := false;
  begin
    update public.approvals
    set status = 'approved', decided_by = auth.uid(), decided_at = now()
    where id = '30000000-0000-4000-8000-000000000002';
  exception when insufficient_privilege then
    v_blocked := true;
  end;
  if not v_blocked then raise exception 'RLS FAIL: Editor A approved an expired approval!'; end if;

  -- CAN approve live pending approval
  update public.approvals
  set status = 'approved', decided_by = auth.uid(), decided_at = now()
  where id = '30000000-0000-4000-8000-000000000001';
  get diagnostics v_count = row_count;
  if v_count <> 1 then raise exception 'RLS FAIL: Editor A could not approve live pending approval!'; end if;

  -- CAN mark expired approval as `expired`
  update public.approvals
  set status = 'expired', decided_by = auth.uid(), decided_at = now()
  where id = '30000000-0000-4000-8000-000000000002';
  get diagnostics v_count = row_count;
  if v_count <> 1 then raise exception 'RLS FAIL: Editor A could not expire past-due approval!'; end if;

  -- Blocked from cross-room view leakage
  select count(*) into v_count from public.v_room_audit_summary;
  if v_count <> 1 then raise exception 'RLS FAIL: Editor A saw % rooms in audit summary view (expected 1)', v_count; end if;

  raise notice 'PASS: Editor RBAC, WITH CHECK anti-escalation, and fail-closed approval verified.';
end
$$;

-- -----------------------------------------------------------------------------
-- 6. Host role isolation test (Host A cannot touch Room B)
-- -----------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);

do $$
declare
  v_count integer;
begin
  select count(*) into v_count from public.room_invites;
  if v_count <> 1 then raise exception 'RLS FAIL: Host A saw % invites (expected 1)', v_count; end if;

  select count(*) into v_count from public.host_devices;
  if v_count <> 1 then raise exception 'RLS FAIL: Host A saw % devices (expected 1)', v_count; end if;

  select count(*) into v_count from public.hook_events where room_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  if v_count <> 0 then raise exception 'RLS FAIL: Host A read Room B hook_events!'; end if;

  -- Host A can append a valid next chained hook_event in Room A
  insert into public.hook_events (
    room_id, seq_num, prev_hash, entry_hash, event_type, summary, decision, event_created_at_ms, created_by
  ) values (
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 2, repeat('1', 64), repeat('4', 64), 'PostToolUse', 'Clean edit', 'allow', 1766360000050, auth.uid()
  );

  -- Check updated audit summary view for Room A only
  select latest_seq_num into v_count from public.v_room_audit_summary where room_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  if v_count <> 2 then raise exception 'VIEW FAIL: Expected latest_seq_num=2, got %', v_count; end if;

  raise notice 'PASS: Host cross-room isolation & audit chain append verified.';
end
$$;

rollback;
