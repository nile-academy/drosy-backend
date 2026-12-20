import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const alice = '00000000-0000-4000-8000-000000000001';
const bob = '00000000-0000-4000-8000-000000000002';
const key = '00000000-0000-4000-8000-000000000003';

test('Academy profile, membership and deletion access', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const migration = await readFile(new URL(
    './migrations/20261220000100_academy_identity.sql', import.meta.url), 'utf8');
  // Emulate only Supabase's role and auth.uid contract in a disposable Postgres.
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('${alice}'), ('${bob}');
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    grant usage on schema auth to authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated;
  `);
  await db.exec(migration);
  await db.exec(await readFile(new URL(
    './migrations/20261220000200_drosy_membership.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL(
    './migrations/20261220000300_deletion_phases.sql', import.meta.url), 'utf8'));
  const query = async (sql) => (await db.query(sql)).rows;
  const denied = (sql) => assert.rejects(query(sql), { code: '42501' });
  await t.test('removal fences workers and tracks app and account phases separately', async () => {
    const target = '00000000-0000-4000-8000-000000000004';
    const second = '00000000-0000-4000-8000-000000000005';
    await db.exec(`reset role; insert into auth.users values ('${target}');
      set role service_role;
      insert into profiles(user_id) values ('${target}');
      insert into app_memberships(user_id,app_id) values
        ('${target}','drosy'),('${target}','academy-fixture');`);
    const start = (scope, id = key) => query(
      `select nile_private.start_deletion('${target}',${scope},'${id}') as id`);
    const claim = async () => (await query(
      'select * from nile_private.claim_deletion()'))[0];
    const finish = async (job, ok = true) => (await query(
      `select nile_private.finish_deletion_phase('${job.job_id}','${job.claim_id}',${ok}) as result`))[0].result;
    const original = await start("'drosy'");
    assert.deepEqual(await start("'drosy'"), original);
    await assert.rejects(start('null'), /different removal target/);
    await assert.rejects(start('null', second), /removal already active/);
    assert.deepEqual(await query(`select app_id from app_memberships
      where status='active' and user_id='${target}'`), [{ app_id: 'academy-fixture' }]);
    const first = await claim();
    assert.equal(first.phase, 'sessions');
    assert.equal(await claim(), undefined);
    await db.exec("update nile_private.deletion_jobs set claim_until=now()-interval '1 minute'");
    const replacement = await claim();
    assert.notEqual(replacement.claim_id, first.claim_id);
    await assert.rejects(finish(first), /inactive removal claim/);
    assert.equal(await finish(replacement, false), 'retry');
    assert.equal(await claim(), undefined);
    await db.exec("update nile_private.deletion_jobs set retry_at=now()-interval '1 minute'");
    for (const next of ['grants', 'app_data', 'done']) assert.equal(await finish(await claim()), next);
    assert.deepEqual(await start("'drosy'"), original);
    assert.equal(await claim(), undefined);
    assert.equal((await query('select * from nile_private.deletion_receipts')).length, 3);
    assert.deepEqual(await query(`select app_id from app_memberships
      where status='active' and user_id='${target}'`), [{ app_id: 'academy-fixture' }]);
    const account = await start('null', second);
    for (const next of ['grants', 'app_data', 'identity']) assert.equal(await finish(await claim()), next);
    const identity = await claim();
    await assert.rejects(finish(identity), /identity removal not confirmed/);
    await db.exec(`reset role; delete from auth.users where id='${target}'; set role service_role;`);
    assert.equal(await finish(identity), 'done');
    assert.deepEqual(await start('null', second), account);
    assert.equal((await query('select * from nile_private.deletion_receipts')).length, 7);
    await db.exec(`delete from nile_private.deletion_jobs where user_id='${target}'; reset role;`);
  });
  await t.test('enrollment is service-only, explicit and never resurrects a removal', async () => {
    const lookup = (create) => query(`select public.drosy_membership('${alice}', ${create}) as active`);
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      await denied(`select public.drosy_membership('${alice}', true)`);
      await denied('select * from nile_private.claim_deletion()');
    }
    await db.exec('set role service_role');
    assert.deepEqual(await lookup(false), [{ active: false }]);
    assert.deepEqual(await query('select * from profiles'), []);
    assert.deepEqual(await lookup(true), [{ active: true }]);
    assert.deepEqual(await lookup(true), [{ active: true }]);
    assert.deepEqual(await query('select app_id from app_memberships'), [{ app_id: 'drosy' }]);
    for (const state of ['deleting', 'removed']) {
      await db.exec(`update app_memberships set status='${state}'`);
      assert.deepEqual(await lookup(false), [{ active: false }]);
      assert.deepEqual(await lookup(true), [{ active: false }]);
    }
    await db.exec(`delete from profiles;
      insert into nile_private.deletion_jobs(user_id,idempotency_key) values ('${alice}','${key}')`);
    assert.deepEqual(await lookup(true), [{ active: false }]);
    assert.deepEqual(await query('select * from profiles'), []);
    await db.exec('delete from nile_private.deletion_jobs; reset role;');
  });
  await db.exec(`
    set role service_role;
    insert into profiles(user_id) values ('${alice}'), ('${bob}');
    insert into app_memberships(app_id, user_id) values
      ('drosy','${alice}'), ('drosy','${bob}'), ('academy-fixture','${bob}');
    set role anon;
  `);
  await t.test('guests have no access despite default grants', async () => {
    await denied('select * from profiles');
    await denied('select * from app_memberships');
    await denied('select * from nile_private.deletion_jobs');
  });
  await t.test('members edit only their own display columns', async () => {
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${alice}'`);
    assert.deepEqual(await query('select user_id from profiles'), [{ user_id: alice }]);
    assert.deepEqual(await query('select app_id from app_memberships'), [{ app_id: 'drosy' }]);
    assert.deepEqual(await query(`update profiles set preferred_locale='ar', display_name='A'
      returning user_id`), [{ user_id: alice }]);
    await denied('update profiles set updated_at = now()');
    await denied(`update profiles set user_id = '${bob}'`);
    await denied("update app_memberships set status='removed'");
    await denied(`insert into app_memberships(app_id,user_id) values ('academy-fixture','${alice}')`);
    await denied('select * from nile_private.deletion_jobs');
    await denied('delete from profiles');
    await db.exec(`set request.jwt.claim.sub = '${bob}'`);
    assert.deepEqual(await query('select display_name from profiles'), [{ display_name: null }]);
  });
  await t.test('removal is per app and a final removal hides the profile', async () => {
    await db.exec(`set role service_role;
      update app_memberships set status='removed' where app_id='drosy';
      set role authenticated;`);
    assert.deepEqual(await query('select app_id from app_memberships'), [{ app_id: 'academy-fixture' }]);
    await db.exec(`set request.jwt.claim.sub = '${alice}'`);
    assert.deepEqual(await query('select * from profiles'), []);
    assert.deepEqual(await query("update profiles set display_name='B' returning *"), []);
  });
  await t.test('idempotent deletion tracking survives identity removal', async () => {
    await db.exec('set role service_role');
    const insert = `insert into nile_private.deletion_jobs(user_id,idempotency_key)
      values ('${alice}', '${key}')`;
    await query(insert);
    await assert.rejects(query(insert), { code: '23505' });
    await db.exec(`reset role; delete from auth.users where id='${alice}'; set role service_role;`);
    assert.deepEqual(await query(`select * from app_memberships where user_id='${alice}'`), []);
    assert.deepEqual(await query('select status from nile_private.deletion_jobs'), [{ status: 'queued' }]);
  });
});
