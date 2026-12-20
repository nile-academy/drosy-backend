import { z } from 'zod';

export const configPlatformSchema = z.enum(['android', 'ios', 'windows', 'macos', 'linux', 'web']);
export const configChannelSchema = z.enum(['stable', 'beta', 'internal']);
export const configAuthProviderSchema = z.enum(['google', 'microsoft', 'apple']);

const configPayloadJsonSchema = z.object({}).catchall(z.unknown());

export const configPayloadV1Schema = z.object({
  schemaVersion: z.literal(1),
  configVersion: z.string().min(1),
  publishedAt: z.string().min(1).optional(),
  environment: z.string().min(1),
  platform: configPlatformSchema,
  channel: configChannelSchema,
  minimumSupported: z.object({
    version: z.string().min(1),
  }),
  upgradePolicy: z.object({
    mode: z.enum(['soft', 'hard']),
    targetVersion: z.string().min(1),
  }),
  features: z
    .object({
      accounts: z.boolean().optional(),
      subscriptions: z.boolean().optional(),
      cloudGoogle: z.boolean().optional(),
      cloudMicrosoft: z.boolean().optional(),
      cloudDropbox: z.boolean().optional(),
      remoteAnnouncements: z.boolean().optional(),
    })
    .catchall(z.boolean()),
  auth: z.object({
    providers: z.array(configAuthProviderSchema),
    guestMode: z.object({
      enabled: z.boolean(),
      policy: z.string().min(1),
      plannedRestriction: z.boolean(),
      searchEnabled: z.boolean().optional(),
      transcriptionEnabled: z.boolean().optional(),
      maxLocalFolders: z.number().int().nonnegative().optional(),
      maxLocalFiles: z.number().int().nonnegative().optional(),
    }),
  }),
  plans: z.array(
    z.object({
      code: z.string().min(1),
      displayName: z.string().min(1),
      limits: z.record(z.string(), z.number().int().nonnegative()),
    }),
  ),
  urls: z.object({
    support: z.string().min(1),
    privacy: z.string().min(1),
    terms: z.string().min(1),
  }),
  maintenance: z.object({
    enabled: z.boolean(),
    message: z.string().nullable(),
    allowedVersions: z.array(z.string().min(1)),
  }),
});

export const configQuerySchema = z.object({
  schemaVersion: z.coerce.number().int().positive(),
  platform: configPlatformSchema,
  channel: configChannelSchema,
  configVersion: z.string().min(1).optional(),
});

export const createConfigDraftSchema = z.object({
  environment: z.string().trim().min(1),
  schemaVersion: z.coerce.number().int().positive(),
  platform: configPlatformSchema,
  channel: configChannelSchema,
  configVersion: z.string().trim().min(1),
  payloadJson: configPayloadJsonSchema,
});

export const publishConfigSchema = z.object({
  channel: configChannelSchema.optional(),
});

export const configHistoryQuerySchema = z.object({
  environment: z.string().trim().min(1),
  schemaVersion: z.coerce.number().int().positive(),
  platform: configPlatformSchema,
  channel: configChannelSchema,
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ConfigPlatform = z.infer<typeof configPlatformSchema>;
export type ConfigChannel = z.infer<typeof configChannelSchema>;
export type ConfigQuery = z.infer<typeof configQuerySchema>;
export type CreateConfigDraftInput = z.infer<typeof createConfigDraftSchema>;
export type PublishConfigInput = z.infer<typeof publishConfigSchema>;
export type ConfigHistoryQuery = z.infer<typeof configHistoryQuerySchema>;
export type ConfigPayloadJson = z.infer<typeof configPayloadJsonSchema>;
export type ConfigPayloadV1 = z.infer<typeof configPayloadV1Schema>;