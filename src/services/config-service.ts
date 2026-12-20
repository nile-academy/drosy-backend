import { Validator, type Schema } from '@cfworker/json-schema';

import type { Env } from '../env';
import { ConflictError, NotFoundError, ValidationError } from '../middleware/errors';
import {
  createDraft as createDraftRecord,
  findActiveForSelector,
  findByExactVersion,
  findById,
  findPublishedByExactVersion,
  type ConfigDocument,
  type ConfigDocumentPayload,
  type ConfigSelector,
  activate,
} from '../repositories/config-repository';
import type {
  ConfigChannel,
  ConfigPayloadJson,
  ConfigQuery,
  CreateConfigDraftInput,
} from '../schemas/config';
import configV1Schema from '../schemas/config-v1.json';
import type { ConfigCacheHeaders } from './config-resolution';
import { buildCacheHeaders, buildEtag, buildKvKey } from './config-resolution';

interface ConfigCacheRecord {
  id: string;
  configVersion: string;
  etag: string;
  payload: ConfigDocumentPayload;
}

export interface ResolvedConfig {
  payload: ConfigDocumentPayload;
  etag: string;
  headers: ConfigCacheHeaders;
  source: 'kv' | 'd1';
}

const validateConfigPayloadV1 = new Validator(configV1Schema as Schema, '2020-12', false);

function normalizePayload(input: CreateConfigDraftInput): ConfigDocumentPayload {
  return {
    ...input.payloadJson,
    schemaVersion: input.schemaVersion,
    configVersion: input.configVersion,
    environment: input.environment,
    platform: input.platform,
    channel: input.channel,
    publishedAt:
      typeof input.payloadJson.publishedAt === 'string' && input.payloadJson.publishedAt.length > 0
        ? input.payloadJson.publishedAt
        : new Date().toISOString(),
  } as ConfigDocumentPayload;
}

function assertLaunchGuestPolicy(payload: ConfigDocumentPayload) {
  const auth = payload.auth as { guestMode?: Record<string, unknown> } | undefined;
  const guest = auth?.guestMode;
  if (!guest || guest.enabled !== true || guest.policy !== 'unrestricted-development' ||
      guest.searchEnabled === false || guest.transcriptionEnabled === false ||
      guest.maxLocalFolders != null || guest.maxLocalFiles != null ||
      guest.maxProjects != null || guest.max_projects != null) {
    throw new ValidationError('The launch plan requires unrestricted guest study.');
  }
}

function validatePayload(input: CreateConfigDraftInput, payload: ConfigDocumentPayload) {
  if (input.schemaVersion !== 1) {
    throw new ValidationError(`Unsupported config schema version: ${input.schemaVersion}.`);
  }

  const result = validateConfigPayloadV1.validate(payload);

  if (!result.valid) {
    throw new ValidationError('Config payload failed JSON Schema validation.', {
      issues: result.errors,
    });
  }
  assertLaunchGuestPolicy(payload);
}

function buildCacheRecord(document: ConfigDocument): ConfigCacheRecord {
  return {
    id: document.id,
    configVersion: document.configVersion,
    etag: document.etag,
    payload: document.payloadJson,
  };
}

async function writeCache(env: Env, document: ConfigDocument) {
  const cacheRecord = JSON.stringify(buildCacheRecord(document));
  const exactKey = buildKvKey(document);
  const currentKey = buildKvKey({ ...document, configVersion: undefined });

  await Promise.all([
    env.CONFIG_KV.put(exactKey, cacheRecord),
    env.CONFIG_KV.put(currentKey, cacheRecord),
  ]);
}

async function writeExactCache(env: Env, document: ConfigDocument) {
  await env.CONFIG_KV.put(buildKvKey(document), JSON.stringify(buildCacheRecord(document)));
}

async function hydrateFromDocument(
  env: Env,
  document: ConfigDocument,
  isExactVersion: boolean,
): Promise<ResolvedConfig> {
  if (isExactVersion) {
    await writeExactCache(env, document);
  } else {
    await writeCache(env, document);
  }

  return {
    payload: document.payloadJson,
    etag: document.etag,
    headers: buildCacheHeaders(isExactVersion, document.etag),
    source: 'd1',
  };
}

function isUniqueConstraintFailure(error: unknown): boolean {
  return error instanceof Error && /unique/i.test(error.message);
}

async function createPromotedDraft(
  env: Env,
  source: ConfigDocument,
  channel: ConfigChannel,
): Promise<ConfigDocument> {
  const payload = {
    ...source.payloadJson,
    channel,
  } as ConfigPayloadJson;

  const etag = await buildEtag(JSON.stringify(payload));

  return createDraftRecord(env.DB, {
    environment: source.environment,
    schemaVersion: source.schemaVersion,
    platform: source.platform,
    channel,
    configVersion: source.configVersion,
    payloadJson: payload as ConfigDocumentPayload,
    etag,
  });
}

export async function createDraft(env: Env, input: CreateConfigDraftInput): Promise<ConfigDocument> {
  const payload = normalizePayload(input);
  validatePayload(input, payload);

  const payloadJson = JSON.stringify(payload);
  const etag = await buildEtag(payloadJson);

  try {
    return await createDraftRecord(env.DB, {
      environment: input.environment,
      schemaVersion: input.schemaVersion,
      platform: input.platform,
      channel: input.channel,
      configVersion: input.configVersion,
      payloadJson: payload,
      etag,
    });
  } catch (error) {
    if (isUniqueConstraintFailure(error)) {
      throw new ConflictError('A config version already exists for this selector.');
    }

    throw error;
  }
}

interface PublishOptions {
  channel?: ConfigChannel;
}

export async function publish(
  env: Env,
  configId: string,
  publishedBy: string,
  options: PublishOptions = {},
): Promise<ConfigDocument> {
  const source = await findById(env.DB, configId);

  if (!source) {
    throw new NotFoundError('Config document not found.');
  }

  const targetChannel = options.channel ?? source.channel;
  let target = source;

  if (targetChannel === source.channel) {
    if (source.status !== 'draft') {
      throw new ConflictError('Only draft config documents can be published.');
    }
  } else {
    const existingTarget = await findByExactVersion(env.DB, {
      environment: source.environment,
      schemaVersion: source.schemaVersion,
      platform: source.platform,
      channel: targetChannel,
      configVersion: source.configVersion,
    });

    target = existingTarget ?? (await createPromotedDraft(env, source, targetChannel));
  }

  assertLaunchGuestPolicy(target.payloadJson);
  const activated = await activate(env.DB, target.id, publishedBy);

  if (!activated) {
    throw new NotFoundError('Config document not found.');
  }

  await writeCache(env, activated);
  return activated;
}

export async function rollback(env: Env, configId: string, publishedBy: string): Promise<ConfigDocument> {
  const document = await findById(env.DB, configId);

  if (!document) {
    throw new NotFoundError('Config document not found.');
  }

  assertLaunchGuestPolicy(document.payloadJson);
  const activated = await activate(env.DB, configId, publishedBy);

  if (!activated) {
    throw new NotFoundError('Config document not found.');
  }

  await writeCache(env, activated);
  return activated;
}

async function readCache(env: Env, key: string): Promise<ConfigCacheRecord | null> {
  const cached = await env.CONFIG_KV.get<ConfigCacheRecord>(key, 'json');
  return cached ?? null;
}

function buildSelector(environment: string, query: ConfigQuery): ConfigSelector {
  return {
    environment,
    schemaVersion: query.schemaVersion,
    platform: query.platform,
    channel: query.channel,
  };
}

export async function resolve(env: Env, query: ConfigQuery): Promise<ResolvedConfig | null> {
  const environment = env.ENVIRONMENT;
  const isExactVersion = typeof query.configVersion === 'string' && query.configVersion.length > 0;
  const selector = buildSelector(environment, query);
  const key = buildKvKey({
    ...selector,
    configVersion: query.configVersion,
  });
  const cached = await readCache(env, key);

  if (cached) {
    assertLaunchGuestPolicy(cached.payload);
    return {
      payload: cached.payload,
      etag: cached.etag,
      headers: buildCacheHeaders(isExactVersion, cached.etag),
      source: 'kv',
    };
  }

  const document = isExactVersion
    ? await findPublishedByExactVersion(env.DB, {
        ...selector,
        configVersion: query.configVersion!,
      })
    : await findActiveForSelector(env.DB, selector);

  if (!document) {
    return null;
  }

  assertLaunchGuestPolicy(document.payloadJson);
  return hydrateFromDocument(env, document, isExactVersion);
}