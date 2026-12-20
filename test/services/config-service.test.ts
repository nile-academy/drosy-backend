import type { ConfigPayloadV1, CreateConfigDraftInput } from '../../src/schemas/config';
import { findById } from '../../src/repositories/config-repository';
import { ConflictError, ValidationError } from '../../src/middleware/errors';
import { createDraft, publish, resolve, rollback } from '../../src/services/config-service';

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

describe('config-service', () => {
  beforeEach(async () => {
    await resetConfigState();
  });

  it('creates a draft for a valid payload', async () => {
    const document = await createDraft(getTestEnv(), buildConfigInput());

    expect(document.id).toMatch(/^cfg_/);
    expect(document.status).toBe('draft');
    expect(document.etag).toMatch(/^[0-9a-f]{64}$/);
    expect(document.payloadJson.configVersion).toBe('2026.04.17.1');
  });

  it('rejects a payload that violates the JSON schema', async () => {
    const invalid = buildConfigInput({
      payloadJson: {
        minimumSupported: {
          version: '1.4.0',
        },
        upgradePolicy: {
          mode: 'soft',
          targetVersion: '1.4.0',
        },
        features: {
          accounts: 'yes',
        },
      },
    });

    await expect(createDraft(getTestEnv(), invalid)).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects guest limits, disabled access and paid gates before publication', async () => {
    for (const override of [
      { maxLocalFolders: 1 }, { maxLocalFiles: 1 }, { enabled: false },
      { policy: 'restricted-production' }, { searchEnabled: false }, { transcriptionEnabled: false },
    ]) {
      const draft = buildConfigInput();
      const auth = draft.payloadJson.auth as { guestMode: Record<string, unknown> };
      Object.assign(auth.guestMode, override);
      await expect(createDraft(getTestEnv(), draft)).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it('publishes a draft and writes exact and current KV entries', async () => {
    const draft = await createDraft(getTestEnv(), buildConfigInput());
    const published = await publish(getTestEnv(), draft.id, 'admin_user');

    expect(published.status).toBe('active');

    const stored = await findById(getTestEnv().DB, draft.id);
    expect(stored?.status).toBe('active');

    const exact = await getTestEnv().CONFIG_KV.get(
      `config:${getTestEnv().ENVIRONMENT}:1:android:stable:2026.04.17.1`,
      'json',
    );
    const current = await getTestEnv().CONFIG_KV.get(
      `config:${getTestEnv().ENVIRONMENT}:1:android:stable:current`,
      'json',
    );

    expect(exact).toBeTruthy();
    expect(current).toBeTruthy();
  });

  it('preserves additive guest restriction fields through resolve', async () => {
    const draft = await createDraft(getTestEnv(), buildConfigInput());
    await publish(getTestEnv(), draft.id, 'admin_user');

    const resolved = await resolve(getTestEnv(), {
      schemaVersion: 1,
      platform: 'android',
      channel: 'stable',
    });
    const payload = resolved?.payload as ConfigPayloadV1 | undefined;

    expect(payload?.auth.guestMode.searchEnabled).toBe(true);
    expect(payload?.auth.guestMode.transcriptionEnabled).toBe(true);
    expect(payload?.auth.guestMode.maxLocalFolders).toBeUndefined();
    expect(payload?.auth.guestMode.maxLocalFiles).toBeUndefined();
  });

  it('fails when publishing a non-draft document on the same channel', async () => {
    const draft = await createDraft(getTestEnv(), buildConfigInput());
    await publish(getTestEnv(), draft.id, 'admin_user');

    await expect(publish(getTestEnv(), draft.id, 'admin_user')).rejects.toBeInstanceOf(ConflictError);
  });

  it('rolls back to a prior version', async () => {
    const first = await createDraft(getTestEnv(), buildConfigInput({ configVersion: '2026.04.17.1' }));
    await publish(getTestEnv(), first.id, 'admin_user');

    const second = await createDraft(getTestEnv(), buildConfigInput({ configVersion: '2026.04.17.2' }));
    await publish(getTestEnv(), second.id, 'admin_user');

    const rolledBack = await rollback(getTestEnv(), first.id, 'admin_user');
    const latest = await resolve(getTestEnv(), {
      schemaVersion: 1,
      platform: 'android',
      channel: 'stable',
    });

    expect(rolledBack.status).toBe('active');
    expect(latest?.payload.configVersion).toBe('2026.04.17.1');
  });

  it('resolves an exact config version when requested', async () => {
    const draft = await createDraft(getTestEnv(), buildConfigInput());
    await publish(getTestEnv(), draft.id, 'admin_user');

    const resolved = await resolve(getTestEnv(), {
      schemaVersion: 1,
      platform: 'android',
      channel: 'stable',
      configVersion: '2026.04.17.1',
    });

    expect(resolved?.payload.configVersion).toBe('2026.04.17.1');
    expect(resolved?.headers['Cache-Control']).toBe('public, max-age=31536000, immutable');
  });

  it('does not resolve an unpublished exact config version', async () => {
    await createDraft(getTestEnv(), buildConfigInput());

    const resolved = await resolve(getTestEnv(), {
      schemaVersion: 1,
      platform: 'android',
      channel: 'stable',
      configVersion: '2026.04.17.1',
    });

    expect(resolved).toBeNull();
  });

  it('does not let exact-version D1 fallback overwrite the current alias', async () => {
    const first = await createDraft(getTestEnv(), buildConfigInput({ configVersion: '2026.04.17.1' }));
    await publish(getTestEnv(), first.id, 'admin_user');

    const second = await createDraft(getTestEnv(), buildConfigInput({ configVersion: '2026.04.17.2' }));
    await publish(getTestEnv(), second.id, 'admin_user');

    await getTestEnv().CONFIG_KV.delete(`config:${getTestEnv().ENVIRONMENT}:1:android:stable:2026.04.17.1`);

    const exact = await resolve(getTestEnv(), {
      schemaVersion: 1,
      platform: 'android',
      channel: 'stable',
      configVersion: '2026.04.17.1',
    });
    const current = await getTestEnv().CONFIG_KV.get<{ configVersion: string }>(
      `config:${getTestEnv().ENVIRONMENT}:1:android:stable:current`,
      'json',
    );

    expect(exact?.payload.configVersion).toBe('2026.04.17.1');
    expect(current?.configVersion).toBe('2026.04.17.2');
  });

  it('resolves the latest active config when configVersion is omitted', async () => {
    const first = await createDraft(getTestEnv(), buildConfigInput({ configVersion: '2026.04.17.1' }));
    await publish(getTestEnv(), first.id, 'admin_user');

    const second = await createDraft(getTestEnv(), buildConfigInput({ configVersion: '2026.04.17.2' }));
    await publish(getTestEnv(), second.id, 'admin_user');

    const resolved = await resolve(getTestEnv(), {
      schemaVersion: 1,
      platform: 'android',
      channel: 'stable',
    });

    expect(resolved?.payload.configVersion).toBe('2026.04.17.2');
    expect(resolved?.headers['Cache-Control']).toBe('public, max-age=60, stale-while-revalidate=300');
  });

  it('returns null for a selector that does not exist', async () => {
    const resolved = await resolve(getTestEnv(), {
      schemaVersion: 1,
      platform: 'android',
      channel: 'stable',
    });

    expect(resolved).toBeNull();
  });
});