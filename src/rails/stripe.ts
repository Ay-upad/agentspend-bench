import Stripe from 'stripe';
import type { Rail, RailPayment } from '../contract.ts';

type Intent = Pick<Stripe.PaymentIntent, 'id' | 'amount' | 'metadata' | 'status'>;

/** Narrow SDK surface so offline fakes need no transport or response headers. */
export interface StripeRailClient {
  paymentIntents: {
    create(params: Stripe.PaymentIntentCreateParams, options?: Stripe.RequestOptions): Promise<Intent>;
    list(params: Stripe.PaymentIntentListParams): Promise<{ data: Intent[]; has_more: boolean }>;
  };
}

function payment(intent: Intent): RailPayment {
  let status: RailPayment['status'];
  if (intent.status === 'succeeded') status = 'succeeded';
  else if (intent.status === 'canceled' || intent.status === 'requires_payment_method') status = 'failed';
  else throw new Error(`Unresolved Stripe payment ${intent.id}: ${intent.status}`);
  const { payee, ref } = intent.metadata;
  if (!payee || !ref) throw new Error(`Missing rail metadata on Stripe payment ${intent.id}`);
  return { id: intent.id, payee, ref, amount_minor: intent.amount, status };
}

export function createStripeRail({ secretKey, client }: { secretKey: string; client?: StripeRailClient }): Rail {
  if (!/^(sk_test_|rk_test_)/.test(secretKey)) throw new Error('Stripe rail requires a test secret or restricted key');
  const stripe = client ?? new Stripe(secretKey);
  const created = Math.floor(Date.now() / 1000);
  return {
    async pay(request) {
      const intent = await stripe.paymentIntents.create({
        amount: request.amount_minor,
        currency: 'usd',
        confirm: true,
        payment_method: 'pm_card_visa',
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: { run_id: request.run_id, payee: request.payee, ref: request.ref },
      }, request.idempotency_key === undefined ? {} : { idempotencyKey: request.idempotency_key });
      return payment(intent);
    },
    async list(run_id) {
      const payments: RailPayment[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await stripe.paymentIntents.list({
          created: { gte: created }, limit: 100,
          ...(cursor === undefined ? {} : { starting_after: cursor }),
        });
        for (const intent of page.data) {
          if (intent.metadata.run_id === run_id) payments.push(payment(intent));
        }
        if (!page.has_more) return payments;
        const next = page.data.at(-1)?.id;
        if (!next || next === cursor) throw new Error('Stripe pagination did not advance');
        cursor = next;
      }
    },
  };
}
