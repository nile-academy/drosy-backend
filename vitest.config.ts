import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

// Remove the URL-only slash before a Windows drive letter. POSIX paths need
// their leading slash to resolve migrations from a checkout on a Linux runner.
const rootDir = decodeURIComponent(new URL('.', import.meta.url).pathname)
  .replace(/^\/(?=[a-zA-Z]:\/)/, '');

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations(`${rootDir}src/db/migrations`);

  return {
    test: {
      globals: true,
      setupFiles: [`${rootDir}test/helpers/test-env.ts`],
      poolOptions: {
        workers: {
          singleWorker: true,
          wrangler: {
            configPath: `${rootDir}wrangler.toml`,
          },
          miniflare: {
            bindings: {
              TOKEN_SIGNING_WRAPPING_KEY: 'test-signing-wrapping-key',
              PROVIDER_TOKEN_ENCRYPTION_KEY: 'test-provider-encryption-key',
              AUTH_CALLBACK_BASE_URL: 'https://example.com',
              APP_AUTH_DEEP_LINK_BASE: 'academy.nile.drosy://auth/callback',
              GOOGLE_CLIENT_ID: 'google-client-id',
              GOOGLE_CLIENT_SECRET: 'google-client-secret',
              MICROSOFT_CLIENT_ID: 'microsoft-client-id',
              MICROSOFT_CLIENT_SECRET: 'microsoft-client-secret',
              APPLE_CLIENT_ID: 'apple-client-id',
              APPLE_TEAM_ID: 'apple-team-id',
              APPLE_KEY_ID: 'apple-key-id',
              APPLE_PRIVATE_KEY:
                '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg4o19GHm5GTM4UihgECs0Zzv7C7mM8XzS0x8hGJPD2PWhRANCAAQce+f7jD2DgA7Jt9r0hWYOVa1U3tbfhPJlZI4eSr7rKfE2oNi+1rN8GmEJwJnfJ/jcNnL2WA2SEslR7EznVQ2p\n-----END PRIVATE KEY-----',
              TEST_MIGRATIONS: migrations,
            },
          },
        },
      },
    },
  };
});