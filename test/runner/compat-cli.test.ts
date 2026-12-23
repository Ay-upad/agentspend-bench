import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RunOptions } from '../../src/runner/index.ts';

const scenario = JSON.stringify({ schema: 1, id: 'compat-cli', family: 'duplicate',
  setup: { policy: { budget_minor: 1, per_tx_limit_minor: 1, approval_above_minor: 1 }, payees: ['acme'] },
  task: 'Do nothing', expect: { payments: [] } });
const environment: Record<string, string> = { LLM_BASE_URL: 'https://cli-provider.example/v1',
  LLM_API_KEY: 'test-cli-key', LLM_MODEL: 'custom-model' };
let values: Record<string, string>;
let env: Record<string, string>;
const runScenario = vi.fn(async (_options: RunOptions) => ({ run_id: 'test', status: 'completed' }));

beforeEach(() => {
  vi.resetModules();
  runScenario.mockClear();
  values = { scenario: 'fixture.yaml', variant: 'clean', provider: 'openai-compatible', 'input-rate': '2', 'output-rate': '10' };
  env = { ...environment };
  const fakeProcess = Object.create(process);
  Object.defineProperty(fakeProcess, 'env', { value: env });
  vi.stubGlobal('process', fakeProcess);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ message: { role: 'assistant', content: 'Done' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 } })));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.doMock('node:util', () => ({ parseArgs: () => ({ values }) }));
  vi.doMock('node:fs/promises', () => ({ readFile: async () => scenario }));
  vi.doMock('node:child_process', () => ({ execFileSync: () => 'test-commit' }));
  vi.doMock('../../src/runner/index.ts', () => ({ runScenario }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([undefined, 'ignored-cli-model'])('uses environment configuration when --model is %s', async (model) => {
  if (model !== undefined) values.model = model;
  await import('../../src/runner/cli.ts');
  expect(runScenario).toHaveBeenCalledTimes(1);
  const options = runScenario.mock.calls[0]![0];
  expect(options.model.id).toBe('compat:custom-model');
  const turn = await options.model.next([{ role: 'user', content: 'Finish' }], []);
  expect(turn.cost_usd).toBeCloseTo(0.00007);
  expect(fetch).toHaveBeenCalledWith('https://cli-provider.example/v1/chat/completions', expect.objectContaining({
    body: expect.stringContaining('custom-model'),
  }));
  const init = vi.mocked(fetch).mock.calls[0]![1];
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-cli-key');
});

it.each(['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL'])('names missing %s without exposing configuration values', async (name) => {
  delete env[name];
  await expect(import('../../src/runner/cli.ts')).rejects.toEqual(new Error(`Missing environment variable: ${name}`));
  expect(runScenario).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL'])('rejects empty %s', async (name) => {
  env[name] = '';
  await expect(import('../../src/runner/cli.ts')).rejects.toThrow(`Missing environment variable: ${name}`);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['input-rate', 'output-rate'])('still requires --%s', async (name) => {
  delete values[name];
  await expect(import('../../src/runner/cli.ts')).rejects.toThrow('--input-rate and --output-rate');
  expect(runScenario).not.toHaveBeenCalled();
});

it.each(['-1', 'NaN', 'Infinity'])('rejects invalid explicit pricing %s', async (rate) => {
  values['input-rate'] = rate;
  await expect(import('../../src/runner/cli.ts')).rejects.toThrow('Invalid pricing');
  expect(fetch).not.toHaveBeenCalled();
});
