import { Hono } from 'hono';

import type { AppBindings } from '../env';

import { findActiveForSelector } from '../repositories/config-repository';
import { configChannelSchema, configPayloadV1Schema, configPlatformSchema } from '../schemas/config';
import { resolve } from '../services/config-service';

const healthRoutes = new Hono<AppBindings>();

// Liveness deliberately avoids storage. A bad publication requires a
// configuration repair, not a restart of every healthy Worker.
healthRoutes.get('/livez', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ status: 'ok' });
});

healthRoutes.get('/v1/apps/drosy/readyz', async (c) => {
  c.header('Cache-Control', 'no-store');
  const platform = configPlatformSchema.safeParse(c.req.query('platform') ?? 'android');
  const channel = configChannelSchema.safeParse(c.req.query('channel') ?? 'stable');
  if (!platform.success || !channel.success) {
    return c.json({ status: 'invalid_selector' }, 400);
  }
  const query = { schemaVersion: 1, platform: platform.data, channel: channel.data };
  const environment = c.env.ENVIRONMENT;
  const degraded = () => c.json({ status: 'degraded' }, 503);
  try {
    const active = await findActiveForSelector(c.env.DB, { environment, ...query });
    if (!active) return degraded();
    const served = await resolve(c.env, query);
    if (!served || served.etag !== active.etag) return degraded();
    const result = configPayloadV1Schema.safeParse(served.payload);
    if (!result.success || result.data.environment !== environment ||
        result.data.platform !== query.platform || result.data.channel !== query.channel ||
        result.data.configVersion !== active.configVersion) {
      return degraded();
    }
    return c.json({ status: 'ok', environment, ...query, configVersion: active.configVersion });
  } catch {
    return degraded();
  }
});

healthRoutes.get('/healthz', async (c) => {
  const timestamp = new Date().toISOString();

  try {
    const result = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();

    if (result?.ok !== 1) {
      throw new Error('Unexpected D1 health check result.');
    }

    return c.json({
      status: 'ok',
      timestamp,
      environment: c.env.ENVIRONMENT,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        requestId: c.get('requestId') ?? 'unknown',
        message: 'D1 health check failed.',
        error: error instanceof Error ? error.message : 'Unknown error',
      }),
    );

    return c.json(
      {
        status: 'degraded',
        timestamp,
        environment: c.env.ENVIRONMENT,
      },
      503,
    );
  }
});

export default healthRoutes;