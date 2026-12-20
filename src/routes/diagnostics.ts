import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { AppBindings, Env } from '../env';

// No passthrough, metadata, stack, raw duration, timestamps or client identifiers.
const sample = z.object({
  operation: z.enum(['import', 'search', 'ocr', 'transcribe', 'chat', 'sync', 'restore']),
  outcome: z.enum(['ok', 'cancelled', 'offline', 'timeout', 'unavailable', 'failed']),
  elapsed: z.enum(['under_1s', '1_to_10s', '10_to_60s', 'over_60s']),
}).strict();
const batch = z.object({
  consent: z.literal(true),
  version: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/),
  platform: z.enum(['android', 'windows', 'web', 'ios', 'macos', 'linux']),
  samples: z.array(sample).min(1).max(32),
}).strict();

export async function expireDiagnostics(env: Env) {
  await env.DB.prepare(
    "DELETE FROM diagnostic_counts WHERE app_id=? AND environment=? AND day <= date('now','-90 days')",
  ).bind('drosy', env.ENVIRONMENT).run();
}

const routes = new Hono<AppBindings>();
routes.post('/diagnostics', bodyLimit({ maxSize: 8192, onError: (c) => c.body(null, 413) }), async (c) => {
  const limiter = c.env.DROSY_DIAGNOSTICS_LIMIT;
  if (!limiter) return c.body(null, 404);
  const req = c.req;
  if (req.header('authorization') || req.header('cookie') ||
      new URL(req.url).search || req.header('content-encoding') ||
      req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return c.body(null, 400);
  }
  const { success } = await limiter.limit({ key: `drosy:${c.env.ENVIRONMENT}:diagnostics` });
  if (!success) return c.body(null, 429);
  // Keep stream failures visible to bodyLimit, including chunked uploads.
  const text = await req.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return c.body(null, 400);
  }
  const result = batch.safeParse(payload);
  if (!result.success) return c.body(null, 400);

  const { platform, version, samples } = result.data;
  const counts = new Map<string, { sample: z.infer<typeof sample>; count: number }>();
  for (const item of samples) {
    const key = [item.operation, item.outcome, item.elapsed].join('/');
    const existing = counts.get(key);
    if (existing) existing.count++;
    else counts.set(key, { sample: item, count: 1 });
  }
  const statement = c.env.DB.prepare(`
    INSERT INTO diagnostic_counts
      (app_id, environment, day, platform, version, operation, outcome, elapsed_bucket, observations)
    VALUES (?, ?, date('now'), ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET observations = observations + excluded.observations
  `);
  await c.env.DB.batch([...counts.values()].map(({ sample, count }) =>
    statement.bind('drosy', c.env.ENVIRONMENT, platform, version,
      sample.operation, sample.outcome, sample.elapsed, count)));
  return c.body(null, 204);
});

export default routes;
