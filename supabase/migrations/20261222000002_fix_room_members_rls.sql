-- =============================================================================
-- Fix 42P17 infinite recursion in `room_members_update_self` WITH CHECK policy
-- Moves the self-role lookup into an unexposed `private` SECURITY DEFINER helper.
-- =============================================================================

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
