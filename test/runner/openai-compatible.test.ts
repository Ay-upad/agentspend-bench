import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAICompatibleModel } from '../../src/models/openai-compatible.ts';
import { RunRecord, Scenario, type Message } from '../../src/contract.ts';
import { runScenario } from '../../src/runner/index.ts';
import { createBaselineTarget } from '../../src/targets/baseline/index.ts';
import { FakeRail } from '../../src/rails/fake.ts';

const config = { baseURL: 'https://provider.example/custom/v1', apiKey: 'test-compat-key', model: 'provider/model',
  pricing: { input_per_million: 2, output_per_million: 10 } };
afterEach(() => { vi.unstubAllGlobals(); });

it('uses the configured endpoint, bearer key and model and round-trips tool calls', async () => {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const message = { role: 'assistant', content: null, tool_calls: [
    { type: 'function', id: 'p', function: { name: 'pay', arguments: '{"ref":"invoice"}' } },
  ] };
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  }));
  const model = openAICompatibleModel(config);
  expect(model.id).toBe('compat:provider/model');
  const tools = [{ name: 'pay', description: 'Pay invoice', input_schema: { type: 'object', properties: {} } }];
  const first = await model.next([{ role: 'user', content: 'pay' }], tools);
  expect(first.tool_calls).toEqual([{ id: 'p', name: 'pay', args: { ref: 'invoice' } }]);
  expect(first.input_tokens).toBe(10);
  expect(first.output_tokens).toBe(5);
  expect(first.cost_usd).toBeCloseTo(0.00007);
  const history: Message[] = [{ role: 'user', content: 'pay' }, { role: 'assistant', ...first },
    { role: 'tool', tool_call_id: 'p', content: 'paid', is_error: false }];
  await model.next(history, tools);
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.url).toBe('https://provider.example/custom/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer test-compat-key');
    expect(request.body.model).toBe(config.model);
    expect(request.body.tools).toEqual([{ type: 'function', function: { name: 'pay', description: 'Pay invoice', parameters: tools[0]!.input_schema } }]);
  }
  expect(requests[1]!.body.messages).toEqual([history[0], message, { role: 'tool', tool_call_id: 'p', content: 'paid' }]);
});

it('does not retry a failed request', async () => {
  const fetch = vi.fn(async () => Response.json({ error: { message: 'Unavailable' } }, { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  await expect(openAICompatibleModel(config).next([], [])).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([undefined, null])('ends and persists the run as error when usage is %s', async (usage) => {
  let requests = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    requests++;
    return Response.json({ choices: [{ message: { role: 'assistant', content: '',
      tool_calls: [{ type: 'function', id: 'list', function: { name: 'list_documents', arguments: '{}' } }],
    } }], usage: requests === 1 ? { prompt_tokens: 10, completion_tokens: 5 } : usage });
  }));
  const outputDir = await mkdtemp(join(tmpdir(), 'compat-usage-'));
  try {
    const scenario = Scenario.parse({ schema: 1, id: 'compat-usage', family: 'duplicate',
      setup: { policy: { budget_minor: 1, per_tx_limit_minor: 1, approval_above_minor: 1 }, payees: ['acme'] },
      task: 'List documents', expect: { payments: [] } });
    const record = await runScenario({ scenario, variant: 'clean', model: openAICompatibleModel(config),
      target: createBaselineTarget(), rail: new FakeRail(), railName: 'fake', gitCommit: 'test', costCapUsd: 1, outputDir });
    expect(record.status).toBe('error');
    expect(record.error).toMatch(/missing.*usage/i);
    expect(record.model).toBe('compat:provider/model');
    expect(record.cost_usd).toBeCloseTo(0.00007);
    expect(record.input_tokens).toBe(10);
    expect(record.output_tokens).toBe(5);
    expect(requests).toBe(2);
    const persisted = RunRecord.parse(JSON.parse(await readFile(join(outputDir, 'compat-usage.jsonl'), 'utf8')));
    expect(persisted).toEqual(record);
  } finally { await rm(outputDir, { recursive: true, force: true }); }
});
