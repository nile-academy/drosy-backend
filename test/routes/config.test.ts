import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';

import type { Env, SupabaseAdminClaims } from '../../src/env';
import { createApp } from '../../src/index';
import type { CreateConfigDraftInput } from '../../src/schemas/config';

import { getTestEnv, resetConfigState } from '../helpers/test-env';

function buildConfigInput(overrides: Partial<CreateConfigDraftInput> = {}): CreateConfigDraftInput {
  const configVersion = overrides.configVersion ?? '2026.04.17.1';
  const environment = overrides.environment ?? getTestEnv().ENVIRONMENT;
  const platform = overrides.platform ?? 'android';
  const channel = overrides.channel ?? 'stable';
  const schemaVersion = overrides.schemaVersion ?? 1;

  return {
    environment,
    schemaVersion,
    platform,
    channel,
    configVersion,
    payloadJson: {
      schemaVersion,
      configVersion,
      environment,
      platform,
      channel,
      minimumSupported: {
        version: '1.4.0',
      },
      upgradePolicy: {
        mode: 'soft',
        targetVersion: '1.4.0',
      },
      features: {
        accounts: true,
        subscriptions: true,
        cloudGoogle: true,
        cloudMicrosoft: true,
        cloudDropbox: true,
        remoteAnnouncements: false,
      },
      auth: {
        providers: ['google', 'microsoft', 'apple'],
        guestMode: {
          enabled: true,
          policy: 'unrestricted-development',
          plannedRestriction: true,
          searchEnabled: true,
          transcriptionEnabled: true,
        },
      },
      plans: [
        {
          code: 'free',
          displayName: 'Free',
          limits: {
            cloudAccounts: 0,
            maxDevices: 1,
          },
        },
      ],
      urls: {
        support: 'https://drosy.app/support',
        privacy: 'https://drosy.app/privacy',
        terms: 'https://drosy.app/terms',
      },
      maintenance: {
        enabled: false,
        message: null,
        allowedVersions: [],
      },
      ...overrides.payloadJson,
    },
  };
}

function createAdminApp(
  verifyToken: (token: string, env: Env) => Promise<SupabaseAdminClaims> = async () => ({
    sub: 'admin_user',
    app_metadata: { roles: ['admin'] },
  }),
) {
  return createApp({ verifyAdminToken: verifyToken });
}

async function call(
  app: ReturnType<typeof createApp>,
  url: string,
  init?: RequestInit,
) {
  const ctx = createExecutionContext();
  const response = await app.fetch(new Request(url, init), getTestEnv(), ctx);

  await waitOnExecutionContext(ctx);
  return response;
}

describe('config routes', () => {
  beforeEach(async () => {
    await resetConfigState();
  });

  it('distinguishes Worker liveness from a missing or invalid release selector', async () => {
    const app = createAdminApp();
    const url = 'https://example.com/v1/apps/drosy/readyz';
    expect((await call(app, 'https://example.com/livez')).status).toBe(200);
    expect((await call(app, 'https://example.com/healthz')).status).toBe(200);
    expect((await call(app, url)).status).toBe(503);
    expect((await call(app, url + '?channel=invalid')).status).toBe(400);
    expect((await call(app, 'https://example.com/v1/apps/other/readyz')).status).toBe(404);
  });

  it('returns the latest published config for valid selectors', async () => {
    const adminApp = createAdminApp();
    const createResponse = await call(adminApp, 'https://example.com/v1/admin/config', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildConfigInput()),
    });
    const createBody = (await createResponse.json()) as { document: { id: string } };

    await call(adminApp, `https://example.com/v1/admin/config/${createBody.document.id}/publish`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });

    const readiness = await call(adminApp, 'https://example.com/v1/apps/drosy/readyz');
    expect(readiness.status).toBe(200);
    expect(readiness.headers.get('Cache-Control')).toBe('no-store');
    expect(await readiness.json()).toMatchObject({ status: 'ok', platform: 'android' });
    const windows = await call(adminApp, 'https://example.com/v1/apps/drosy/readyz?platform=windows');
    expect(windows.status).toBe(503);

    const response = await call(adminApp, 'https://example.com/v1/config?schemaVersion=1&platform=android&channel=stable');
    const scoped = await call(adminApp, 'https://example.com/v1/apps/drosy/config?schemaVersion=1&platform=android&channel=stable');
    expect(scoped.status).toBe(200);
    expect(scoped.headers.get('ETag')).toBe(response.headers.get('ETag'));
    for (const platform of ['linux', 'web']) {
      const missing = await call(adminApp, `https://example.com/v1/apps/drosy/config?schemaVersion=1&platform=${platform}&channel=stable`);
      expect(missing.status).toBe(404);
    }
    const body = (await response.json()) as {
      configVersion: string;
      auth: {
        guestMode: {
          maxLocalFolders?: number;
          maxLocalFiles?: number;
          transcriptionEnabled?: boolean;
        };
      };
    };

    expect(response.status).toBe(200);
    expect(body.configVersion).toBe('2026.04.17.1');
    expect(body.auth.guestMode.maxLocalFolders).toBeUndefined();
    expect(body.auth.guestMode.maxLocalFiles).toBeUndefined();
    expect(body.auth.guestMode.transcriptionEnabled).toBe(true);
  });

  it('returns 304 when If-None-Match matches the current config ETag', async () => {
    const adminApp = createAdminApp();
    const createResponse = await call(adminApp, 'https://example.com/v1/admin/config', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildConfigInput()),
    });
    const createBody = (await createResponse.json()) as { document: { id: string } };

    await call(adminApp, `https://example.com/v1/admin/config/${createBody.document.id}/publish`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });

    const first = await call(adminApp, 'https://example.com/v1/config?schemaVersion=1&platform=android&channel=stable');
    const etag = first.headers.get('ETag');

    const second = await call(adminApp, 'https://example.com/v1/config?schemaVersion=1&platform=android&channel=stable', {
      headers: {
        'If-None-Match': etag ?? '',
      },
    });

    expect(second.status).toBe(304);
  });

  it('returns an exact immutable artifact when configVersion is requested', async () => {
    const adminApp = createAdminApp();
    const createResponse = await call(adminApp, 'https://example.com/v1/admin/config', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildConfigInput()),
    });
    const createBody = (await createResponse.json()) as { document: { id: string } };

    await call(adminApp, `https://example.com/v1/admin/config/${createBody.document.id}/publish`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });

    const response = await call(
      adminApp,
      'https://example.com/v1/config?schemaVersion=1&platform=android&channel=stable&configVersion=2026.04.17.1',
    );
    const body = (await response.json()) as { configVersion: string };

    expect(response.status).toBe(200);
    expect(body.configVersion).toBe('2026.04.17.1');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it('does not expose draft configs through exact-version lookup', async () => {
    const adminApp = createAdminApp();

    await call(adminApp, 'https://example.com/v1/admin/config', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildConfigInput()),
    });

    const response = await call(
      adminApp,
      'https://example.com/v1/config?schemaVersion=1&platform=android&channel=stable&configVersion=2026.04.17.1',
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(404);
    expect(body.error).toBe('not_found');
  });

  it('returns 404 when no config exists for the selector', async () => {
    const app = createAdminApp();
    const response = await call(app, 'https://example.com/v1/config?schemaVersion=1&platform=android&channel=stable');
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(404);
    expect(body.error).toBe('not_found');
  });

  it('returns 400 when required selectors are missing', async () => {
    const app = createAdminApp();
    const response = await call(app, 'https://example.com/v1/config?schemaVersion=1&platform=android');
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe('validation_error');
  });

  it('rejects invalid config payloads on admin draft creation', async () => {
    const adminApp = createAdminApp();
    const invalid = buildConfigInput({
      payloadJson: {
        features: {
          accounts: 'yes',
        },
      },
    });

    const response = await call(adminApp, 'https://example.com/v1/admin/config', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(invalid),
    });
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe('validation_error');
  });

  it('supports the admin create, publish, and rollback lifecycle', async () => {
    const adminApp = createAdminApp();

    const createFirst = await call(adminApp, 'https://example.com/v1/admin/config', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildConfigInput({ configVersion: '2026.04.17.1' })),
    });
    const firstBody = (await createFirst.json()) as { document: { id: string } };

    await call(adminApp, `https://example.com/v1/admin/config/${firstBody.document.id}/publish`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });

    const createSecond = await call(adminApp, 'https://example.com/v1/admin/config', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildConfigInput({ configVersion: '2026.04.17.2' })),
    });
    const secondBody = (await createSecond.json()) as { document: { id: string } };

    await call(adminApp, `https://example.com/v1/admin/config/${secondBody.document.id}/publish`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });

    const latestBeforeRollback = await call(
      adminApp,
      'https://example.com/v1/config?schemaVersion=1&platform=android&channel=stable',
    );
    const beforeBody = (await latestBeforeRollback.json()) as { configVersion: string };

    await call(adminApp, `https://example.com/v1/admin/config/${firstBody.document.id}/rollback`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
      },
    });

    const latestAfterRollback = await call(
      adminApp,
      'https://example.com/v1/config?schemaVersion=1&platform=android&channel=stable',
    );
    const afterBody = (await latestAfterRollback.json()) as { configVersion: string };

    expect(beforeBody.configVersion).toBe('2026.04.17.2');
    expect(afterBody.configVersion).toBe('2026.04.17.1');
  });

  it('rejects admin config routes without admin auth', async () => {
    const app = createApp();
    const response = await call(app, 'https://example.com/v1/admin/config/history?environment=test&schemaVersion=1&platform=android&channel=stable');
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(401);
    expect(body.error).toBe('unauthorized');
  });
});