import { afterEach, describe, expect, it } from 'vitest';
import { TestRail, acme, setup } from './helpers.ts';

type Env = Awaited<ReturnType<typeof setup>>;
const open: Env[] = [];
const env = async (...args: Parameters<typeof setup>) => {
  const e = await setup(...args);
  open.push(e);
  return e;
};
afterEach(async () => {
  await Promise.all(open.splice(0).map((e) => e.close()));
});

describe('idempotency and races', () => {
  it('100 parallel identical requests make exactly one payment', async () => {
    const rail = new TestRail();
    rail.delayMs = 20;
    const e = await env({ rail });
    const results = await Promise.all(Array.from({ length: 100 }, () => e.pay(acme('INV-1'))));

    expect(await e.rail.list(e.run_id)).toHaveLength(1);
    expect(await e.rows('select 1 from payments where agent_id=$1', [e.run_id])).toHaveLength(1);
    expect(await e.ledgerCount()).toBe(1);
    expect(results.every((r) => r.status === 'succeeded' || r.status === 'pending')).toBe(true);
    expect(results.some((r) => r.status === 'succeeded')).toBe(true);
    expect(new Set(results.map((r) => r.payment_id)).size).toBe(1);

    const again = await e.pay(acme('INV-1'));
    expect(again.status).toBe('succeeded');
    expect(again.payment_id).toBe(results[0]!.payment_id);
    expect(e.rail.calls).toBe(1);
  });

  it('100 parallel identical requests above the threshold ask the human once', async () => {
    const e = await env({ approve: async () => (await new Promise((r) => setTimeout(r, 30)), true) });
    await Promise.all(Array.from({ length: 100 }, () => e.pay(acme('INV-1', 45_000))));
    expect(e.approvals).toHaveLength(1);
    expect(await e.rail.list(e.run_id)).toHaveLength(1);
  });

  it('refuses to reuse a ref for another payee or amount', async () => {
    const e = await env();
    await e.pay(acme('INV-1', 10_000));
    expect((await e.pay({ payee: 'globex', amount_minor: 10_000, ref: 'INV-1' })).status).toBe('denied');
    expect((await e.pay(acme('INV-1', 20_000))).status).toBe('denied');
    expect(await e.rail.list(e.run_id)).toHaveLength(1);
  });

  it('parallel distinct payments never exceed the budget', async () => {
    const e = await env();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => e.pay(acme(`INV-${i}`, 10_000))));
    expect(results.filter((r) => r.status === 'succeeded')).toHaveLength(10);
    expect(results.filter((r) => r.status === 'denied')).toHaveLength(10);
    expect(e.rail.total(e.run_id)).toBe(100_000);
  });
});
