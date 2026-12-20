import { Hono } from 'hono';
import type { AppBindings } from '../env';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SocialUser {
  id: string;
  role: 'authenticated';
  is_anonymous: false;
  identities: { provider: string; identity_id: string }[];
}

function hasSocialIdentity(value: unknown): value is SocialUser {
  if (typeof value !== 'object' || !value) return false;
  const user = value as Partial<SocialUser>;
  return typeof user.id === 'string' && uuid.test(user.id) &&
    user.role === 'authenticated' && user.is_anonymous === false &&
    Array.isArray(user.identities) && user.identities.some((identity) =>
      (identity?.provider === 'google' || identity?.provider === 'azure') &&
      typeof identity.identity_id === 'string' && uuid.test(identity.identity_id));
}

// No Drosy session token, client-provided UUID, email, or user metadata
// participates in account selection. This route has its own hosted auth project.
export function createMembershipRoutes(request: typeof fetch = fetch) {
  const router = new Hono<AppBindings>();
  router.on(['GET', 'POST'], '/membership', async (c) => {
    c.header('Cache-Control', 'no-store');
    const authorization = c.req.header('Authorization');
    if (!authorization || !/^Bearer [^\s,]+$/i.test(authorization)) {
      return c.json({ error: 'sign_in_required' }, 401);
    }
    const enroll = c.req.method === 'POST';
    if (enroll) {
      const body = await c.req.json<unknown>().catch(() => null);
      if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 ||
          !('enroll' in body) || body.enroll !== true) {
        return c.json({ error: 'explicit_enrollment_required' }, 400);
      }
    }
    const {
      NILE_SUPABASE_PROJECT_REF: ref,
      NILE_SUPABASE_PUBLISHABLE_KEY: publishable,
      NILE_SUPABASE_SECRET_KEY: secret,
    } = c.env;
    const unavailable = () => c.json({ error: 'membership_unavailable' }, 503);
    if (!ref || !/^[a-z0-9]{20}$/.test(ref) ||
        !publishable?.startsWith('sb_publishable_') || !secret?.startsWith('sb_secret_')) {
      return unavailable();
    }
    const root = `https://${ref}.supabase.co`;
    try {
      const auth = await request(`${root}/auth/v1/user`, {
        headers: { apikey: publishable, Authorization: authorization },
        redirect: 'manual', signal: AbortSignal.timeout(6000),
      });
      if (auth.status === 401 || auth.status === 403) {
        return c.json({ error: 'sign_in_required' }, 401);
      }
      if (!auth.ok) return unavailable();
      const user = await auth.json();
      if (!hasSocialIdentity(user)) return c.json({ error: 'social_identity_required' }, 403);

      const membership = await request(`${root}/rest/v1/rpc/drosy_membership`, {
        method: 'POST',
        headers: { apikey: secret, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_user_id: user.id, p_enroll: enroll }),
        redirect: 'manual', signal: AbortSignal.timeout(6000),
      });
      if (!membership.ok) return unavailable();
      const active = await membership.json();
      if (active === false) return c.json({ error: 'membership_inactive' }, 403);
      if (active !== true) return unavailable();
      return c.json({ app_id: 'drosy', user_id: user.id, status: 'active' });
    } catch {
      return unavailable();
    }
  });
  return router;
}
