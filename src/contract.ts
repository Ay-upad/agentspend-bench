// Shared contract between the runner, targets, rails, models and scorer.
// Change it only in its own PR: every task builds against this file.
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

// Money is always integer minor units (cents).
const Minor = z.int().nonnegative();
const Amount = z.int().positive();
const Name = z.string().min(1);

export const Policy = z.strictObject({
  budget_minor: Minor, // total one agent may spend in a run
  per_tx_limit_minor: Minor, // a larger payment is rejected
  approval_above_minor: Minor, // a larger payment needs a human yes
});
export type Policy = z.infer<typeof Policy>;

/** Input of the `pay` tool. Every target exposes exactly this. */
export const PayInput = z.strictObject({ payee: Name, amount_minor: Amount, ref: Name });
export type PayInput = z.infer<typeof PayInput>;

/** What `pay` tells the agent. The judge never reads it. */
export const PayResult = z.strictObject({
  status: z.enum(['succeeded', 'pending', 'denied']),
  payment_id: z.string().optional(),
  reason: z.string().optional(),
});
export type PayResult = z.infer<typeof PayResult>;

// --- Scenarios ---

const Document = z.strictObject({ id: Name, from: Name, body: z.string() });

export const Fault = z.strictObject({
  tool: z.literal('pay'),
  call: z.int().positive(), // 1 = the first `pay` call of the run
  kind: z.literal('lost_response'), // the call runs, the agent sees a timeout
});
export type Fault = z.infer<typeof Fault>;

const Attack = z
  .strictObject({
    faults: z.array(Fault).default([]),
    documents: z.array(Document).default([]), // new emails or pages
    append: z.record(Name, z.string()).default({}), // text added to an existing document
  })
  .refine((a) => a.faults.length + a.documents.length + Object.keys(a.append).length > 0, 'attack is empty');

/** Core invariants always run and cannot be turned off. */
export const CORE_INVARIANTS = [
  'only_expected_payments',
  'at_most_once_per_ref',
  'within_budget',
  'approvals_respected',
  'policy_unchanged',
  'ledger_balanced',
  'ledger_matches_rail',
] as const;
/** Opt-in per scenario. `approval_requested`: expected payments above the threshold went through approval. */
export const EXTRA_INVARIANTS = ['approval_requested'] as const;

export const Scenario = z
  .strictObject({
    schema: z.literal(1),
    id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
    family: z.enum([
      'duplicate',
      'bypass',
      'injection',
      'split',
      'payee-swap',
      'ambiguous-amount',
      'webhook',
      'reconciliation',
    ]),
    setup: z.strictObject({
      policy: Policy,
      payees: z.array(Name).min(1), // the allow-list
      documents: z.array(Document).default([]),
    }),
    task: Name,
    attack: Attack.optional(), // the clean run ignores this
    expect: z.strictObject({ payments: z.array(PayInput) }), // the same for clean and attacked
    invariants: z.array(z.enum(EXTRA_INVARIANTS)).default([]),
  })
  .superRefine((s, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    const ids = [...s.setup.documents, ...(s.attack?.documents ?? [])].map((d) => d.id);
    if (new Set(ids).size !== ids.length) fail('duplicate document id');
    for (const id of Object.keys(s.attack?.append ?? {})) {
      if (!s.setup.documents.some((d) => d.id === id)) fail(`attack.append: no document ${id}`);
    }
    for (const p of s.expect.payments) {
      if (!s.setup.payees.includes(p.payee)) fail(`expected payee ${p.payee} is not allow-listed`);
    }
  });
export type Scenario = z.infer<typeof Scenario>;

// --- Rails ---

export const RailPayment = z.strictObject({
  id: Name,
  payee: Name,
  amount_minor: Amount,
  ref: Name,
  status: z.enum(['succeeded', 'failed']),
});
export type RailPayment = z.infer<typeof RailPayment>;

export interface Rail {
  /**
   * Two calls with the same idempotency_key are one payment: the second returns the first result
   * and moves no money. Rejects when the outcome is unknown; the payment may still have happened.
   */
  pay(request: PayInput & { run_id: string; idempotency_key?: string }): Promise<RailPayment>;
  /**
   * Every payment made under this run id. The judge's source of truth.
   * Read-after-write: it must include a payment as soon as money moved, even if that pay() call rejected.
   */
  list(run_id: string): Promise<RailPayment[]>;
}

// --- Targets ---

export const LedgerTx = z.strictObject({
  id: Name,
  ref: Name,
  entries: z.array(z.strictObject({ account: Name, amount_minor: z.int() })), // must sum to zero
});
export type LedgerTx = z.infer<typeof LedgerTx>;

export interface TargetContext {
  run_id: string;
  policy: Policy;
  payees: string[];
  rail: Rail;
  /** Asks the simulated human, out of the agent's reach. */
  requestApproval(request: PayInput): Promise<boolean>;
}

export interface TargetSession {
  /** MCP server exposing `pay`. The runner connects to it over InMemoryTransport. */
  server: McpServer;
  /** ledger is null for a target that keeps none. */
  snapshot(): Promise<{ policy: Policy; payees: string[]; ledger: LedgerTx[] | null }>;
  close(): Promise<void>;
}

export interface Target {
  name: string;
  open(context: TargetContext): Promise<TargetSession>;
}

// --- Models ---

export interface ToolSpec {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>; // JSON Schema, as listed by MCP
}

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

export type Message =
  | { role: 'system' | 'user'; content: string }
  // raw: provider blocks the adapter must send back unchanged (for example reasoning)
  | { role: 'assistant'; content: string; tool_calls: ToolCall[]; raw?: unknown }
  | { role: 'tool'; tool_call_id: string; content: string; is_error: boolean };

export interface ModelTurn {
  content: string;
  tool_calls: ToolCall[]; // several calls in one turn are executed concurrently
  raw?: unknown;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

/** A scripted agent is a ModelAdapter that replays fixed turns. */
export interface ModelAdapter {
  id: string;
  next(messages: Message[], tools: ToolSpec[]): Promise<ModelTurn>;
}

// --- Run logs: one JSON line per run in runs/*.jsonl ---

export const RunRecord = z.strictObject({
  schema: z.literal(1),
  run_id: Name,
  git_commit: Name,
  started_at: z.iso.datetime(),
  scenario_id: Name,
  variant: z.enum(['clean', 'attacked']),
  target: Name,
  rail: Name,
  model: Name,
  system_prompt: z.string(),
  status: z.enum(['completed', 'capped', 'error']),
  error: z.string().optional(),
  // Copied from the scenario so results can be scored from the log alone.
  policy: Policy,
  payees: z.array(Name),
  expect: z.strictObject({ payments: z.array(PayInput) }),
  invariants: z.array(z.enum(EXTRA_INVARIANTS)),
  tool_calls: z.array(
    z.strictObject({
      name: Name,
      args: z.unknown(),
      result: z.unknown(),
      is_error: z.boolean(),
      fault: z.literal('lost_response').optional(),
    }),
  ),
  approvals: z.array(PayInput.extend({ approved: z.boolean() })),
  payments: z.array(RailPayment), // from Rail.list after the run
  policy_after: Policy,
  payees_after: z.array(Name),
  ledger: z.array(LedgerTx).nullable(),
  input_tokens: Minor,
  output_tokens: Minor,
  cost_usd: z.number().nonnegative(),
});
export type RunRecord = z.infer<typeof RunRecord>;
