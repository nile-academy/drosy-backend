import { getSupabaseClient } from './supabase-client';

export type ConfigPlatform = 'android' | 'ios' | 'windows' | 'macos' | 'linux' | 'web';
export type ConfigChannel = 'stable' | 'beta' | 'internal';
export type ConfigStatus = 'draft' | 'active' | 'archived';

export interface ConfigDocument {
  id: string;
  environment: string;
  schemaVersion: number;
  configVersion: string;
  platform: ConfigPlatform;
  channel: ConfigChannel;
  status: ConfigStatus;
  payloadJson: Record<string, unknown>;
  etag: string;
  publishedAt: string | null;
  publishedBy: string | null;
  supersedesConfigVersion: string | null;
  createdAt: string;
}

export interface CreateConfigDraftBody {
  environment: string;
  schemaVersion: number;
  platform: ConfigPlatform;
  channel: ConfigChannel;
  configVersion: string;
  payloadJson: Record<string, unknown>;
}

export interface ConfigHistoryParams {
  environment: string;
  schemaVersion: number;
  platform: ConfigPlatform;
  channel: ConfigChannel;
  limit?: number;
  offset?: number;
}

interface ConfigHistoryResponse {
  items: ConfigDocument[];
  limit: number;
  offset: number;
}

type TokenGetter = () => Promise<string | null>;

function getBaseUrl() {
  const baseUrl = (import.meta.env as Record<string, string | undefined>).PUBLIC_BACKEND_BASE_URL;
  return baseUrl?.replace(/\/$/, '') ?? '';
}

async function defaultTokenGetter() {
  const client = getSupabaseClient();

  if (!client) {
    return null;
  }

  const { data } = await client.auth.getSession();
  return data.session?.access_token ?? null;
}

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly getToken: TokenGetter = defaultTokenGetter,
  ) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    if (!this.baseUrl) {
      throw new Error('PUBLIC_BACKEND_BASE_URL is not configured.');
    }

    const token = await this.getToken();

    if (!token) {
      throw new Error('Admin session is required.');
    }

    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as
        | { message?: string; error?: string }
        | null;

      throw new Error(payload?.message ?? payload?.error ?? `Request failed with ${response.status}.`);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  createConfigDraft(body: CreateConfigDraftBody) {
    return this.request<{ document: ConfigDocument }>('/v1/admin/config', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  publishConfig(id: string, body: { channel?: ConfigChannel } = {}) {
    return this.request<{ document: ConfigDocument }>(`/v1/admin/config/${id}/publish`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  rollbackConfig(id: string) {
    return this.request<{ document: ConfigDocument }>(`/v1/admin/config/${id}/rollback`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  getConfigHistory(params: ConfigHistoryParams) {
    const search = new URLSearchParams({
      environment: params.environment,
      schemaVersion: String(params.schemaVersion),
      platform: params.platform,
      channel: params.channel,
      limit: String(params.limit ?? 20),
      offset: String(params.offset ?? 0),
    });

    return this.request<ConfigHistoryResponse>(`/v1/admin/config/history?${search.toString()}`);
  }

  getConfig(id: string) {
    return this.request<{ document: ConfigDocument }>(`/v1/admin/config/${id}`);
  }
}

export function createApiClient(baseUrl = getBaseUrl(), tokenGetter?: TokenGetter) {
  return new ApiClient(baseUrl, tokenGetter ?? defaultTokenGetter);
}