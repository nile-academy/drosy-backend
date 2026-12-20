import { vi } from 'vitest';
import { createApp } from '../../src/index';
import { expireDiagnostics } from '../../src/routes/diagnostics';
import { getTestEnv } from '../helpers/test-env';

const path = '/v1/apps/drosy/diagnostics';
const app = createApp();
const sample = { operation: 'search', outcome: 'ok', elapsed: 'under_1s' };
const batch = { consent: true, version: '1.2.3', platform: 'android', samples: [sample, sample] };

function post(body: unknown, options: {
  path?: string; environment?: string; allowed?: boolean; headers?: Record<string, string>;
} = {}) {
  return app.request('https://example.com' + (options.path ?? path), {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...options.headers },
  }, {
    ...getTestEnv(),
    ENVIRONMENT: options.environment ?? 'development',
    DROSY_DIAGNOSTICS_LIMIT: options.allowed == null ? undefined :
      { limit: async () => ({ success: options.allowed }) },
  });
}

describe('optional aggregate diagnostics', () => {
  beforeEach(async () => {
    await getTestEnv().DB.prepare('DELETE FROM diagnostic_counts').run();
  });

  it('requires an enabled limiter and never accepts data for a different app', async () => {
    expect((await post(batch)).status).toBe(404);
    expect((await post(batch, { allowed: false })).status).toBe(429);
    expect((await post(batch, { allowed: true, path: '/v1/apps/other/diagnostics' })).status).toBe(404);
  });

  it('refuses metadata and sensitive fields at the boundary without reflecting values', async () => {
    for (const body of [
      { ...batch, consent: false }, { ...batch, email: 'private' },
      { ...batch, version: 'private' }, { ...batch, samples: Array(33).fill(sample) },
      { ...batch, samples: [sample, { ...sample, path: 'private' }] },
      { ...batch, samples: [{ ...sample, outcome: 'private' }] },
    ]) {
      const response = await post(body, { allowed: true });
      expect(response.status).toBe(400);
      expect(await response.text()).toBe('');
    }
    expect((await post(batch, { allowed: true, headers: { Authorization: 'Bearer fixture' } })).status).toBe(400);
    expect((await post(batch, { allowed: true, headers: { Cookie: 'fixture' } })).status).toBe(400);
    expect((await post({ ...batch, extra: 'x'.repeat(9000) }, { allowed: true })).status).toBe(413);
    expect(await getTestEnv().DB.prepare('SELECT * FROM diagnostic_counts').first()).toBeNull();
  });

  it('stores counters only and expires just the chosen app and environment', async () => {
    const env = getTestEnv();
    for (const environment of ['development', 'development', 'production']) {
      expect((await post(batch, { allowed: true, environment })).status).toBe(204);
    }
    const totals = await env.DB.prepare('SELECT environment, observations FROM diagnostic_counts ORDER BY environment').all();
    expect(totals.results).toEqual([
      { environment: 'development', observations: 4 },
      { environment: 'production', observations: 2 },
    ]);
    await env.DB.prepare("UPDATE diagnostic_counts SET day=date('now','-90 days')").run();
    await expireDiagnostics({ ...env, ENVIRONMENT: 'development' });
    const retained = await env.DB.prepare('SELECT environment FROM diagnostic_counts').all();
    expect(retained.results).toEqual([{ environment: 'production' }]);
  });

  it('does not log unrecognized paths or error details', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await post(batch, { path: '/private-title?private=query', allowed: true });
      await app.request('https://example.com' + path, {
        method: 'POST', body: JSON.stringify(batch), headers: { 'Content-Type': 'application/json' },
      }, { ...getTestEnv(), DROSY_DIAGNOSTICS_LIMIT: {
        limit: async () => { throw new Error('private details'); },
      } });
      expect(error).toHaveBeenCalled();
      expect(JSON.stringify([log.mock.calls, error.mock.calls])).not.toContain('private');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});
