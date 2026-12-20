-- Internal orchestration only. The caller verifies a fresh interactive
-- sign-in, confirms the exact removal scope and offers export first.
begin;
alter table nile_private.deletion_jobs
  add column phase text not null default 'sessions'
    check (phase in ('sessions','grants','app_data','identity','done')),
  add column claim_id uuid,
  add column claim_until timestamptz,
  add column attempts integer not null default 0 check (attempts >= 0);
update nile_private.deletion_jobs set phase='done' where status='complete';
-- Earlier jobs have no fencing token. Return unfinished claims to the queue.
update nile_private.deletion_jobs set status='retry', retry_at=now() where status='running';
alter table nile_private.deletion_jobs
  add constraint deletion_lease_state check (
    (status='running' and claim_id is not null and claim_until is not null) or
    (status<>'running' and claim_id is null and claim_until is null)
  ),
  add constraint deletion_terminal_state check ((phase='done') = (status='complete'));

create table nile_private.deletion_receipts (
  job_id uuid references nile_private.deletion_jobs(job_id) on delete cascade,
  phase text not null check (phase in ('sessions','grants','app_data','identity')),
  recorded_at timestamptz not null default now(),
  primary key (job_id, phase)
);
alter table nile_private.deletion_receipts enable row level security;
revoke all on nile_private.deletion_receipts from public, anon, authenticated;
grant select, insert on nile_private.deletion_receipts to service_role;
create index deletion_job_queue on nile_private.deletion_jobs(created_at)
  where status <> 'complete';

create function nile_private.start_deletion(p_user uuid, p_app text, p_key uuid)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare prior nile_private.deletion_jobs%rowtype;
begin
  if p_user is null or p_key is null or (p_app is not null and p_app <> 'drosy') then
    raise exception 'invalid removal target';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user::text, 0));
  select * into prior from nile_private.deletion_jobs
    where user_id=p_user and idempotency_key=p_key;
  if found then
    if prior.app_id is distinct from p_app then raise exception 'different removal target'; end if;
    return prior.job_id;
  end if;
  if exists (select 1 from nile_private.deletion_jobs where user_id=p_user
    and status <> 'complete' and (p_app is null or app_id is null or app_id=p_app)) then
    raise exception 'removal already active';
  end if;
  if not exists (select 1 from public.profiles where user_id=p_user) then
    raise exception 'missing account';
  end if;
  update public.app_memberships set status='deleting'
    where user_id=p_user and (p_app is null or app_id=p_app) and status='active';
  if not found and p_app is not null then raise exception 'inactive membership'; end if;
  insert into nile_private.deletion_jobs(user_id,app_id,idempotency_key)
    values (p_user,p_app,p_key) returning * into prior;
  return prior.job_id;
end;
$$;

-- Each claim addresses one phase. External work uses (job_id,phase) as its
-- idempotency key. Never store tokens, source names or provider responses here.
create function nile_private.claim_deletion()
returns setof nile_private.deletion_jobs language sql security invoker set search_path = '' as $$
  with due as (
    select job_id from nile_private.deletion_jobs
    where status='queued' or (status='retry' and retry_at <= now())
      or (status='running' and claim_until <= now())
    order by created_at, job_id for update skip locked limit 1
  )
  update nile_private.deletion_jobs j set status='running',
    claim_id=gen_random_uuid(), claim_until=now()+interval '5 minutes',
    attempts=attempts+1, retry_at=null
  from due where j.job_id=due.job_id returning j.*;
$$;

create function nile_private.finish_deletion_phase(p_job uuid, p_claim uuid, p_ok boolean)
returns text language plpgsql security invoker set search_path = '' as $$
declare j nile_private.deletion_jobs%rowtype; next_phase text;
begin
  select * into j from nile_private.deletion_jobs
    where job_id=p_job and claim_id=p_claim and status='running' for update;
  if not found or j.claim_until <= clock_timestamp() or p_ok is null then
    raise exception 'inactive removal claim';
  end if;
  if not p_ok then
    update nile_private.deletion_jobs set status='retry', claim_id=null, claim_until=null,
      retry_at=now() + interval '30 seconds' * (2 ^ least(j.attempts-1,7)) where job_id=p_job;
    return 'retry';
  end if;
  next_phase := case j.phase
    when 'sessions' then 'grants'
    when 'grants' then 'app_data'
    when 'app_data' then case when j.app_id is null then 'identity' else 'done' end
    when 'identity' then 'done' end;
  if j.phase='identity' and exists (select 1 from public.profiles where user_id=j.user_id) then
    raise exception 'identity removal not confirmed';
  end if;
  if j.phase='app_data' then
    update public.app_memberships set status='removed'
    where user_id=j.user_id and status='deleting' and (j.app_id is null or app_id=j.app_id);
  end if;
  insert into nile_private.deletion_receipts(job_id,phase) values(j.job_id,j.phase);
  update nile_private.deletion_jobs set
    status=case when next_phase='done' then 'complete' else 'queued' end,
    completed_at=case when next_phase='done' then now() end,
    claim_id=null, claim_until=null, attempts=0, phase=next_phase
    where job_id=p_job;
  return next_phase;
end;
$$;

revoke all on function nile_private.start_deletion(uuid,text,uuid),
  nile_private.claim_deletion(), nile_private.finish_deletion_phase(uuid,uuid,boolean)
  from public, anon, authenticated;
grant execute on function nile_private.start_deletion(uuid,text,uuid),
  nile_private.claim_deletion(), nile_private.finish_deletion_phase(uuid,uuid,boolean)
  to service_role;
commit;
