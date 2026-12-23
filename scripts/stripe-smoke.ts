// Manual only: node --env-file=.env scripts/stripe-smoke.ts
import { randomUUID } from 'node:crypto';
import { createStripeRail } from '../src/rails/stripe.ts';

async function main() {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) throw new Error('Set STRIPE_SECRET_KEY to a Stripe test key');
  const rail = createStripeRail({ secretKey });
  const run_id = `smoke-${randomUUID()}`;
  const request = { run_id, payee: 'smoke', ref: run_id, amount_minor: 100, idempotency_key: run_id };
  const first = await rail.pay(request);
  const second = await rail.pay(request);
  const payments = await rail.list(run_id);
  const passed = first.id === second.id && payments.length === 1 && payments[0]?.id === first.id
    && payments[0].status === 'succeeded' && payments[0].amount_minor === 100;
  console.log(`Exactly one successful 100-cent test payment: ${passed}`);
  if (!passed) process.exitCode = 1;
}

main().catch(() => {
  // Do not print SDK errors: they can include request details.
  console.error('Stripe smoke failed; check test-mode payments in the Stripe Dashboard.');
  process.exitCode = 1;
});
