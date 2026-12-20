import { createApp } from '../../src/index';
import { getTestEnv } from '../helpers/test-env';

const user = {
  id: '00000000-0000-4000-8000-000000000001',
  is_anonymous: false,
  role: 'authenticated',
  identities: [{ provider: 'google', identity_id: '00000000-0000-4000-8000-000000000002' }],
};
const settings = {
  NILE_SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst',
  NILE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture',
  NILE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
};
const url = 'https://example.com/v2/apps/drosy/membership';
const root = 'https://abcdefghijklmnopqrst.supabase.co';
const authorization = 'Bearer fixture-session';

function fixture(responses: Response[]) {
  const calls: Request[] = [];
  const academyFetch: typeof fetch = async (url, init) => {
    calls.push(new Request(url, init));
    const response = responses.shift();
    if (!response) throw new Error('Network unavailable');
    return response;
  };
  const app = createApp({ academyFetch });
  const send = (body?: unknown, token = authorization, configured = true) =>
    app.request(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, { ...getTestEnv(), ...(configured ? settings : {}) });
  return { calls, send };
}

describe('Academy Drosy membership', () => {
  for (const provider of ['google', 'azure']) {
    for (const enroll of [false, true]) {
      it(`verifies ${provider} and keeps enrollment=${enroll} separate from lookup`, async () => {
        const identity = { ...user.identities[0], provider };
        const { calls, send } = fixture([
          Response.json({ ...user, identities: [identity] }), Response.json(true),
        ]);
        const response = await send(enroll ? { enroll: true } : undefined);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({ app_id: 'drosy', user_id: user.id, status: 'active' });
        expect(calls.map(c => c.url)).toEqual([root + '/auth/v1/user', root + '/rest/v1/rpc/drosy_membership']);
        expect(calls.every(call => call.redirect === 'manual')).toBe(true);
        expect(calls[0].headers.get('authorization')).toBe(authorization);
        expect(calls[0].headers.get('apikey')).toBe(settings.NILE_SUPABASE_PUBLISHABLE_KEY);
        expect(calls[1].headers.get('authorization')).toBeNull();
        expect(calls[1].headers.get('apikey')).toBe(settings.NILE_SUPABASE_SECRET_KEY);
        expect(await calls[1].json()).toEqual({ p_user_id: user.id, p_enroll: enroll });
      });
    }
  }
  it('requires a session, explicit enrollment and configured project', async () => {
    const { calls, send } = fixture([]);
    expect((await send(undefined, '')).status).toBe(401);
    expect((await send({})).status).toBe(400);
    expect((await send({ enroll: true, user_id: user.id })).status).toBe(400);
    expect((await send(undefined, authorization, false)).status).toBe(503);
    expect(calls).toHaveLength(0);
  });
  it('rejects guests and unsupported identities before invoking the RPC', async () => {
    for (const fields of [
      { is_anonymous: true }, { role: 'anon' }, { id: 'missing' },
      { identities: [] }, { identities: [{ ...user.identities[0], provider: 'email' }] },
    ]) {
      const { calls, send } = fixture([Response.json({ ...user, ...fields })]);
      expect((await send()).status).toBe(403);
      expect(calls).toHaveLength(1);
    }
  });
  it('distinguishes inactive membership from expired login and temporary outages', async () => {
    for (const [responses, status] of [
      [[new Response(null, { status: 401 })], 401],
      [[Response.redirect('https://example.invalid', 302)], 503],
      [[Response.json(user), Response.redirect('https://example.invalid', 307)], 503],
      [[new Response(null, { status: 503 })], 503],
      [[Response.json(user), Response.json(false)], 403],
      [[Response.json(user), Response.json('true')], 503],
      [[Response.json(user), new Response('private detail', { status: 500 })], 503],
      [[], 503],
    ] as [Response[], number][]) {
      const response = await fixture(responses).send();
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain('private detail');
    }
  });
});
