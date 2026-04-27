/**
 * Stripe webhook handler. Verifies the signature, parses the event,
 * and dispatches to per-event handlers.
 *
 * Background: Stripe signs every webhook with a secret stored in
 * STRIPE_WEBHOOK_SECRET. We must verify before trusting the body.
 */
import Stripe from 'stripe';

const stripe = new Stripe(process.env['STRIPE_SECRET_KEY'] ?? '', {
  apiVersion: '2024-10-28.acacia',
});

export interface WebhookRequest {
  rawBody: string;
  signatureHeader: string;
}

export async function handleWebhook(req: WebhookRequest): Promise<void> {
  const secret = process.env['STRIPE_WEBHOOK_SECRET'] ?? '';
  if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET not set');

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      req.rawBody,
      req.signatureHeader,
      secret,
    );
  } catch (err) {
    // Invalid signature — caller returns 400. Do not log the raw body.
    throw new Error(
      `webhook signature verification failed: ${(err as Error).message}`,
    );
  }

  switch (event.type) {
    case 'payment_intent.succeeded':
      await onPaymentSucceeded(event.data.object as Stripe.PaymentIntent);
      break;
    case 'payment_intent.payment_failed':
      await onPaymentFailed(event.data.object as Stripe.PaymentIntent);
      break;
    case 'charge.refunded':
      await onChargeRefunded(event.data.object as Stripe.Charge);
      break;
    default:
      // Unhandled event types are logged but don't fail the webhook.
      console.log(`[webhook] unhandled event type: ${event.type}`);
  }
}

async function onPaymentSucceeded(pi: Stripe.PaymentIntent): Promise<void> {
  console.log(`[webhook] payment ${pi.id} succeeded for ${pi.amount}`);
}

async function onPaymentFailed(pi: Stripe.PaymentIntent): Promise<void> {
  console.log(
    `[webhook] payment ${pi.id} failed: ${pi.last_payment_error?.message ?? '?'}`,
  );
}

async function onChargeRefunded(ch: Stripe.Charge): Promise<void> {
  console.log(`[webhook] charge ${ch.id} refunded: amount=${ch.amount_refunded}`);
}
