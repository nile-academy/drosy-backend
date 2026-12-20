import { encrypt } from '../crypto/encryption';
import type { Env } from '../env';
import { AuthenticationError, ConflictError, ForbiddenError, NotFoundError } from '../middleware/errors';
import * as auditRepository from '../repositories/audit-repository';
import * as identityRepository from '../repositories/identity-repository';
import * as userRepository from '../repositories/user-repository';
import type { AuthProvider, AuthPurpose } from '../schemas/auth';
import { generateId } from '../utils/id';
import * as sessionService from './session-service';
import { resolveOAuthProviders, type OAuthProviderRegistry } from './providers';
import type { AuthFlow, OAuthProvider, ProviderProfile, ProviderTokens } from './providers/types';

const OAUTH_STATE_TTL_SECONDS = 10 * 60;
const EXCHANGE_CODE_TTL_SECONDS = 60;
const OAUTH_STATE_PREFIX = 'auth:oauth-state:';
const EXCHANGE_CODE_PREFIX = 'auth:exchange-code:';

interface OAuthStateRecord {
  provider: AuthProvider;
  flow: AuthFlow;
  purpose: AuthPurpose;
  userId: string | null;
  createdAt: string;
  expiresAt: string;
}

interface ExchangeCodeRecord {
  userId: string;
  createdAt: string;
  expiresAt: string;
}

export interface GenerateAuthorizeUrlInput {
  provider: AuthProvider;
  callbackBaseUrl: string;
  flow?: AuthFlow;
  purpose?: AuthPurpose;
  userId?: string | null;
}

export interface ValidateCallbackInput {
  provider: AuthProvider;
  code: string;
  state: string;
  callbackBaseUrl: string;
}

export interface ExchangeCodeInput {
  code: string;
  deviceMeta: sessionService.DeviceMeta;
  ipHash?: string | null;
}

export interface CallbackResult {
  exchangeCode: string | null;
  redirectUrl: string;
  userId: string;
}

function buildStateKey(state: string): string {
  return `${OAUTH_STATE_PREFIX}${state}`;
}

function buildExchangeCodeKey(code: string): string {
  return `${EXCHANGE_CODE_PREFIX}${code}`;
}

function encodeRandom(bytesLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(bytesLength));
  let value = '';

  for (const byte of bytes) {
    value += String.fromCharCode(byte);
  }

  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function getNowIso(): string {
  return new Date().toISOString();
}

function buildFutureIso(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function isExpired(timestamp: string): boolean {
  return Date.parse(timestamp) <= Date.now();
}

function getCallbackRedirectUri(callbackBaseUrl: string, provider: AuthProvider): string {
  return new URL(`/v1/auth/callback/${provider}`, callbackBaseUrl).toString();
}

function buildDeepLink(baseUrl: string, params: Record<string, string>): string {
  const url = new URL(baseUrl);

  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, value);
  });

  return url.toString();
}

function getProvider(
  provider: AuthProvider,
  providers?: Partial<OAuthProviderRegistry>,
): OAuthProvider {
  return resolveOAuthProviders(providers)[provider];
}

async function loadStateRecord(env: Env, state: string): Promise<OAuthStateRecord> {
  const stored = await env.CONFIG_KV.get<OAuthStateRecord>(buildStateKey(state), 'json');

  if (!stored) {
    throw new ForbiddenError('Invalid or expired OAuth state.', 'invalid_oauth_state');
  }

  if (isExpired(stored.expiresAt)) {
    await env.CONFIG_KV.delete(buildStateKey(state));
    throw new ForbiddenError('Invalid or expired OAuth state.', 'invalid_oauth_state');
  }

  return stored;
}

async function saveIdentity(
  env: Env,
  userId: string,
  provider: AuthProvider,
  profile: ProviderProfile,
  tokens: ProviderTokens,
  purpose: AuthPurpose,
): Promise<identityRepository.Identity> {
  const existing = await identityRepository.findByProviderSubject(env.DB, provider, profile.subject);

  if (existing && existing.userId !== userId) {
    throw new ConflictError('This provider identity is already linked to another user.');
  }

  // Sign-in proves identity only. Never retain a login token for storage or
  // overwrite a separate, previously authorized storage grant on re-login.
  if (purpose === 'signin') {
    if (existing) return existing;
    return identityRepository.create(env.DB, {
      id: generateId('ide_'),
      userId,
      provider,
      providerSubject: profile.subject,
      email: profile.email,
      scopes: [],
      accessTokenEncrypted: null,
      refreshTokenEncrypted: null,
      tokenExpiresAt: null,
    });
  }
  if (!existing) {
    throw new ConflictError('Choose the already linked account to authorize file access.');
  }
  const encryptedAccessToken = tokens.accessToken
    ? await encrypt(tokens.accessToken, env.PROVIDER_TOKEN_ENCRYPTION_KEY)
    : null;
  const encryptedRefreshToken = tokens.refreshToken
    ? await encrypt(tokens.refreshToken, env.PROVIDER_TOKEN_ENCRYPTION_KEY)
    : null;

  const updated = await identityRepository.update(env.DB, existing.id, {
    email: profile.email,
    scopes: tokens.scopes,
    accessTokenEncrypted: encryptedAccessToken,
    refreshTokenEncrypted: encryptedRefreshToken ?? existing.refreshTokenEncrypted,
    tokenExpiresAt: tokens.expiresAt,
  });
  if (!updated) {
    throw new Error('Identity was updated but could not be loaded.');
  }
  return updated;
}

async function resolveUserForSignIn(
  env: Env,
  provider: AuthProvider,
  profile: ProviderProfile,
): Promise<userRepository.User> {
  const existing = await userRepository.findByIdentity(env.DB, provider, profile.subject);

  if (existing) {
    return existing;
  }

  return userRepository.create(env.DB, {
    id: generateId('usr_'),
    email: profile.email,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
  });
}

export async function generateAuthorizeUrl(
  env: Env,
  input: GenerateAuthorizeUrlInput,
  providers?: Partial<OAuthProviderRegistry>,
): Promise<string> {
  if (input.purpose === 'cloud_access' &&
      (input.flow !== 'link' || !input.userId || input.provider === 'apple')) {
    throw new AuthenticationError('File access requires a separate linked storage account.');
  }
  const state = encodeRandom(32);
  const now = getNowIso();
  const record: OAuthStateRecord = {
    provider: input.provider,
    flow: input.flow ?? 'signin',
    purpose: input.purpose ?? 'signin',
    userId: input.userId ?? null,
    createdAt: now,
    expiresAt: buildFutureIso(OAUTH_STATE_TTL_SECONDS),
  };
  const provider = getProvider(input.provider, providers);
  const redirectUri = getCallbackRedirectUri(input.callbackBaseUrl, input.provider);

  await env.CONFIG_KV.put(buildStateKey(state), JSON.stringify(record), {
    expirationTtl: OAUTH_STATE_TTL_SECONDS,
  });

  return provider.buildAuthorizeUrl(env, {
    redirectUri,
    state,
    purpose: record.purpose,
  });
}

export async function validateCallback(
  env: Env,
  input: ValidateCallbackInput,
  providers?: Partial<OAuthProviderRegistry>,
): Promise<CallbackResult> {
  const stateRecord = await loadStateRecord(env, input.state);

  await env.CONFIG_KV.delete(buildStateKey(input.state));

  if (stateRecord.provider !== input.provider) {
    throw new ForbiddenError('OAuth state does not match the callback provider.', 'invalid_oauth_state');
  }

  const provider = getProvider(input.provider, providers);
  const redirectUri = getCallbackRedirectUri(input.callbackBaseUrl, input.provider);
  const tokens = await provider.exchangeCode(env, {
    code: input.code,
    redirectUri,
  });
  const profile = await provider.fetchProfile(env, tokens);

  if (stateRecord.flow === 'link') {
    if (!stateRecord.userId) {
      throw new AuthenticationError('Linked identity callback is missing the target user.');
    }

    const user = await userRepository.findById(env.DB, stateRecord.userId);

    if (!user) {
      throw new NotFoundError('User profile not found.');
    }

    await saveIdentity(env, user.id, input.provider, profile, tokens, stateRecord.purpose);
    await auditRepository.create(env.DB, {
      actorType: 'user',
      actorId: user.id,
      action: 'identity_linked',
      targetType: 'user_identity',
      targetId: `${input.provider}:${profile.subject}`,
      details: {
        provider: input.provider,
        purpose: stateRecord.purpose,
      },
    });

    return {
      exchangeCode: null,
      redirectUrl: buildDeepLink(env.APP_AUTH_DEEP_LINK_BASE, {
        provider: input.provider,
        purpose: stateRecord.purpose,
        status: 'linked',
      }),
      userId: user.id,
    };
  }

  const user = await resolveUserForSignIn(env, input.provider, profile);

  await saveIdentity(env, user.id, input.provider, profile, tokens, stateRecord.purpose);

  const exchangeCode = encodeRandom(24);
  const exchangeRecord: ExchangeCodeRecord = {
    userId: user.id,
    createdAt: getNowIso(),
    expiresAt: buildFutureIso(EXCHANGE_CODE_TTL_SECONDS),
  };

  await env.CONFIG_KV.put(buildExchangeCodeKey(exchangeCode), JSON.stringify(exchangeRecord), {
    expirationTtl: EXCHANGE_CODE_TTL_SECONDS,
  });

  return {
    exchangeCode,
    redirectUrl: buildDeepLink(env.APP_AUTH_DEEP_LINK_BASE, {
      code: exchangeCode,
      provider: input.provider,
    }),
    userId: user.id,
  };
}

export async function exchangeCode(
  env: Env,
  input: ExchangeCodeInput,
): Promise<sessionService.SessionTokens> {
  const key = buildExchangeCodeKey(input.code);
  const record = await env.CONFIG_KV.get<ExchangeCodeRecord>(key, 'json');

  if (!record) {
    throw new AuthenticationError('Invalid or expired exchange code.');
  }

  await env.CONFIG_KV.delete(key);

  if (isExpired(record.expiresAt)) {
    throw new AuthenticationError('Invalid or expired exchange code.');
  }

  return sessionService.issueSession(env, {
    userId: record.userId,
    deviceMeta: input.deviceMeta,
    ipHash: input.ipHash ?? null,
  });
}

export const authKvPrefixes = {
  exchangeCode: EXCHANGE_CODE_PREFIX,
  oauthState: OAUTH_STATE_PREFIX,
};