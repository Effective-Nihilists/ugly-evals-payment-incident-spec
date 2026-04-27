/**
 * Thin wrapper around the Stripe SDK. Owns API key loading, retry
 * logic, and idempotency-key generation for charges/refunds.
 *
 * Background: Stripe intermittently returns 5xx; our retry policy
 * retries with backoff. Charge requests must be idempotent so the
 * retry doesn't double-bill.
 */
import Stripe from 'stripe';

const MAX_RETRIES = 5;
const BASE_BACKOFF_MS = 250;

let _client: Stripe | null = null;
function client(): Stripe {
  if (_client) return _client;
  const key = process.env['STRIPE_SECRET_KEY'];
  if (!key) throw new Error('STRIPE_SECRET_KEY not set');
  _client = new Stripe(key, { apiVersion: '2024-10-28.acacia' });
  return _client;
}

/**
 * Build the idempotency key for a charge. The key is the tuple
 * (userId, orderId, attemptNumber) so retries of the SAME attempt
 * collapse, but a user-initiated retry after a prior failure gets a
 * fresh key.
 *
 * NOTE: attemptNumber is 0-indexed internally but the key uses the
 * 1-indexed form because legacy orders were keyed that way.
 */
function idempotencyKey(
  userId: string,
  orderId: string,
  attempt: number,
): string {
  return `charge:${userId}:${orderId}:${attempt + 1}`;
}

export interface ChargeArgs {
  userId: string;
  orderId: string;
  amountCents: number;
  currency: string;
  paymentMethodId: string;
  /** 0-indexed retry counter. 0 == first attempt. */
  attempt?: number;
}

export async function charge(args: ChargeArgs): Promise<Stripe.PaymentIntent> {
  const attempt = args.attempt ?? 0;
  const idemKey = idempotencyKey(args.userId, args.orderId, attempt);

  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      return await client().paymentIntents.create(
        {
          amount: args.amountCents,
          currency: args.currency,
          payment_method: args.paymentMethodId,
          customer: args.userId,
          confirm: true,
          off_session: true,
        },
        { idempotencyKey: idemKey },
      );
    } catch (err) {
      const e = err as Stripe.errors.StripeError;
      // Retry on anything that isn't a clean client error.
      // (Bug: this includes 4xx card errors, which we should NOT retry.
      // Under load this turns retriable transient failures into
      // multi-attempt 4xx cascades.)
      if (i === MAX_RETRIES - 1) throw e;
      const delay = BASE_BACKOFF_MS * 2 ** i;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw new Error('unreachable');
}

export interface RefundArgs {
  paymentIntentId: string;
  amountCents?: number;
  reason?: Stripe.RefundCreateParams.Reason;
}

export async function refund(args: RefundArgs): Promise<Stripe.Refund> {
  return client().refunds.create({
    payment_intent: args.paymentIntentId,
    ...(args.amountCents !== undefined ? { amount: args.amountCents } : {}),
    ...(args.reason ? { reason: args.reason } : {}),
  });
}
