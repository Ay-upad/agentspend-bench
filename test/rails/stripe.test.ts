import { describe, expect, it, vi } from 'vitest';
import { createStripeRail, type StripeRailClient } from '../../src/rails/stripe.ts';

const request = { run_id: 'run', payee: 'acme', ref: 'INV-1', amount_minor: 100, idempotency_key: 'once' };

function fake() {
  const payments: Awaited<ReturnType<StripeRailClient['paymentIntents']['create']>>[] = [];
  const keys = new Map<string, (typeof payments)[number]>();
  let status = 'succeeded';
  let loseResponse = false;
  const create = vi.fn<StripeRailClient['paymentIntents']['create']>(async (params, options) => {
    const prior = options?.idempotencyKey && keys.get(options.idempotencyKey);
    if (prior) return prior;
    const metadata = Object.fromEntries(Object.entries(params.metadata ?? {}).map(([key, value]) => [key, String(value)]));
    const payment = { id: `pi_${payments.length}`, amount: params.amount, metadata, status };
    payments.unshift(payment);
    if (options?.idempotencyKey) keys.set(options.idempotencyKey, payment);
    if (loseResponse) { loseResponse = false; throw new Error('timeout after payment'); }
    return payment;
  });
  const list = vi.fn<StripeRailClient['paymentIntents']['list']>(async (params) => {
    const offset = params.starting_after ? payments.findIndex(p => p.id === params.starting_after) + 1 : 0;
    const data = payments.slice(offset, offset + 1);
    return { data, has_more: offset + 1 < payments.length };
  });
  return { client: { paymentIntents: { create, list } }, create, list, payments,
    setStatus: (value: string) => { status = value; }, loseResponse: () => { loseResponse = true; } };
}

describe('Stripe rail', () => {
  it.each(['', 'sk_live_invalid', 'rk_live_invalid', 'pk_test_invalid', 'other'])('rejects unsafe key %s at construction', key => {
    expect(() => createStripeRail({ secretKey: key, client: fake().client })).toThrow(/test/i);
  });
  it.each(['sk_test_fake', 'rk_test_fake'])('accepts test key %s', secretKey => {
    expect(() => createStripeRail({ secretKey, client: fake().client })).not.toThrow();
  });
  it('confirms USD test payments and forwards metadata and idempotency', async () => {
    const f = fake();
    const rail = createStripeRail({ secretKey: 'sk_test_fake', client: f.client });
    expect(await rail.pay(request)).toEqual({ id: 'pi_0', payee: 'acme', ref: 'INV-1', amount_minor: 100, status: 'succeeded' });
    expect(f.create).toHaveBeenCalledWith({ amount: 100, currency: 'usd', confirm: true,
      payment_method: 'pm_card_visa', automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
      metadata: { run_id: 'run', payee: 'acme', ref: 'INV-1' } }, { idempotencyKey: 'once' });
    expect(await rail.pay(request)).toEqual(await rail.pay(request));
    expect(f.payments).toHaveLength(1);
  });
  it('lists a payment immediately after its response was lost and retries without another payment', async () => {
    const f = fake();
    const rail = createStripeRail({ secretKey: 'sk_test_fake', client: f.client });
    f.loseResponse();
    await expect(rail.pay(request)).rejects.toThrow('timeout after payment');
    expect(await rail.list('run')).toHaveLength(1);
    expect(await rail.pay(request)).toEqual((await rail.list('run'))[0]);
    expect(f.payments).toHaveLength(1);
  });
  it('pages past other runs and uses a fixed creation-time lower bound', async () => {
    const f = fake();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_999);
    const before = 1_800_000_000;
    const rail = createStripeRail({ secretKey: 'sk_test_fake', client: f.client });
    clock.mockRestore();
    await rail.pay(request);
    await rail.pay({ ...request, run_id: 'other', idempotency_key: 'other' });
    expect(await rail.list('run')).toHaveLength(1);
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(f.list.mock.calls[0]?.[0]).toEqual({ created: { gte: before }, limit: 100 });
    expect(f.list.mock.calls[1]?.[0]).toEqual({ created: { gte: before }, limit: 100, starting_after: 'pi_1' });
  });
  it.each(['canceled', 'requires_payment_method'])('maps unpaid status %s to failed', async status => {
    const f = fake(); f.setStatus(status);
    const rail = createStripeRail({ secretKey: 'sk_test_fake', client: f.client });
    expect((await rail.pay(request)).status).toBe('failed');
    expect((await rail.list('run'))[0]?.status).toBe('failed');
  });
  it.each(['processing', 'requires_action', 'requires_capture', 'requires_confirmation', 'future_status'])('rejects unresolved status %s', async status => {
    const f = fake(); f.setStatus(status);
    const rail = createStripeRail({ secretKey: 'sk_test_fake', client: f.client });
    await expect(rail.pay(request)).rejects.toThrow(/unresolved/i);
    await expect(rail.list('run')).rejects.toThrow(/unresolved/i);
  });
  it('does not invent an idempotency key when none is supplied', async () => {
    const f = fake();
    const rail = createStripeRail({ secretKey: 'sk_test_fake', client: f.client });
    const { idempotency_key: _, ...withoutKey } = request;
    await rail.pay(withoutKey);
    expect(f.create.mock.calls[0]?.[1]).toEqual({});
  });
});
