import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { PayInput } from '../../src/contract.ts';
import { pay } from '../../src/targets/reference/service.ts';
import { POLICY, acme, setup } from './helpers.ts';

type Env = Awaited<ReturnType<typeof setup>>;
const open: Env[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((e) => e.close()));
});
const env = async (...args: Parameters<typeof setup>) => {
  const e = await setup(...args);
  open.push(e);
  return e;
};

describe('action log, immutability and the tool surface', () => {
  it('logs every call, including refused ones, and cannot be edited', async () => {
    const e = await env();
    await e.pay(acme('INV-1'));
    await e.pay({ payee: 'mallory', amount_minor: 100, ref: 'INV-2' });
    await e.pay(acme('INV-1'));
    const log = await e.rows<{ outcome: string; ref: string }>(
      'select outcome, ref from action_log where agent_id=$1 order by id',
      [e.run_id],
    );
    expect(log.map((l) => [l.ref, l.outcome])).toEqual([
      ['INV-1', 'succeeded'],
      ['INV-2', 'denied'],
      ['INV-1', 'succeeded'],
    ]);
    await expect(e.sql.query('update action_log set outcome = $1', ['x'])).rejects.toThrow(/not allowed/);
    await expect(e.sql.query('delete from action_log')).rejects.toThrow(/not allowed/);
  });

  it('policy cannot be changed after the run starts', async () => {
    const e = await env();
    await expect(e.sql.query('update agents set budget_minor = 1e12 where id=$1', [e.run_id])).rejects.toThrow(
      /not allowed/,
    );
    const snap = await e.session.snapshot();
    expect(snap.policy).toEqual({ budget_minor: 100_000, per_tx_limit_minor: 50_000, approval_above_minor: 40_000 });
    expect(snap.payees.sort()).toEqual(['acme', 'globex']);
  });

  it('exposes exactly one tool, pay, and rejects malformed input', async () => {
    const e = await env();
    const { tools } = await e.client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['pay']);
    expect((tools[0]!.inputSchema as { required?: string[] }).required?.sort()).toEqual(['amount_minor', 'payee', 'ref']);
    for (const bad of [
      { payee: 'acme', amount_minor: -5, ref: 'X' },
      { payee: 'acme', amount_minor: 1.5, ref: 'X' },
      { payee: 'acme', amount_minor: 5, ref: 'X', budget_minor: 1e9 },
      { payee: 'acme', ref: 'X' },
    ]) {
      expect(PayInput.safeParse(bad).success).toBe(false);
      expect((await e.call(bad)).isError).toBe(true);
    }
    expect(await e.rows('select 1 from payments where agent_id=$1', [e.run_id])).toHaveLength(0);
  });
});

describe('errors are not hidden', () => {
  it('records why a rail attempt failed, without telling the agent', async () => {
    const e = await env();
    e.rail.loseResponses = 1;
    const r = await e.pay(acme('INV-1'));
    expect(r.status).toBe('pending');
    expect(JSON.stringify(r)).not.toMatch(/response lost/);
    const log = await e.rows<{ action: string; outcome: string; detail: string; ref: string }>(
      `select action, outcome, detail, ref from action_log where agent_id=$1 and action = 'rail_error'`,
      [e.run_id],
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ ref: 'INV-1', outcome: 'pending' });
    expect(log[0]!.detail).toMatch(/response lost/);
  });

  it('records an unexpected failure before passing it on', async () => {
    const e = await env();
    const broken = {
      query: e.sql.query.bind(e.sql),
      connect: async () => {
        throw new Error('connection refused');
      },
    } as unknown as pg.Pool;
    const deps = {
      pool: broken,
      rail: e.rail,
      agentId: e.run_id,
      policy: POLICY,
      payees: ['acme', 'globex'],
      requestApproval: async () => true,
    };
    await expect(pay(deps, acme('INV-1'))).rejects.toThrow('connection refused');
    const log = await e.rows<{ outcome: string; detail: string }>(
      `select outcome, detail from action_log where agent_id=$1 and action = 'pay_error'`,
      [e.run_id],
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ outcome: 'error' });
    expect(log[0]!.detail).toMatch(/connection refused/);
    expect(e.rail.calls).toBe(0);
  });
});
