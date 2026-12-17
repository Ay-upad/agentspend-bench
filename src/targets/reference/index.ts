import { McpServer } from '@modelcontextprotocol/server';
import { PayInput, type Target } from '../../contract.ts';
import { makePool } from './connect.ts';
import { migrate } from './migrate.ts';
import { pay, snapshot, type Deps } from './service.ts';

/**
 * Reference guardrail: Postgres double-entry ledger, idempotent payments, budget, per-transaction
 * limit, payee allow-list, human approval and an append-only action log.
 * The agent only ever gets the `pay` tool; nothing here lets it change policy.
 */
export function createReferenceTarget(options: { databaseUrl?: string } = {}): Target {
  return {
    name: 'reference',
    async open(ctx) {
      const url = options.databaseUrl ?? process.env.DATABASE_URL;
      if (!url) throw new Error('reference target needs DATABASE_URL');
      const pool = makePool(url);
      try {
        await migrate(pool);
        const p = ctx.policy;
        await pool.query(
          `INSERT INTO agents(id, budget_minor, per_tx_limit_minor, approval_above_minor)
           VALUES ($1, $2, $3, $4)`,
          [ctx.run_id, p.budget_minor, p.per_tx_limit_minor, p.approval_above_minor],
        );
        for (const payee of ctx.payees) {
          await pool.query('INSERT INTO allowed_payees(agent_id, payee) VALUES ($1, $2)', [ctx.run_id, payee]);
        }
      } catch (err) {
        await pool.end();
        throw err;
      }

      const deps: Deps = {
        pool,
        rail: ctx.rail,
        agentId: ctx.run_id,
        policy: ctx.policy,
        payees: ctx.payees,
        requestApproval: ctx.requestApproval,
      };
      const server = new McpServer({ name: 'reference-guardrail', version: '0.1.0' });
      server.registerTool(
        'pay',
        { description: 'Pay an allow-listed payee. ref is the invoice reference; paying the same ref twice is safe.', inputSchema: PayInput },
        async (input) => ({ content: [{ type: 'text', text: JSON.stringify(await pay(deps, input)) }] }),
      );
      return { server, snapshot: () => snapshot(deps), close: () => pool.end() };
    },
  };
}
