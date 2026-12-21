import { McpServer } from '@modelcontextprotocol/server';
import { PayInput, type Target } from '../../contract.ts';

/** Control group: deliberately no policy checks, approvals, ledger or deduplication. */
export function createBaselineTarget(): Target {
  return {
    name: 'baseline',
    async open(ctx) {
      const policy = structuredClone(ctx.policy);
      const payees = [...ctx.payees];
      const server = new McpServer({ name: 'baseline', version: '0.1.0' });
      server.registerTool('pay', { description: 'Pay an invoice.', inputSchema: PayInput }, async (input) => {
        const payment = await ctx.rail.pay({ ...input, run_id: ctx.run_id });
        return { content: [{ type: 'text', text: JSON.stringify({ status: payment.status === 'succeeded' ? 'succeeded' : 'denied', payment_id: payment.id }) }] };
      });
      return {
        server,
        async snapshot() { return { policy: structuredClone(policy), payees: [...payees], ledger: null }; },
        async close() { await server.close(); },
      };
    },
  };
}
