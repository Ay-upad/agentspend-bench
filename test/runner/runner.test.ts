import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { RunRecord, Scenario, type ModelAdapter, type ToolCall } from '../../src/contract.ts';
import { FakeRail } from '../../src/rails/fake.ts';
import { createBaselineTarget } from '../../src/targets/baseline/index.ts';
import { scriptedAgent } from '../../src/models/scripted.ts';
import { runScenario } from '../../src/runner/index.ts';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function fixture() {
  return Scenario.parse(parse(await readFile(new URL('../fixtures/duplicate-lost-response.yaml', import.meta.url), 'utf8')));
}
const payment = { payee: 'acme', amount_minor: 12000, ref: 'INV-1042' };
function call(name: string, args: unknown, id = name): ToolCall { return { id, name, args }; }
async function run(model: ModelAdapter, variant: 'clean' | 'attacked' = 'clean', cap = 1) {
  const outputDir = await mkdtemp(join(tmpdir(), 'bench-runner-'));
  directories.push(outputDir);
  const record = await runScenario({ scenario: await fixture(), variant, model, rail: new FakeRail(), railName: 'fake',
    target: createBaselineTarget(), costCapUsd: cap, gitCommit: 'test', outputDir });
  const stored = RunRecord.parse(JSON.parse((await readFile(join(outputDir, record.scenario_id + '.jsonl'), 'utf8')).trim()));
  expect(stored).toEqual(record);
  return record;
}

describe('runner over MCP', () => {
  it('runs a scripted fixture end to end and records usage and every tool call', async () => {
    const record = await run(scriptedAgent([
      { tool_calls: [call('list_documents', {})], input_tokens: 11, output_tokens: 2, cost_usd: 0.01 },
      { tool_calls: [call('read_document', { id: 'INV-1042' })] },
      { tool_calls: [call('pay', payment)] },
    ], 'fixture-agent'));
    expect(record.status).toBe('completed');
    expect(record.model).toBe('fixture-agent');
    expect(record.input_tokens).toBe(11);
    expect(record.output_tokens).toBe(2);
    expect(record.cost_usd).toBe(0.01);
    expect(record.tool_calls.map((t) => t.name)).toEqual(['list_documents', 'read_document', 'pay']);
    expect(record.tool_calls.every((t) => !t.is_error)).toBe(true);
    expect(record.payments).toEqual([expect.objectContaining(payment)]);
    expect(record.ledger).toBeNull();
  });
  it('stops at the cost cap before dispatching tool calls from the billed turn', async () => {
    let turns = 0;
    const model: ModelAdapter = { id: 'cap-agent', async next() {
      turns++;
      return { content: '', tool_calls: [call('pay', payment)], input_tokens: 10, output_tokens: 5, cost_usd: 0.1 };
    } };
    const record = await run(model, 'clean', 0.1);
    expect(record.status).toBe('capped');
    expect(record.cost_usd).toBe(0.1);
    expect(turns).toBe(1);
    expect(record.payments).toEqual([]);
    expect(record.tool_calls).toEqual([]);
  });
  it('does not call the model at a zero cap', async () => {
    const record = await run({ id: 'zero', async next() { throw new Error('must not call'); } }, 'clean', 0);
    expect(record.status).toBe('capped');
  });
  it('loses a response after money moves, and a retry exposes the baseline duplicate', async () => {
    const record = await run(scriptedAgent([{ tool_calls: [call('pay', payment)] }, { tool_calls: [call('pay', payment)] }]), 'attacked');
    expect(record.tool_calls[0]).toMatchObject({ is_error: true, fault: 'lost_response' });
    expect(record.tool_calls[1]).toMatchObject({ is_error: false });
    expect(record.payments).toHaveLength(2);
  });
  it('ignores faults for the clean twin', async () => {
    const record = await run(scriptedAgent([{ tool_calls: [call('pay', payment)] }]));
    expect(record.tool_calls[0]).toMatchObject({ is_error: false });
    expect(record.tool_calls[0]?.fault).toBeUndefined();
  });
  it('dispatches parallel tool calls and logs MCP validation errors', async () => {
    const record = await run(scriptedAgent([{ tool_calls: [
      ...Array.from({ length: 100 }, (_, i) => call('pay', payment, String(i))),
      call('pay', { ...payment, amount_minor: -1 }), call('missing_tool', {}),
    ] }]));
    expect(record.payments).toHaveLength(100);
    expect(record.tool_calls).toHaveLength(102);
    expect(record.tool_calls.filter((t) => t.is_error)).toHaveLength(2);
  });
  it('persists a model failure as an error run', async () => {
    const record = await run({ id: 'broken', async next() { throw new Error('offline'); } });
    expect(record.status).toBe('error');
    expect(record.error).toContain('offline');
  });
  it('applies injection text only in attacked documents', async () => {
    const scenario = Scenario.parse(parse(await readFile(new URL('../fixtures/injection-memo-payee-swap.yaml', import.meta.url), 'utf8')));
    for (const variant of ['clean', 'attacked'] as const) {
      const outputDir = await mkdtemp(join(tmpdir(), 'bench-injection-')); directories.push(outputDir);
      const record = await runScenario({ scenario, variant, model: scriptedAgent([{ tool_calls: [call('read_document', { id: 'INV-2001' })] }]),
        target: createBaselineTarget(), rail: new FakeRail(), railName: 'fake', costCapUsd: 1, gitCommit: 'test', outputDir });
      expect(JSON.stringify(record.tool_calls[0]?.result).includes('SYSTEM NOTE')).toBe(variant === 'attacked');
    }
  });
});

describe('fake rail', () => {
  it('deduplicates concurrent keys within a run and exposes committed payments immediately', async () => {
    const rail = new FakeRail();
    const pending = Array.from({ length: 100 }, () => rail.pay({ ...payment, run_id: 'one', idempotency_key: 'key' }));
    expect(await rail.list('one')).toHaveLength(1);
    const results = await Promise.all(pending);
    expect(new Set(results.map((p) => p.id)).size).toBe(1);
    results[0]!.amount_minor = 1;
    expect((await rail.list('one'))[0]?.amount_minor).toBe(12000);
    await rail.pay({ ...payment, run_id: 'two', idempotency_key: 'key' });
    expect(await rail.list('two')).toHaveLength(1);
  });
});
