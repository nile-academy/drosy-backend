-- Applies once through Supabase migrations. The server creates profiles and
-- memberships after a verified social sign-in. Guests have no database row.
begin;
create schema if not exists nile_private;
revoke all on schema nile_private from public, anon, authenticated;
grant usage on schema nile_private to service_role;

create table public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text check (length(display_name) between 1 and 120),
  preferred_locale text check (preferred_locale ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'
    and length(preferred_locale) <= 35),
  updated_at timestamptz not null default now()
);

create function nile_private.touch_profile() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := pg_catalog.statement_timestamp();
  return new;
end;
$$;
revoke execute on function nile_private.touch_profile() from public, anon, authenticated;
create trigger touch_profile before update on public.profiles
  for each row execute function nile_private.touch_profile();

create table public.app_memberships (
  app_id text not null check (app_id ~ '^[a-z][a-z0-9-]{0,62}$'),
  user_id uuid not null references public.profiles(user_id) on delete cascade,
  created_at timestamptz not null default now(),
  status text not null default 'active' check (status in ('active','deleting','removed')),
  primary key (app_id, user_id)
);
create index app_memberships_by_user on public.app_memberships(user_id, status);

-- No foreign key to auth.users. Erasure retries must survive identity deletion.
create table nile_private.deletion_jobs (
  job_id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  app_id text check (app_id ~ '^[a-z][a-z0-9-]{0,62}$'),
  idempotency_key uuid not null,
  created_at timestamptz not null default now(),
  status text not null default 'queued' check (status in ('queued','running','retry','complete')),
  retry_at timestamptz,
  completed_at timestamptz,
  check ((status = 'complete') = (completed_at is not null)),
  unique (user_id, idempotency_key)
);

alter table public.profiles enable row level security;
alter table public.app_memberships enable row level security;
alter table nile_private.deletion_jobs enable row level security;
revoke all on public.profiles, public.app_memberships, nile_private.deletion_jobs
  from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.profiles, public.app_memberships,
  nile_private.deletion_jobs to service_role;
grant select on public.profiles, public.app_memberships to authenticated;
grant update(display_name, preferred_locale) on public.profiles to authenticated;

create policy own_active_memberships on public.app_memberships
  for select to authenticated
  using (user_id = (select auth.uid()) and status = 'active');

-- Membership SELECT policies restrict this existence check to active rows.
create policy own_profile on public.profiles for select to authenticated
  using (user_id = (select auth.uid()) and exists (
    select 1 from public.app_memberships m where m.user_id = profiles.user_id
  ));
create policy update_own_profile on public.profiles for update to authenticated
  using (user_id = (select auth.uid()) and exists (
    select 1 from public.app_memberships m where m.user_id = profiles.user_id
  ))
  with check (user_id = (select auth.uid()) and exists (
    select 1 from public.app_memberships m where m.user_id = profiles.user_id
  ));
commit;
