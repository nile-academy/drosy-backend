import { Hono } from 'hono';

import type { AppBindings, Env } from './env';
import { createRequireAdminSupabase } from './middleware/auth';
import type { TokenVerifier } from './middleware/auth';
import { corsPolicy } from './middleware/cors';
import { handleError, handleNotFound } from './middleware/errors';
import { requestLogger } from './middleware/logging';
import adminConfigRoutes from './routes/admin/config';
import { createAuthRoutes } from './routes/auth';
import configRoutes from './routes/config';
import { createMembershipRoutes } from './routes/membership';
import diagnosticsRoutes, { expireDiagnostics } from './routes/diagnostics';
import devicesRoutes from './routes/devices';
import healthRoutes from './routes/health';
import { createMeRoutes } from './routes/me';
import subscriptionsRoutes from './routes/subscriptions';
import webhooksRoutes from './routes/webhooks';
import type { OAuthProviderRegistry } from './services/providers';
import * as subscriptionService from './services/subscription-service';

interface CreateAppOptions {
  academyFetch?: typeof fetch;
  verifyAdminToken?: TokenVerifier;
  oauthProviders?: Partial<OAuthProviderRegistry>;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono<AppBindings>();
  const adminRoutes = new Hono<AppBindings>();

  app.use('*', requestLogger());
  app.use('*', corsPolicy());
  app.onError(handleError);
  app.notFound(handleNotFound);

  app.route('/', healthRoutes);
  app.route('/v2/apps/drosy', createMembershipRoutes(options.academyFetch));
  app.route('/v1/apps/drosy', diagnosticsRoutes);
  app.route('/v1/apps/drosy', configRoutes);
  app.route('/v1', configRoutes);
  app.route('/v1', subscriptionsRoutes);
  app.route('/v1/webhooks', webhooksRoutes);
  app.route('/v1/auth', createAuthRoutes({ oauthProviders: options.oauthProviders }));
  app.route('/v1/me', createMeRoutes({ oauthProviders: options.oauthProviders }));
  app.route('/v1/me/devices', devicesRoutes);

  adminRoutes.use('*', createRequireAdminSupabase({ verifyToken: options.verifyAdminToken }));
  adminRoutes.get('/healthz', (c) => {
    return c.json({
      status: 'ok',
      userId: c.get('userId') ?? null,
    });
  });
  adminRoutes.route('/config', adminConfigRoutes);

  app.route('/v1/admin', adminRoutes);

  return app;
}

const app = createApp();

const worker = {
  fetch: app.fetch,
  queue: async (batch, env) => {
    let processedCount = 0;
    let retriedCount = 0;

    for (const message of batch.messages) {
      try {
        if (!subscriptionService.isSubscriptionWebhookQueueMessage(message.body)) {
          console.error(
            JSON.stringify({
              message: 'Queue message body is invalid.',
              environment: env.ENVIRONMENT,
            }),
          );
          message.ack();
          continue;
        }

        await subscriptionService.processWebhookEvent(env, message.body.source, message.body.payload);
        message.ack();
        processedCount += 1;
      } catch (error) {
        retriedCount += 1;
        console.error(
          JSON.stringify({
            message: 'Queue consumer failed to process subscription webhook.',
            environment: env.ENVIRONMENT,
          }),
        );

        if ('retry' in message && typeof message.retry === 'function') {
          message.retry();
        }
      }
    }

    console.info(
      JSON.stringify({
        message: 'Queue consumer completed.',
        environment: env.ENVIRONMENT,
        messageCount: batch.messages.length,
        processedCount,
        retriedCount,
      }),
    );
  },
  scheduled: async (controller, env) => {
    const [reconciliation] = await Promise.all([
      subscriptionService.reconcile(env),
      expireDiagnostics(env),
    ]);

    console.info(
      JSON.stringify({
        message: 'Scheduled handler completed.',
        environment: env.ENVIRONMENT,
        cron: controller.cron,
        scheduledTime: new Date(controller.scheduledTime).toISOString(),
        processedCount: reconciliation.processedCount,
        pendingCount: reconciliation.pendingCount,
      }),
    );
  },
} satisfies ExportedHandler<Env>;

export { app };
export default worker;