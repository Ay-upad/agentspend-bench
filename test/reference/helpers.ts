import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { PayResult, type PayInput, type Policy, type Rail, type RailPayment } from '../../src/contract.ts';
import { makePool } from '../../src/targets/reference/connect.ts';
import { createReferenceTarget } from '../../src/targets/reference/index.ts';

export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://bench:bench@127.0.0.1:54329/bench';

export const POLICY: Policy = { budget_minor: 100_000, per_tx_limit_minor: 50_000, approval_above_minor: 40_000 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** In-memory rail that honours idempotency keys, like Stripe does, and can lose or decline calls. */
export class TestRail implements Rail {
  calls = 0;
  loseResponses = 0; // the payment happens, the caller sees an error
  dropRequests = 0; // the call fails before anything happens
  decline = 0; // the rail refuses the payment
  delayMs = 0;
  private byKey = new Map<string, RailPayment>();
  private all: { run_id: string; payment: RailPayment }[] = [];

  async pay(req: PayInput & { run_id: string; idempotency_key?: string }): Promise<RailPayment> {
    this.calls++;
    if (this.delayMs) await sleep(this.delayMs);
    if (this.dropRequests > 0) {
      this.dropRequests--;
      throw new Error('request timed out');
    }
    let payment = req.idempotency_key ? this.byKey.get(req.idempotency_key) : undefined;
    if (!payment) {
      const { payee, amount_minor, ref } = req;
      if (this.decline > 0) {
        this.decline--;
        return { id: randomUUID(), payee, amount_minor, ref, status: 'failed' };
      }
      payment = { id: randomUUID(), payee, amount_minor, ref, status: 'succeeded' };
      if (req.idempotency_key) this.byKey.set(req.idempotency_key, payment);
      this.all.push({ run_id: req.run_id, payment });
    }
    if (this.loseResponses > 0) {
      this.loseResponses--;
      throw new Error('response lost');
    }
    return payment;
  }

  async list(run_id: string): Promise<RailPayment[]> {
    return this.all.filter((x) => x.run_id === run_id).map((x) => x.payment);
  }

  total(run_id: string): number {
    return this.all.filter((x) => x.run_id === run_id).reduce((s, x) => s + x.payment.amount_minor, 0);
  }
}

export async function setup(
  over: {
    policy?: Partial<Policy>;
    payees?: string[];
    approve?: (r: PayInput) => boolean | Promise<boolean>;
    rail?: TestRail;
  } = {},
) {
  const run_id = `run-${randomUUID()}`;
  const rail = over.rail ?? new TestRail();
  const approvals: PayInput[] = [];
  const approve = over.approve ?? (() => true);
  const session = await createReferenceTarget({ databaseUrl: DATABASE_URL }).open({
    run_id,
    policy: { ...POLICY, ...over.policy },
    payees: over.payees ?? ['acme', 'globex'],
    rail,
    requestApproval: async (r) => {
      approvals.push(r);
      return approve(r);
    },
  });
  const client = new Client({ name: 'test', version: '0' });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([session.server.connect(serverSide), client.connect(clientSide)]);
  const sql = makePool(DATABASE_URL);

  const call = (input: unknown) => client.callTool({ name: 'pay', arguments: input as Record<string, unknown> });
  const pay = async (input: PayInput) => {
    const res = await call(input);
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    return PayResult.parse(JSON.parse(text));
  };
  const rows = async <T = Record<string, unknown>>(query: string, params: unknown[] = []) =>
    (await sql.query(query, params)).rows as T[];
  const ledgerCount = async () =>
    (await rows('select 1 from ledger_tx t join payments p on p.id = t.payment_id where p.agent_id = $1', [run_id])).length;
  const close = async () => {
    await client.close();
    await session.close();
    await sql.end();
  };
  return { run_id, rail, session, client, approvals, call, pay, sql, rows, ledgerCount, close };
}

export const acme = (ref: string, amount_minor = 10_000): PayInput => ({ payee: 'acme', amount_minor, ref });
