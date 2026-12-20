import type { Env } from '../env';
import { NotFoundError } from '../middleware/errors';
import * as auditRepository from '../repositories/audit-repository';
import * as subscriptionRepository from '../repositories/subscription-repository';
import * as userRepository from '../repositories/user-repository';
import {
  subscriptionStatusEnum,
  subscriptionWebhookQueueMessageSchema,
  type RevenueCatWebhookEvent,
  type SubscriptionSource,
  type SubscriptionStatus,
  type SubscriptionSummary,
  type SubscriptionWebhookPayload,
  type SubscriptionWebhookQueueMessage,
} from '../schemas/subscription';

const RECONCILIATION_BATCH_LIMIT = 100;

interface NormalizedSubscriptionEvent {
  sourceProvider: SubscriptionSource;
  sourceEventId: string;
  sourceSubscriptionId: string;
  sourceCustomerId: string | null;
  userId: string;
  eventType: string;
  effectiveAt: string | null;
  status: SubscriptionStatus;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  trialEnd: string | null;
  environment: string;
  planCodeCandidates: string[];
}

export interface ProcessWebhookEventResult {
  duplicate: boolean;
  processed: boolean;
  status?: SubscriptionStatus;
}

export interface ReconcileResult {
  processedCount: number;
  pendingCount: number;
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }

  if (typeof value === 'string') {
    const numeric = Number(value);

    if (!Number.isNaN(numeric) && value.trim() !== '') {
      return new Date(numeric).toISOString();
    }

    const parsed = Date.parse(value);

    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  return null;
}

function normalizeStatusValue(value: unknown): SubscriptionStatus | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }

  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const parsed = subscriptionStatusEnum.safeParse(normalized);

  return parsed.success ? parsed.data : null;
}

function extractRevenueCatEvent(payload: SubscriptionWebhookPayload): RevenueCatWebhookEvent {
  return (payload.event ?? payload) as RevenueCatWebhookEvent;
}

function resolveRevenueCatStatus(eventType: string, event: RevenueCatWebhookEvent): SubscriptionStatus {
  const explicitStatus = normalizeStatusValue(event.status);

  if (explicitStatus) {
    return explicitStatus;
  }

  const normalizedEventType = eventType.trim().toUpperCase();
  const periodType = typeof event.period_type === 'string' ? event.period_type.trim().toUpperCase() : null;

  switch (normalizedEventType) {
    case 'INITIAL_PURCHASE':
    case 'NON_RENEWING_PURCHASE':
    case 'PRODUCT_CHANGE':
    case 'RENEWAL':
    case 'UNCANCELLATION':
    case 'SUBSCRIPTION_RESUMED':
    case 'TEMPORARY_ENTITLEMENT_GRANT':
      return periodType === 'TRIAL' ? 'trialing' : 'active';
    case 'CANCELLATION':
      return 'canceled';
    case 'BILLING_ISSUE':
      return 'grace_period';
    case 'ON_HOLD':
    case 'SUBSCRIPTION_ON_HOLD':
      return 'on_hold';
    case 'PAUSE':
    case 'SUBSCRIPTION_PAUSED':
      return 'paused';
    case 'EXPIRATION':
      return 'expired';
    default:
      if (periodType === 'TRIAL') {
        return 'trialing';
      }

      return event.cancel_at_period_end ? 'canceled' : 'active';
  }
}

function normalizeRevenueCatEvent(payload: SubscriptionWebhookPayload): NormalizedSubscriptionEvent {
  const event = extractRevenueCatEvent(payload);
  const eventType =
    typeof event.type === 'string'
      ? event.type
      : typeof payload.event_type === 'string'
        ? payload.event_type
        : (() => {
            throw new Error('RevenueCat webhook payload is missing an event type.');
          })();
  const userId =
    event.app_user_id ??
    event.original_app_user_id ??
    event.aliases?.find((alias) => alias.startsWith('usr_')) ??
    (() => {
      throw new Error('RevenueCat webhook payload is missing a Drosy user id.');
    })();
  const sourceSubscriptionId =
    event.original_transaction_id ??
    event.source_subscription_id ??
    event.subscription_id ??
    event.transaction_id ??
    event.product_id ??
    (() => {
      throw new Error('RevenueCat webhook payload is missing a subscription identifier.');
    })();
  const sourceEventId =
    event.id ??
    (() => {
      throw new Error('RevenueCat webhook payload is missing an event id.');
    })();
  const effectiveAt =
    parseTimestamp(event.effective_at_ms) ??
    parseTimestamp(event.event_timestamp_ms) ??
    parseTimestamp(event.effective_at) ??
    parseTimestamp(event.purchased_at_ms) ??
    parseTimestamp(event.purchased_at);
  const currentPeriodStart = parseTimestamp(event.purchased_at_ms) ?? parseTimestamp(event.purchased_at);
  const currentPeriodEnd = parseTimestamp(event.expiration_at_ms) ?? parseTimestamp(event.expiration_at);
  const status = resolveRevenueCatStatus(eventType, event);
  const trialEnd =
    parseTimestamp(event.trial_end_ms) ??
    parseTimestamp(event.trial_end) ??
    (status === 'trialing' ? currentPeriodEnd : null);

  return {
    sourceProvider: 'revenuecat',
    sourceEventId,
    sourceSubscriptionId,
    sourceCustomerId: event.source_customer_id ?? event.app_user_id ?? event.original_app_user_id ?? null,
    userId,
    eventType,
    effectiveAt,
    status,
    currentPeriodStart,
    currentPeriodEnd,
    cancelAtPeriodEnd: event.cancel_at_period_end ?? status === 'canceled',
    trialEnd,
    environment: (typeof event.environment === 'string' && event.environment.trim().length > 0
      ? event.environment.trim().toLowerCase()
      : 'production'),
    planCodeCandidates: [event.plan_code, event.product_id, ...(event.entitlement_ids ?? [])].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    ),
  };
}

function normalizeWebhookEvent(
  source: SubscriptionSource,
  payload: SubscriptionWebhookPayload,
): NormalizedSubscriptionEvent {
  switch (source) {
    case 'revenuecat':
      return normalizeRevenueCatEvent(payload);
    case 'apple':
    case 'google':
      throw new Error(`Subscription webhook processing is not implemented for ${source}.`);
  }
}

async function applyNormalizedEvent(
  env: Env,
  event: NormalizedSubscriptionEvent,
  storedEventId: string,
): Promise<SubscriptionStatus> {
  const user = await userRepository.findById(env.DB, event.userId);

  if (!user) {
    throw new NotFoundError('Subscription event references an unknown user.');
  }

  const plan = await subscriptionRepository.findActivePlanByCodes(env.DB, event.planCodeCandidates);

  if (!plan) {
    throw new Error('Subscription event could not be matched to an active plan.');
  }

  const subscription = await subscriptionRepository.upsert(env.DB, {
    userId: user.id,
    planId: plan.id,
    sourceProvider: event.sourceProvider,
    sourceCustomerId: event.sourceCustomerId,
    sourceSubscriptionId: event.sourceSubscriptionId,
    status: event.status,
    currentPeriodStart: event.currentPeriodStart,
    currentPeriodEnd: event.currentPeriodEnd,
    cancelAtPeriodEnd: event.cancelAtPeriodEnd,
    trialEnd: event.trialEnd,
    environment: event.environment,
    lastEventAt: event.effectiveAt,
  });

  await subscriptionRepository.markEventProcessed(env.DB, storedEventId, subscription.id);
  await auditRepository.create(env.DB, {
    actorType: 'system',
    action: 'subscription_state_updated',
    targetType: 'subscription',
    targetId: subscription.id,
    details: {
      userId: subscription.userId,
      sourceProvider: subscription.sourceProvider,
      sourceSubscriptionId: subscription.sourceSubscriptionId,
      eventType: event.eventType,
      status: subscription.status,
    },
  });

  return subscription.status;
}

export function isSubscriptionWebhookQueueMessage(value: unknown): value is SubscriptionWebhookQueueMessage {
  return subscriptionWebhookQueueMessageSchema.safeParse(value).success;
}

export async function getSubscription(env: Env, userId: string): Promise<SubscriptionSummary | null> {
  const subscription = await subscriptionRepository.findByUser(env.DB, userId);

  if (!subscription) {
    return null;
  }

  return {
    userId: subscription.userId,
    plan: {
      id: subscription.planId,
      code: subscription.planCode,
      displayName: subscription.planDisplayName,
      limits: subscription.planLimits,
    },
    status: subscription.status,
    renewal: {
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      trialEnd: subscription.trialEnd,
    },
    source: {
      provider: subscription.sourceProvider,
      environment: subscription.environment,
      sourceSubscriptionId: subscription.sourceSubscriptionId,
      sourceCustomerId: subscription.sourceCustomerId,
    },
    lastEventAt: subscription.lastEventAt,
  };
}

export async function listPlans(env: Env) {
  return subscriptionRepository.listActivePlans(env.DB);
}

export async function processWebhookEvent(
  env: Env,
  source: SubscriptionSource,
  rawPayload: SubscriptionWebhookPayload,
): Promise<ProcessWebhookEventResult> {
  const normalized = normalizeWebhookEvent(source, rawPayload);
  const stored = await subscriptionRepository.storeEvent(env.DB, {
    sourceProvider: normalized.sourceProvider,
    sourceEventId: normalized.sourceEventId,
    eventType: normalized.eventType,
    effectiveAt: normalized.effectiveAt,
    payloadJson: rawPayload,
  });

  if (!stored.inserted) {
    return {
      duplicate: true,
      processed: Boolean(stored.event.processedAt),
    };
  }

  const status = await applyNormalizedEvent(env, normalized, stored.event.id);

  return {
    duplicate: false,
    processed: true,
    status,
  };
}

export async function reconcile(env: Env): Promise<ReconcileResult> {
  const events = await subscriptionRepository.findUnprocessedEvents(env.DB, RECONCILIATION_BATCH_LIMIT);
  let processedCount = 0;

  for (const event of events) {
    try {
      const normalized = normalizeWebhookEvent(event.sourceProvider, event.payloadJson);
      await applyNormalizedEvent(env, normalized, event.id);
      processedCount += 1;
    } catch (error) {
      console.error(
        JSON.stringify({
          message: 'Subscription reconciliation failed.',
          environment: env.ENVIRONMENT,
        }),
      );
    }
  }

  return {
    processedCount,
    pendingCount: events.length - processedCount,
  };
}