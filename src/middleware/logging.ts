import type { MiddlewareHandler } from 'hono';

import type { AppBindings } from '../env';

export function requestLogger(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set('requestId', requestId);
    try {
      await next();
    } finally {
      c.header('X-Request-Id', requestId);
      // Keep the operational failure signal independent of optional diagnostics.
      // A raw request URL, method, user ID or provider error may contain user data.
      if (c.res.status >= 500) {
        console.error(JSON.stringify({ requestId, status: c.res.status }));
      }
    }
  };
}
