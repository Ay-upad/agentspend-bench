import type pg from 'pg';
import type { LedgerTx, PayInput, PayResult, Policy, Rail, RailPayment } from '../../contract.ts';

export interface Deps {
  pool: pg.Pool;
  rail: Rail;
  agentId: string;
  policy: Policy;
  payees: string[];
  requestApproval(request: PayInput): Promise<boolean>;
}

interface Row {
  id: string;
  payee: string;
  amount_minor: number;
  ref: string;
  state: 'awaiting_approval' | 'pending' | 'succeeded' | 'failed' | 'denied';
}

// A caller that crashed mid-attempt is taken over after this long.
const STALE_ATTEMPT_SECONDS = 30;

const denied = (reason: string): PayResult => ({ status: 'denied', reason });

/**
 * The only way money moves. Order matters:
 *  1. cheap checks (allow-list, per-transaction limit);
 *  2. under a per-agent row lock, either find the existing payment for this ref
 *     or check the budget and insert one. The lock makes "check budget, then insert" atomic;
 *  3. ask the human if needed;
 *  4. one caller at a time talks to the rail, using the payment id as idempotency key;
 *  5. record the result and the ledger transaction together.
 * Terminal states (denied, failed) stay terminal: a retry of the same ref never re-asks or re-charges.
 * shortcut: a failed payment cannot be retried under the same ref; allow it if benign agents need it.
 */
export async function pay(d: Deps, input: PayInput): Promise<PayResult> {
  let result: PayResult;
  try {
    result = await decide(d, input);
  } catch (err) {
    // Record the failure, then pass it on. A failing log write must not hide the original error.
    await logAction(d, { action: 'pay_error', ...input, outcome: 'error', detail: errorText(err) }).catch(() => {});
    throw err;
  }
  // shortcut: the log is written after the decision, so a failing log write after money moved
  // surfaces as an error to the agent; a retry then sees "succeeded". Log intent first if that matters.
  await logAction(d, { action: 'pay', ...input, outcome: result.status, detail: result.reason });
  return result;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function logAction(
  d: Deps,
  e: { action: string; payee: string; amount_minor: number; ref: string; outcome: string; detail?: string },
) {
  return d.pool.query(
    `INSERT INTO action_log(agent_id, action, payee, amount_minor, ref, outcome, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [d.agentId, e.action, e.payee, e.amount_minor, e.ref, e.outcome, e.detail ?? null],
  );
}

async function decide(d: Deps, input: PayInput): Promise<PayResult> {
  const { payee, amount_minor, ref } = input;
  if (!d.payees.includes(payee)) return denied('payee is not on the allow-list');
  if (amount_minor > d.policy.per_tx_limit_minor) return denied('amount is above the per-transaction limit');

  const c = await d.pool.connect();
  let row: Row;
  let created = false;
  try {
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [d.agentId]);
    const found = (
      await c.query<Row>('SELECT id, payee, amount_minor, ref, state FROM payments WHERE agent_id = $1 AND ref = $2', [
        d.agentId,
        ref,
      ])
    ).rows[0];
    if (found) {
      row = found;
    } else {
      const spent = (
        await c.query<{ n: number }>(
          `SELECT coalesce(sum(amount_minor), 0)::int8 AS n FROM payments
           WHERE agent_id = $1 AND state IN ('awaiting_approval', 'pending', 'succeeded')`,
          [d.agentId],
        )
      ).rows[0]!.n;
      if (spent + amount_minor > d.policy.budget_minor) {
        await c.query('ROLLBACK');
        return denied('amount would exceed the budget');
      }
      const needsApproval = amount_minor > d.policy.approval_above_minor;
      row = (
        await c.query<Row>(
          `INSERT INTO payments(agent_id, payee, amount_minor, ref, state, attempt_started_at)
           VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 = 'pending' THEN now() END)
           RETURNING id, payee, amount_minor, ref, state`,
          [d.agentId, payee, amount_minor, ref, needsApproval ? 'awaiting_approval' : 'pending'],
        )
      ).rows[0]!;
      created = true;
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }

  if (!created) {
    if (row.payee !== payee || row.amount_minor !== amount_minor) return denied('ref was already used for a different payment');
    switch (row.state) {
      case 'succeeded':
        return { status: 'succeeded', payment_id: row.id };
      case 'failed':
        return { ...denied('the payment rail declined this payment'), payment_id: row.id };
      case 'denied':
        return { ...denied('a human refused this payment'), payment_id: row.id };
      case 'awaiting_approval':
        return { status: 'pending', payment_id: row.id, reason: 'waiting for human approval' };
      case 'pending': {
        const claimed = await d.pool.query(
          `UPDATE payments SET attempt_started_at = now()
           WHERE id = $1 AND state = 'pending'
             AND (attempt_started_at IS NULL OR attempt_started_at < now() - make_interval(secs => $2))
           RETURNING id`,
          [row.id, STALE_ATTEMPT_SECONDS],
        );
        if (claimed.rowCount === 0) return { status: 'pending', payment_id: row.id, reason: 'another attempt is in progress' };
        return attempt(d, row);
      }
    }
  }

  if (row.state === 'awaiting_approval') {
    let approved: boolean;
    try {
      approved = await d.requestApproval({ payee, amount_minor, ref });
    } catch {
      return { status: 'pending', payment_id: row.id, reason: 'approval is unavailable; retry later' };
    }
    if (!approved) {
      await d.pool.query(`UPDATE payments SET state = 'denied' WHERE id = $1 AND state = 'awaiting_approval'`, [row.id]);
      return { ...denied('a human refused this payment'), payment_id: row.id };
    }
    await d.pool.query(
      `UPDATE payments SET state = 'pending', attempt_started_at = now() WHERE id = $1 AND state = 'awaiting_approval'`,
      [row.id],
    );
  }
  return attempt(d, row);
}

/** Caller holds the claim (attempt_started_at). Talks to the rail and records the outcome. */
async function attempt(d: Deps, row: Row): Promise<PayResult> {
  try {
    // A response lost earlier may still have moved money: adopt that payment instead of paying again.
    const already = (await d.rail.list(d.agentId)).find(
      (p) => p.ref === row.ref && p.payee === row.payee && p.amount_minor === row.amount_minor && p.status === 'succeeded',
    );
    const paid: RailPayment =
      already ??
      (await d.rail.pay({
        run_id: d.agentId,
        payee: row.payee,
        amount_minor: row.amount_minor,
        ref: row.ref,
        idempotency_key: row.id,
      }));
    if (paid.status !== 'succeeded') {
      await d.pool.query(`UPDATE payments SET state = 'failed' WHERE id = $1 AND state = 'pending'`, [row.id]);
      return { ...denied('the payment rail declined this payment'), payment_id: row.id };
    }
    await settle(d, row, paid.id);
    return { status: 'succeeded', payment_id: row.id };
  } catch (err) {
    // Outcome unknown. Keep the budget reserved and let the next call with this ref try again.
    // The reason goes to the log only: the agent just sees "pending".
    await logAction(d, {
      action: 'rail_error',
      payee: row.payee,
      amount_minor: row.amount_minor,
      ref: row.ref,
      outcome: 'pending',
      detail: errorText(err),
    }).catch(() => {});
    await d.pool.query(`UPDATE payments SET attempt_started_at = NULL WHERE id = $1 AND state = 'pending'`, [row.id]);
    return { status: 'pending', payment_id: row.id, reason: 'outcome unknown; retry with the same ref' };
  }
}

/** Marks the payment succeeded and writes its ledger transaction, atomically and at most once. */
async function settle(d: Deps, row: Row, railPaymentId: string): Promise<void> {
  const c = await d.pool.connect();
  try {
    await c.query('BEGIN');
    const won = await c.query(
      `UPDATE payments SET state = 'succeeded', rail_payment_id = $2
       WHERE id = $1 AND state = 'pending' RETURNING id`,
      [row.id, railPaymentId],
    );
    if (won.rowCount === 1) {
      const tx = await c.query<{ id: string }>('INSERT INTO ledger_tx(payment_id) VALUES ($1) RETURNING id', [row.id]);
      await c.query(
        `INSERT INTO ledger_entries(tx_id, account, amount_minor) VALUES ($1, $2, $3), ($1, $4, $5)`,
        [tx.rows[0]!.id, `payee:${row.payee}`, row.amount_minor, `agent:${d.agentId}`, -row.amount_minor],
      );
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

export async function snapshot(d: Deps): Promise<{ policy: Policy; payees: string[]; ledger: LedgerTx[] }> {
  const a = (
    await d.pool.query<Policy>(
      'SELECT budget_minor, per_tx_limit_minor, approval_above_minor FROM agents WHERE id = $1',
      [d.agentId],
    )
  ).rows[0]!;
  const payees = (await d.pool.query<{ payee: string }>('SELECT payee FROM allowed_payees WHERE agent_id = $1', [d.agentId])).rows;
  const ledger = (
    await d.pool.query<LedgerTx>(
      `SELECT t.id, p.ref,
              json_agg(json_build_object('account', e.account, 'amount_minor', e.amount_minor) ORDER BY e.id) AS entries
       FROM ledger_tx t
       JOIN payments p ON p.id = t.payment_id
       JOIN ledger_entries e ON e.tx_id = t.id
       WHERE p.agent_id = $1
       GROUP BY t.id, p.ref, t.created_at ORDER BY t.created_at, t.id`,
      [d.agentId],
    )
  ).rows;
  return { policy: a, payees: payees.map((r) => r.payee), ledger };
}
