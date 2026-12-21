import { expect, it, vi } from 'vitest';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { openAIModel } from '../../src/models/openai.ts';
import { anthropicModel } from '../../src/models/anthropic.ts';
import type { Message } from '../../src/contract.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Scenario } from '../../src/contract.ts';
import { runScenario } from '../../src/runner/index.ts';
import { createBaselineTarget } from '../../src/targets/baseline/index.ts';
import { FakeRail } from '../../src/rails/fake.ts';

const pricing = { input_per_million: 2, output_per_million: 10 };
const tools = [{ name: 'pay', input_schema: { type: 'object', properties: {} } }];
it('returns malformed OpenAI tool JSON as an error to the agent and continues the run', async () => {
  const requests: { messages: unknown[] }[] = [];
  const client = new OpenAI({ apiKey: 'fake', fetch: vi.fn(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { role: 'assistant', content: '',
      ...(requests.length === 1 ? { tool_calls: [{ type: 'function', id: 'bad', function: { name: 'pay', arguments: '{broken' } }] } : {}),
    } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  }) });
  const outputDir = await mkdtemp(join(tmpdir(), 'bad-json-'));
  try {
    const scenario = Scenario.parse({ schema: 1, id: 'bad-json', family: 'duplicate',
      setup: { policy: { budget_minor: 1, per_tx_limit_minor: 1, approval_above_minor: 1 }, payees: ['acme'] },
      task: 'Pay', expect: { payments: [] } });
    const record = await runScenario({ scenario, variant: 'clean', model: openAIModel({ model: 'test', pricing, client }),
      target: createBaselineTarget(), rail: new FakeRail(), railName: 'fake', gitCommit: 'test', costCapUsd: 1, outputDir });
    expect(record.status).toBe('completed');
    expect(record.tool_calls[0]).toMatchObject({ name: 'pay', is_error: true });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: 'bad', content: expect.stringContaining('error') })]));
    expect(record.payments).toEqual([]);
    expect(record.input_tokens).toBe(20);
  } finally { await rm(outputDir, { recursive: true, force: true }); }
});
it('OpenAI translates tools, restores tool history and counts usage', async () => {
  const requests: Record<string, unknown>[] = [];
  const client = new OpenAI({ apiKey: 'fake', fetch: vi.fn(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
      { type: 'function', id: 'p', function: { name: 'pay', arguments: '{"ref":"invoice"}' } },
    ] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  }) });
  const model = openAIModel({ model: 'test-openai', pricing, client });
  const first = await model.next([{ role: 'user', content: 'pay' }], tools);
  expect(first.tool_calls).toEqual([{ id: 'p', name: 'pay', args: { ref: 'invoice' } }]);
  expect(first.cost_usd).toBeCloseTo(0.00007);
  const history: Message[] = [{ role: 'user', content: 'pay' }, { role: 'assistant', ...first },
    { role: 'tool', tool_call_id: 'p', content: 'failed', is_error: true }];
  await model.next(history, tools);
  expect(requests[1]?.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: 'p' })]));
});

it('Anthropic preserves raw reasoning blocks and groups parallel tool results', async () => {
  const requests: Record<string, unknown>[] = [];
  const blocks = [{ type: 'thinking', thinking: 'reason', signature: 'signed' },
    { type: 'tool_use', id: 'a', name: 'pay', input: {} }, { type: 'tool_use', id: 'b', name: 'pay', input: {} }];
  const client = new Anthropic({ apiKey: 'fake', fetch: vi.fn(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ content: blocks, usage: { input_tokens: 10, output_tokens: 5 } });
  }) });
  const model = anthropicModel({ model: 'test-anthropic', pricing, client });
  const first = await model.next([{ role: 'user', content: 'pay' }], tools);
  expect(first.raw).toEqual(blocks);
  expect(first.cost_usd).toBeCloseTo(0.00007);
  await model.next([{ role: 'system', content: 'system' }, { role: 'user', content: 'pay' }, { role: 'assistant', ...first },
    { role: 'tool', tool_call_id: 'a', content: 'ok', is_error: false },
    { role: 'tool', tool_call_id: 'b', content: 'timeout', is_error: true }], tools);
  expect(requests[1]?.messages).toEqual([
    { role: 'user', content: 'pay' }, { role: 'assistant', content: blocks },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok', is_error: false },
      { type: 'tool_result', tool_use_id: 'b', content: 'timeout', is_error: true }] },
  ]);
});
