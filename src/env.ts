import type { JWTPayload } from 'jose';

export interface Env {
  DB: D1Database;
  DROSY_DIAGNOSTICS_LIMIT?: RateLimit;
  CONFIG_KV: KVNamespace;
  WEBHOOK_QUEUE: Queue<unknown>;
  TOKEN_SIGNING_WRAPPING_KEY: string;
  PROVIDER_TOKEN_ENCRYPTION_KEY: string;
  REVENUECAT_WEBHOOK_SECRET?: string;
  ENVIRONMENT: string;
  AUTH_CALLBACK_BASE_URL: string;
  APP_AUTH_DEEP_LINK_BASE: string;
  SUPABASE_PROJECT_URL: string;
  NILE_SUPABASE_PROJECT_REF?: string;
  NILE_SUPABASE_PUBLISHABLE_KEY?: string;
  NILE_SUPABASE_SECRET_KEY?: string;
  SUPABASE_JWT_AUDIENCE: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  MICROSOFT_CLIENT_ID: string;
  MICROSOFT_CLIENT_SECRET: string;
  APPLE_CLIENT_ID: string;
  APPLE_TEAM_ID: string;
  APPLE_KEY_ID: string;
  APPLE_PRIVATE_KEY: string;
}

export interface SupabaseAdminClaims extends JWTPayload {
  sub: string;
  app_metadata?: {
    roles?: string[] | string;
  };
}

export interface AppVariables {
  requestId: string;
  userId?: string;
  deviceId?: string;
  sessionId?: string;
  adminClaims?: SupabaseAdminClaims;
  validatedJson?: unknown;
  validatedQuery?: unknown;
}

export type AppBindings = {
  Bindings: Env;
  Variables: AppVariables;
};