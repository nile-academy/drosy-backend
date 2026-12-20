# Academy identity schema

Use `npm ci` and `npm run test:identity` at the backend root. This suite runs the migration in isolated PostgreSQL via PGlite. It supplies fixture roles, two synthetic identities and a substitute for auth.uid(). It never contacts hosted Supabase. Run the Worker suite separately with `npm test -- --run`.

Apply the migration through the Supabase migration pipeline to the designated Nile Academy nonprod project first. Confirm [row policies](https://supabase.com/docs/guides/database/postgres/row-level-security) and [column grants](https://supabase.com/docs/guides/database/postgres/column-level-security) again with the nonprod API. Keep nile_private out of the exposed schemas. Service operations on private tables require a trusted backend database connection.

Only a verified backend enrollment can create a profile and active membership. Use the verified Supabase UUID. Check the exact app_id, user_id and active status for every app-scoped service operation. A person's own active membership list is account-wide. Removing access to Drosy leaves a second app's membership intact. A pending or removed membership confers no access. A final removal hides the account profile. Never re-enable a removed membership from a routine session refresh.

A null deletion job app_id denotes account erasure. Keep its idempotency key stable across retries, verify the target on replay and delete the job under the retention policy after processing. The table deliberately survives removal of auth.users. A separate worker must perform the deletion and retention tasks. This schema does not enable live authentication or change the deployed Worker.

## Native membership endpoint

Apply the three migrations in order. The local Worker targets the owner-provisioned hosted nonprod project. Give each environment a separate `NILE_SUPABASE_PROJECT_REF`, `NILE_SUPABASE_PUBLISHABLE_KEY` and Worker-only `NILE_SUPABASE_SECRET_KEY` from its own Bitwarden collection. These bindings are separate from the legacy admin configuration. Use the [current Supabase API key types](https://supabase.com/docs/guides/api/api-keys). Never compile the secret into Drosy or place it in Git.

The Android client obtains a Supabase user session with [PKCE](https://supabase.com/docs/guides/auth/sessions/pkce-flow). Send the access token as a bearer to `/v2/apps/drosy/membership`. Only an explicit new enrollment sends POST with `{"enroll":true}`. A restore, refresh or account check sends GET. The Worker resolves the subject via [the current Auth user](https://supabase.com/docs/reference/javascript/auth-getuser), checks for a Google or Azure identity and invokes the service-only database function. User input cannot select another app or subject. No provider token is returned.

An active response is `{"app_id":"drosy","user_id":"<verified UUID>","status":"active"}`. Missing or rejected login returns 401. Unsupported identity or inactive membership returns 403. A missing binding, redirect, network error or invalid upstream response returns 503. Preserve local work across an outage. The RPC does not reactivate deleted memberships or enroll while erasure is queued. Deletion transactions must acquire the same per-user advisory lock. Apply the same server-side membership decision inside each future protected operation. A prior HTTP response grants no independent authorization.

Run `npm run test:identity`, `npm run typecheck` and `npm test -- --run`. Fixtures use synthetic provider responses and an isolated PostgreSQL instance. Hosted login, project settings and real device callbacks still require nonprod verification.

## Private removal queue

The third migration installs the database part of account removal. Keep `nile_private` out of the API schemas. The trusted executor must verify recent interactive authentication and informed confirmation for the exact subject and scope before invoking `start_deletion`. Offer export first. Use `drosy` for the app scope and SQL NULL for whole-account removal. Use a stable UUID for a retried request. Enrollment and removal take the same per-user lock. New requests immediately hide the affected memberships. Replaying a request cannot expand its scope.

A worker calls `claim_deletion()` for one phase and receives a five-minute fenced claim. Use the job ID and phase as the downstream idempotency key. Revoke sessions, disconnect app-specific grants, remove the selected app records, then remove the shared Auth identity only on the whole-account path. A provider grant alone does not authorize deleting any file. Remote vault removal needs a separate explicit user choice. Never remove original sources.

Report a durable phase success using `finish_deletion_phase(job_id, claim_id, true)`. Failure schedules backoff. A missed acknowledgement may replay the same phase, so a downstream retry must verify or reuse the original effect. Claim expiry and an older worker's late acknowledgement cannot advance a newer claim. The app-specific path retains an inactive membership marker to prevent automatic re-enrollment. The whole-account path requires the profile cascade to have completed before its final receipt. Deleting an expired job also deletes its receipts.

These functions are tested through PGlite. There is no public removal endpoint or production executor yet. Live removal requires a recent-authentication gate, provider-specific revocation and cleanup executors, a verified export path, retention scheduling and confirmation UI.
