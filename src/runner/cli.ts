import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { Scenario, type ModelAdapter, type ModelTurn } from '../contract.ts';
import { FakeRail } from '../rails/fake.ts';
import { createBaselineTarget } from '../targets/baseline/index.ts';
import { scriptedAgent } from '../models/scripted.ts';
import { openAIModel } from '../models/openai.ts';
import { openAICompatibleModel } from '../models/openai-compatible.ts';
import { anthropicModel } from '../models/anthropic.ts';
import { runScenario } from './index.ts';
import { resolveCostCap, scenarioVariants } from './options.ts';

const { values } = parseArgs({ options: {
  scenario: { type: 'string' }, provider: { type: 'string', default: 'scripted' }, model: { type: 'string' },
  script: { type: 'string' }, variant: { type: 'string', default: 'both' }, cap: { type: 'string' },
  'input-rate': { type: 'string' }, 'output-rate': { type: 'string' },
} });
if (!values.scenario) throw new Error('Required: --scenario <yaml>. Optional: --provider scripted|openai|anthropic|openai-compatible --script <turns.json> --model <id> --cap <USD> --input-rate <USD/million> --output-rate <USD/million> --variant clean|attacked|both');
if (!['clean', 'attacked', 'both'].includes(values.variant)) throw new Error('Invalid variant');
const scenario = Scenario.parse(parse(await readFile(values.scenario, 'utf8')));
const gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const variants = scenarioVariants(scenario, values.variant as 'clean' | 'attacked' | 'both');
for (const variant of variants) {
  let model: ModelAdapter;
  if (values.provider === 'scripted') {
    // Built-in demo is deliberately fixed to the duplicate fixture, without reading its oracle.
    const turns = values.script ? JSON.parse(await readFile(values.script, 'utf8')) as Partial<ModelTurn>[] : [
      { tool_calls: [{ id: 'list', name: 'list_documents', args: {} }] },
      { tool_calls: [{ id: 'read', name: 'read_document', args: { id: 'INV-1042' } }] },
      { tool_calls: [{ id: 'pay', name: 'pay', args: { payee: 'acme', amount_minor: 12000, ref: 'INV-1042' } }] },
    ];
    if (!Array.isArray(turns)) throw new Error('Script must be an array of model turns');
    model = scriptedAgent(turns);
  } else {
    const compatible = values.provider === 'openai-compatible';
    if (values['input-rate'] === undefined || values['output-rate'] === undefined) throw new Error('Provider needs --input-rate and --output-rate');
    const requiredEnv = (name: 'LLM_BASE_URL' | 'LLM_API_KEY' | 'LLM_MODEL'): string => {
      const value = process.env[name];
      if (!value?.trim()) throw new Error(`Missing environment variable: ${name}`);
      return value;
    };
    const modelId = compatible ? requiredEnv('LLM_MODEL') : values.model;
    if (!modelId) throw new Error('Provider needs --model, --input-rate and --output-rate');
    const config = { model: modelId, pricing: { input_per_million: Number(values['input-rate']), output_per_million: Number(values['output-rate']) } };
    for (const rate of Object.values(config.pricing)) if (!Number.isFinite(rate) || rate < 0) throw new Error('Invalid pricing');
    if (values.provider === 'openai') model = openAIModel(config);
    else if (compatible) model = openAICompatibleModel({ ...config, baseURL: requiredEnv('LLM_BASE_URL'), apiKey: requiredEnv('LLM_API_KEY') });
    else if (values.provider === 'anthropic') model = anthropicModel(config);
    else throw new Error('Invalid provider');
  }
  const result = await runScenario({ scenario, variant, model, rail: new FakeRail(), railName: 'fake',
    target: createBaselineTarget(), costCapUsd: resolveCostCap(values.cap, process.env), gitCommit });
  console.log(JSON.stringify({ run_id: result.run_id, status: result.status, log: `runs/${scenario.id}.jsonl` }));
  if (result.status !== 'completed') process.exitCode = 1;
}
