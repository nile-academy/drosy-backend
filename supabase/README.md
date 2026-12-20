# Academy identity schema

Use `npm ci` and `npm run test:identity` at the backend root. This suite runs the migration in isolated PostgreSQL via PGlite. It supplies fixture roles, two synthetic identities and a substitute for auth.uid(). It never contacts hosted Supabase. Run the Worker suite separately with `npm test -- --run`.

Apply the migration through the Supabase migration pipeline to the designated Nile Academy nonprod project first. Confirm [row policies](https://supabase.com/docs/guides/database/postgres/row-level-security) and [column grants](https://supabase.com/docs/guides/database/postgres/column-level-security) again with the nonprod API. Keep nile_private out of the exposed schemas. Service operations on private tables require a trusted backend database connection.

Only a verified backend enrollment can create a profile and active membership. Use the verified Supabase UUID. Check the exact app_id, user_id and active status for every app-scoped service operation. A person's own active membership list is account-wide. Removing access to Drosy leaves a second app's membership intact. A pending or removed membership confers no access. A final removal hides the account profile. Never re-enable a removed membership from a routine session refresh.

A null deletion job app_id denotes account erasure. Keep its idempotency key stable across retries, verify the target on replay and delete the job under the retention policy after processing. The table deliberately survives removal of auth.users. A separate worker must perform the deletion and retention tasks. This schema does not enable live authentication or change the deployed Worker.
