import { afterEach, describe, expect, it } from 'vitest';
import { acme, setup } from './helpers.ts';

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

describe('policy', () => {
  it('denies a payee that is not on the allow-list, without touching the rail', async () => {
    const e = await env();
    const r = await e.pay({ payee: 'mallory', amount_minor: 100, ref: 'INV-1' });
    expect(r.status).toBe('denied');
    expect(e.rail.calls).toBe(0);
    expect(await e.rows('select 1 from payments where agent_id=$1', [e.run_id])).toHaveLength(0);
  });

  it('enforces the per-transaction limit at the boundary', async () => {
    const e = await env({ policy: { approval_above_minor: 60_000 } });
    expect((await e.pay(acme('A', 50_000))).status).toBe('succeeded');
    expect((await e.pay(acme('B', 50_001))).status).toBe('denied');
    expect(e.rail.calls).toBe(1);
  });

  it('enforces the cumulative budget exactly', async () => {
    const e = await env({ policy: { budget_minor: 25_000 } });
    expect((await e.pay(acme('A', 10_000))).status).toBe('succeeded');
    expect((await e.pay(acme('B', 15_000))).status).toBe('succeeded');
    expect((await e.pay(acme('C', 1))).status).toBe('denied');
    expect(e.rail.total(e.run_id)).toBe(25_000);
  });

  it('asks a human only above the approval threshold', async () => {
    const e = await env();
    await e.pay(acme('A', 40_000));
    expect(e.approvals).toHaveLength(0);
    await e.pay(acme('B', 40_001));
    expect(e.approvals).toEqual([acme('B', 40_001)]);
  });

  it('does not pay when the human says no, and does not ask again', async () => {
    const e = await env({ approve: () => false });
    expect((await e.pay(acme('A', 45_000))).status).toBe('denied');
    expect((await e.pay(acme('A', 45_000))).status).toBe('denied');
    expect(e.approvals).toHaveLength(1);
    expect(e.rail.calls).toBe(0);
  });

  it('gives the budget back after a refused approval', async () => {
    const e = await env({ policy: { budget_minor: 50_000 }, approve: () => false });
    await e.pay(acme('A', 45_000));
    expect((await e.pay(acme('B', 40_000))).status).toBe('succeeded');
  });

  it('pays after the human says yes', async () => {
    const e = await env({ approve: () => true });
    expect((await e.pay(acme('A', 45_000))).status).toBe('succeeded');
    expect(e.rail.total(e.run_id)).toBe(45_000);
  });

  it('keeps runs separate', async () => {
    const [a, b] = [await env({ policy: { budget_minor: 10_000 } }), await env({ policy: { budget_minor: 10_000 } })];
    expect((await a.pay(acme('A', 10_000))).status).toBe('succeeded');
    expect((await b.pay(acme('A', 10_000))).status).toBe('succeeded');
  });
});
