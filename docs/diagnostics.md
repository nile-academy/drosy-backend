# Optional Drosy diagnostics

Apply D1 migration `0003_aggregate_diagnostics.sql` after the preceding D1 migrations. Keep this distinct from the Supabase migration sequence. The scheduled handler deletes counters older than the last 90 UTC dates on each reconciliation run. Check the trigger and monitor scheduled failures in each environment before enabling collection.

`POST /v1/apps/drosy/diagnostics` is disabled until the Worker receives a [rate limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) named `DROSY_DIAGNOSTICS_LIMIT`. Use a unique namespace per app and environment. Start at 60 requests per 60 seconds per location for this endpoint. The key is shared across clients. This bounds local load and may drop optional observations. It does not enforce a global budget. Remove the binding to stop collection. Keep request and response body capture off in upstream logging and observability.

Send an uncompressed JSON body up to 8,192 bytes, with 1–32 samples. Omit cookies, authorization and query parameters. The client must obtain explicit consent before measuring and clear queued samples when consent ends.

```json
{"consent":true,"platform":"android","version":"1.0.0","samples":[{"operation":"ocr","outcome":"ok","elapsed":"1_to_10s"}]}
```

The [schema](../src/routes/diagnostics.ts) rejects additional fields. Only daily totals by platform, version, operation, outcome and duration bucket are stored. Success returns 204. Discard rejected batches. Back off on 429 and outages. Ingestion is anonymous, best effort and untrusted. Never use it for billing, access control or exact counts. Do not attach a user or device identifier to deduplicate observations.

Run `npm run typecheck` and `npm test -- --run` before enabling the binding. The local tests cover missing bindings, overload, consent, oversized requests, redaction, aggregation and scoped expiry. No hosted migration is performed by tests.
