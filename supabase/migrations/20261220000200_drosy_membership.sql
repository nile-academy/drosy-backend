begin;

-- Supabase Data API entry point for a verified Worker. Subject comes from
-- Auth's current user response. Interactive enrollment is an explicit action.
create function public.drosy_membership(p_user_id uuid, p_enroll boolean)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if p_user_id is null or p_enroll is null then return false; end if;
  -- Take the same lock in deletion transitions before changing the profile.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text, 0));
  if exists (
    select 1 from nile_private.deletion_jobs
    where user_id = p_user_id and (app_id is null or app_id = 'drosy')
      and status <> 'complete'
  ) then return false; end if;

  if p_enroll then
    insert into public.profiles(user_id) values(p_user_id)
      on conflict (user_id) do nothing;
    insert into public.app_memberships(user_id, app_id) values(p_user_id, 'drosy')
      on conflict (app_id, user_id) do nothing;
  end if;
  return exists (
    select 1 from public.app_memberships
    where user_id = p_user_id and app_id = 'drosy' and status = 'active'
  );
end;
$$;
revoke all on function public.drosy_membership(uuid, boolean) from public, anon, authenticated;
grant execute on function public.drosy_membership(uuid, boolean) to service_role;
commit;
