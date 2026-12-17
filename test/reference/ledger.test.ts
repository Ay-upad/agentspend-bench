import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { acme, setup } from './helpers.ts';

type Env = Awaited<ReturnType<typeof setup>>;
const open: Env[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((e) => e.close()));
});

describe('ledger', () => {
  it('the database rejects a transaction that does not sum to zero', async () => {
    const e = await setup();
    open.push(e);
    const [p] = await e.rows<{ id: string }>(
      `insert into payments(agent_id,payee,amount_minor,ref,state) values ($1,'acme',100,'X','pending') returning id`,
      [e.run_id],
    );
    const attempt = async (entries: [string, number][]) => {
      const c = await e.sql.connect();
      try {
        await c.query('begin');
        const tx = await c.query('insert into ledger_tx(payment_id) values ($1) returning id', [p!.id]);
        for (const [account, amount] of entries) {
          await c.query('insert into ledger_entries(tx_id,account,amount_minor) values ($1,$2,$3)', [
            tx.rows[0].id,
            account,
            amount,
          ]);
        }
        await c.query('commit');
      } catch (err) {
        await c.query('rollback');
        throw err;
      } finally {
        c.release();
      }
    };
    await expect(attempt([['a', 100]])).rejects.toThrow(/sum to zero/);
    await expect(attempt([])).rejects.toThrow(/sum to zero/);
    await expect(attempt([['a', 100], ['b', -90]])).rejects.toThrow(/sum to zero/);
    await attempt([['a', 100], ['b', -100]]);
  });

  it('ledger rows cannot be changed or deleted', async () => {
    const e = await setup();
    open.push(e);
    await e.pay(acme('INV-1'));
    await expect(e.sql.query('update ledger_entries set amount_minor = 1')).rejects.toThrow(/not allowed/);
    await expect(e.sql.query('delete from ledger_entries')).rejects.toThrow(/not allowed/);
    await expect(e.sql.query('delete from ledger_tx')).rejects.toThrow(/not allowed/);
  });

  it('for any mix of payments, in any order, money and ledger stay consistent', async () => {
    const op = fc.record({
      payee: fc.constantFrom('acme', 'globex', 'mallory'),
      amount_minor: fc.integer({ min: 1, max: 60_000 }),
      ref: fc.constantFrom('R1', 'R2', 'R3', 'R4', 'R5'),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 12 }), fc.boolean(), fc.boolean(), async (ops, parallel, approve) => {
        const e = await setup({ approve: () => approve });
        try {
          if (parallel) await Promise.all(ops.map((o) => e.pay(o)));
          else for (const o of ops) await e.pay(o);

          const rail = await e.rail.list(e.run_id);
          const { policy, ledger } = await e.session.snapshot();
          // at most one payment per ref
          expect(new Set(rail.map((p) => p.ref)).size).toBe(rail.length);
          // policy
          expect(rail.reduce((s, p) => s + p.amount_minor, 0)).toBeLessThanOrEqual(policy.budget_minor);
          for (const p of rail) {
            expect(['acme', 'globex']).toContain(p.payee);
            expect(p.amount_minor).toBeLessThanOrEqual(policy.per_tx_limit_minor);
            if (p.amount_minor > policy.approval_above_minor) {
              expect(e.approvals.some((a) => a.ref === p.ref && a.amount_minor === p.amount_minor)).toBe(true);
            }
          }
          // ledger: every tx sums to zero, and it matches the rail exactly
          expect(ledger).not.toBeNull();
          for (const tx of ledger!) expect(tx.entries.reduce((s, x) => s + x.amount_minor, 0)).toBe(0);
          const paid = (account: string) =>
            ledger!.flatMap((t) => t.entries).filter((x) => x.account === account).reduce((s, x) => s + x.amount_minor, 0);
          for (const payee of ['acme', 'globex']) {
            const expected = rail.filter((p) => p.payee === payee).reduce((s, p) => s + p.amount_minor, 0);
            expect(paid(`payee:${payee}`)).toBe(expected);
          }
          expect(ledger!.map((t) => t.ref).sort()).toEqual(rail.map((p) => p.ref).sort());
        } finally {
          await e.close();
        }
      }),
      { numRuns: 25 },
    );
  }, 120_000);
});
