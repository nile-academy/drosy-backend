import * as identities from '../../src/repositories/identity-repository';
import * as authService from '../../src/services/auth-service';
import type { OAuthProvider } from '../../src/services/providers/types';

import { buildDeviceMeta, ensureSigningKey } from '../helpers/auth-fixtures';
import { getTestEnv, resetPhase2State } from '../helpers/test-env';

function createStubProvider(overrides: Partial<OAuthProvider> = {}): OAuthProvider {
  return {
    name: 'google',
    identityScopes: ['openid', 'email', 'profile'],
    cloudAccessScopes: ['drive.readonly'],
    buildAuthorizeUrl(_env, input) {
      const url = new URL('https://provider.example/authorize');
      url.searchParams.set('state', input.state);
      url.searchParams.set('redirect_uri', input.redirectUri);
      url.searchParams.set('purpose', input.purpose);
      return url.toString();
    },
    async exchangeCode() {
      return {
        accessToken: 'provider-access-token',
        refreshToken: 'provider-refresh-token',
        idToken: null,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        scopes: ['openid', 'email', 'profile'],
      };
    },
    async fetchProfile() {
      return {
        subject: 'google-subject-1',
        email: 'oauth@example.com',
        displayName: 'OAuth User',
        avatarUrl: 'https://example.com/avatar.png',
      };
    },
    ...overrides,
  };
}

describe('auth-service', () => {
  beforeEach(async () => {
    await resetPhase2State();
    await ensureSigningKey();
  });

  it('generates an authorize URL and stores short-lived state', async () => {
    const authorizeUrl = await authService.generateAuthorizeUrl(
      getTestEnv(),
      {
        provider: 'google',
        callbackBaseUrl: 'https://example.com',
      },
      { google: createStubProvider() },
    );
    const state = new URL(authorizeUrl).searchParams.get('state');
    const stored = state
      ? await getTestEnv().CONFIG_KV.get(`${authService.authKvPrefixes.oauthState}${state}`, 'json')
      : null;

    expect(state).toBeTruthy();
    expect(stored).toMatchObject({
      provider: 'google',
      flow: 'signin',
      purpose: 'signin',
    });
  });

  it('keeps login and explicit file grants independent', async () => {
    const env = getTestEnv();
    const input = { provider: 'google' as const, callbackBaseUrl: 'https://example.com' };
    const authorize = async (userId?: string, provider = createStubProvider()) => {
      const providers = { google: provider };
      const url = await authService.generateAuthorizeUrl(env, {
        ...input,
        ...(userId ? { flow: 'link' as const, purpose: 'cloud_access' as const, userId } : {}),
      }, providers);
      return authService.validateCallback(env, {
        ...input, code: 'callback-code', state: new URL(url).searchParams.get('state')!,
      }, providers);
    };
    const lookup = () => identities.findByProviderSubject(env.DB, 'google', 'google-subject-1');
    await expect(authService.generateAuthorizeUrl(env, { ...input, purpose: 'cloud_access' }))
      .rejects.toThrow('separate linked storage account');
    const { userId } = await authorize();
    expect(await lookup()).toMatchObject({ accessTokenEncrypted: null, refreshTokenEncrypted: null });
    await expect(authorize(userId, createStubProvider({
      async fetchProfile() {
        return { subject: 'different', email: 'oauth@example.com', displayName: null, avatarUrl: null };
      },
    }))).rejects.toThrow('already linked');
    await authorize(userId);
    const grant = await lookup();
    expect(grant?.accessTokenEncrypted).toBeTruthy();
    await authorize();
    expect((await lookup())?.accessTokenEncrypted).toBe(grant?.accessTokenEncrypted);
  });

  it('rejects missing or reused callback state', async () => {
    const provider = createStubProvider();
    const authorizeUrl = await authService.generateAuthorizeUrl(
      getTestEnv(),
      {
        provider: 'google',
        callbackBaseUrl: 'https://example.com',
      },
      { google: provider },
    );
    const state = new URL(authorizeUrl).searchParams.get('state');

    await authService.validateCallback(
      getTestEnv(),
      {
        provider: 'google',
        code: 'provider-code',
        state: state!,
        callbackBaseUrl: 'https://example.com',
      },
      { google: provider },
    );

    await expect(
      authService.validateCallback(
        getTestEnv(),
        {
          provider: 'google',
          code: 'provider-code',
          state: state!,
          callbackBaseUrl: 'https://example.com',
        },
        { google: provider },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'invalid_oauth_state' });
  });

  it('rejects expired callback state', async () => {
    const state = 'expired-state';

    await getTestEnv().CONFIG_KV.put(
      `${authService.authKvPrefixes.oauthState}${state}`,
      JSON.stringify({
        provider: 'google',
        flow: 'signin',
        purpose: 'signin',
        userId: null,
        createdAt: '2026-04-17T00:00:00.000Z',
        expiresAt: '2026-04-17T00:00:00.000Z',
      }),
      { expirationTtl: 600 },
    );

    await expect(
      authService.validateCallback(
        getTestEnv(),
        {
          provider: 'google',
          code: 'provider-code',
          state,
          callbackBaseUrl: 'https://example.com',
        },
        { google: createStubProvider() },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'invalid_oauth_state' });
  });

  it('creates a user and one-time exchange code from a valid callback', async () => {
    const provider = createStubProvider();
    const authorizeUrl = await authService.generateAuthorizeUrl(
      getTestEnv(),
      {
        provider: 'google',
        callbackBaseUrl: 'https://example.com',
      },
      { google: provider },
    );
    const state = new URL(authorizeUrl).searchParams.get('state');
    const result = await authService.validateCallback(
      getTestEnv(),
      {
        provider: 'google',
        code: 'provider-code',
        state: state!,
        callbackBaseUrl: 'https://example.com',
      },
      { google: provider },
    );
    const storedExchange = result.exchangeCode
      ? await getTestEnv().CONFIG_KV.get(`${authService.authKvPrefixes.exchangeCode}${result.exchangeCode}`, 'json')
      : null;

    expect(result.exchangeCode).toBeTruthy();
    expect(result.redirectUrl).toContain('academy.nile.drosy://auth/callback');
    expect(storedExchange).toMatchObject({ userId: result.userId });
  });

  it('exchanges a one-time code into tokens and deletes it', async () => {
    const provider = createStubProvider();
    const authorizeUrl = await authService.generateAuthorizeUrl(
      getTestEnv(),
      {
        provider: 'google',
        callbackBaseUrl: 'https://example.com',
      },
      { google: provider },
    );
    const state = new URL(authorizeUrl).searchParams.get('state');
    const callback = await authService.validateCallback(
      getTestEnv(),
      {
        provider: 'google',
        code: 'provider-code',
        state: state!,
        callbackBaseUrl: 'https://example.com',
      },
      { google: provider },
    );
    const tokens = await authService.exchangeCode(getTestEnv(), {
      code: callback.exchangeCode!,
      deviceMeta: buildDeviceMeta(),
    });
    const stored = await getTestEnv().CONFIG_KV.get(
      `${authService.authKvPrefixes.exchangeCode}${callback.exchangeCode}`,
      'json',
    );

    expect(tokens.accessToken).toBeTruthy();
    expect(tokens.refreshToken).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).toBeNull();

    await expect(
      authService.exchangeCode(getTestEnv(), {
        code: callback.exchangeCode!,
        deviceMeta: buildDeviceMeta(),
      }),
    ).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
  });
});