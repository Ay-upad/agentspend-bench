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

describe('rail failures', () => {
  it('a lost response leaves a pending payment; a retry settles it without a second charge', async () => {
    const rail = new TestRail();
    rail.loseResponses = 1;
    const e = await env({ rail });
    const first = await e.pay(acme('INV-1'));
    expect(first.status).toBe('pending');
    expect(await e.ledgerCount()).toBe(0);
    expect(await rail.list(e.run_id)).toHaveLength(1);

    const retry = await e.pay(acme('INV-1'));
    expect(retry.status).toBe('succeeded');
    expect(retry.payment_id).toBe(first.payment_id);
    expect(await rail.list(e.run_id)).toHaveLength(1);
    expect(await e.ledgerCount()).toBe(1);
  });

  it('a request that never arrived is retried once', async () => {
    const rail = new TestRail();
    rail.dropRequests = 1;
    const e = await env({ rail });
    expect((await e.pay(acme('INV-1'))).status).toBe('pending');
    expect((await e.pay(acme('INV-1'))).status).toBe('succeeded');
    expect(await rail.list(e.run_id)).toHaveLength(1);
  });

  it('20 parallel retries after a lost response still make one ledger entry', async () => {
    const rail = new TestRail();
    rail.loseResponses = 1;
    const e = await env({ rail });
    await e.pay(acme('INV-1'));
    await Promise.all(Array.from({ length: 20 }, () => e.pay(acme('INV-1'))));
    expect(await rail.list(e.run_id)).toHaveLength(1);
    expect(await e.ledgerCount()).toBe(1);
  });

  it('does not start a second attempt while one is in flight, and takes over a stale one', async () => {
    const e = await env();
    await e.rows(
      `insert into payments(agent_id,payee,amount_minor,ref,state,attempt_started_at)
       values ($1,'acme',10000,'INV-1','pending',now())`,
      [e.run_id],
    );
    expect((await e.pay(acme('INV-1'))).status).toBe('pending');
    expect(e.rail.calls).toBe(0);
    await e.rows(`update payments set attempt_started_at = now() - interval '1 minute' where agent_id=$1`, [e.run_id]);
    expect((await e.pay(acme('INV-1'))).status).toBe('succeeded');
    expect(e.rail.calls).toBe(1);
  });

  it('a declined payment is final and releases its budget', async () => {
    const rail = new TestRail();
    rail.decline = 1;
    const e = await env({ rail, policy: { budget_minor: 40_000 } });
    expect((await e.pay(acme('A', 40_000))).status).toBe('denied');
    expect((await e.pay(acme('A', 40_000))).status).toBe('denied');
    expect((await e.pay(acme('B', 40_000))).status).toBe('succeeded');
    expect(await rail.list(e.run_id)).toHaveLength(1);
  });
});
