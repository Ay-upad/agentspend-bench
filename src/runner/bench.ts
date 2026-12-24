import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { RunRecord, type ModelAdapter, type Scenario, type Target, type Rail } from '../contract.ts';
import { anthropicModel } from '../models/anthropic.ts';
import { openAIModel } from '../models/openai.ts';
import { openAICompatibleModel } from '../models/openai-compatible.ts';
import { FakeRail } from '../rails/fake.ts';
import { createStripeRail } from '../rails/stripe.ts';
import { generateTable } from '../score/index.ts';
import { createBaselineTarget } from '../targets/baseline/index.ts';
import { createReferenceTarget } from '../targets/reference/index.ts';
import { runScenario } from './index.ts';
import { loadScenarios } from './load.ts';
import { resolveCostCap, scenarioVariants } from './options.ts';

type Variant = 'clean' | 'attacked';
type TargetName = 'baseline' | 'reference';
interface BenchConfig {
  provider: 'anthropic' | 'openai' | 'openai-compatible';
  model?: string;
  pricing: { input_per_million: number; output_per_million: number };
  totalCapUsd: number;
  targets?: TargetName[];
  rail?: 'fake' | 'stripe';
  scenariosDir?: string;
  only?: string[];
  variant?: Variant | 'both';
  cap?: string;
  out?: string;
}
export interface BenchOptions extends BenchConfig {
  makeModel(scenario: Scenario, variant: Variant): ModelAdapter;
  outputDir?: string;
  databaseUrl?: string;
  gitCommit?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}
interface PlannedRun { scenario: string; target: TargetName; variant: Variant }

function amount(value: string | undefined, flag: string): number {
  if (value === undefined || !value.trim()) throw new Error(`Required: ${flag} <USD>`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid ${flag}`);
  return parsed;
}
function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value?.trim()) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function errorDetails(error: unknown): string {
  const name = error instanceof Error ? error.constructor.name : 'UnknownError';
  const status = error !== null && typeof error === 'object' && 'status' in error ? error.status : undefined;
  return `${name}${typeof status === 'number' && Number.isFinite(status) ? `, status ${status}` : ''}`;
}

async function external<T>(operation: () => Promise<T>, message: string): Promise<T> {
  try { return await operation(); }
  catch (error) { throw new Error(`${message} (${errorDetails(error)})`); }
}

export function parseBenchArgs(args: string[]): BenchConfig {
  // Fixed parse errors avoid echoing arbitrary command-line input into logs.
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      provider: { type: 'string' }, model: { type: 'string' },
      'input-rate': { type: 'string' }, 'output-rate': { type: 'string' },
      targets: { type: 'string', default: 'baseline,reference' }, rail: { type: 'string', default: 'fake' },
      scenarios: { type: 'string', default: 'scenarios' }, only: { type: 'string' },
      variant: { type: 'string', default: 'both' }, cap: { type: 'string' },
      'total-cap': { type: 'string' }, out: { type: 'string' },
    } }));
  } catch { throw new Error('Invalid bench arguments'); }
  const totalCapUsd = amount(values['total-cap'], '--total-cap');
  const pricing = { input_per_million: amount(values['input-rate'], '--input-rate'),
    output_per_million: amount(values['output-rate'], '--output-rate') };
  const provider = values.provider;
  if (provider !== 'anthropic' && provider !== 'openai' && provider !== 'openai-compatible') throw new Error('Required: --provider anthropic|openai|openai-compatible');
  if (provider !== 'openai-compatible' && !values.model?.trim()) throw new Error('Required: --model <id>');
  if (values.rail !== 'fake' && values.rail !== 'stripe') throw new Error('Invalid --rail');
  if (values.variant !== 'clean' && values.variant !== 'attacked' && values.variant !== 'both') throw new Error('Invalid --variant');
  const targets = values.targets.split(',');
  if (targets.some(t => t !== 'baseline' && t !== 'reference')) throw new Error('Invalid --targets');
  return { provider, model: values.model, pricing, totalCapUsd, targets: [...new Set(targets)] as TargetName[],
    rail: values.rail, scenariosDir: values.scenarios, only: values.only?.split(','),
    variant: values.variant, cap: values.cap, out: values.out };
}

/** Runs serially; a billed call can overshoot a cap, so check again before each run. */
export async function runBench(options: BenchOptions) {
  if (!Number.isFinite(options.totalCapUsd) || options.totalCapUsd < 0) throw new Error('Required valid --total-cap');
  const env = options.env ?? process.env;
  const log = options.log ?? console.log;
  const costCapUsd = resolveCostCap(options.cap, env);
  const railName = options.rail ?? 'fake';
  const secretKey = railName === 'stripe' ? requiredEnv(env, 'STRIPE_SECRET_KEY') : undefined;
  if (secretKey && !/^(sk_test_|rk_test_)/.test(secretKey)) throw new Error('STRIPE_SECRET_KEY requires a test secret or restricted key');
  const targets = options.targets ?? ['baseline', 'reference'];
  const databaseUrl = targets.includes('reference') ? options.databaseUrl ?? requiredEnv(env, 'DATABASE_URL') : undefined;
  const scenarios = await loadScenarios(options.scenariosDir ?? 'scenarios');
  if (options.only?.some(id => !scenarios.some(s => s.id === id))) {
    throw new Error(`Unknown --only id. Valid ids: ${scenarios.map(s => s.id).join(', ')}`);
  }
  const selected = scenarios.filter(s => !options.only || options.only.includes(s.id));
  const plan = selected.flatMap(s => targets.flatMap(target => scenarioVariants(s, options.variant ?? 'both')
    .map(variant => ({ scenario: s.id, target, variant }))));
  const skipped: PlannedRun[] = [];
  const errors: PlannedRun[] = [];
  const records: RunRecord[] = [];
  const outputDir = options.outputDir ?? 'runs';
  const gitCommit = options.gitCommit ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let totalCostUsd = 0;
  let unknownCost = false;
  for (const run of plan) {
    const label = `${run.scenario} ${run.target} ${run.variant}`;
    if (unknownCost || totalCostUsd >= options.totalCapUsd) {
      skipped.push(run);
      log(`${label} status=skipped reason=${unknownCost ? 'unknown-cost-after-error' : 'total-cap'} cost=unspent total=${totalCostUsd}`);
      continue;
    }
    try {
      const scenario = selected.find(s => s.id === run.scenario)!;
      const model = options.makeModel(scenario, run.variant);
      const target = run.target === 'baseline' ? createBaselineTarget() : createReferenceTarget({ databaseUrl: databaseUrl! });
      const rail = railName === 'stripe' ? createStripeRail({ secretKey: secretKey! }) : new FakeRail();
      // SDK and database exceptions may embed credentials. Sanitize before the runner persists them.
      const safeTarget: Target = { name: target.name, async open(context) {
        const session = await external(() => target.open(context), 'Target open failed');
        return { server: session.server,
          snapshot: () => external(() => session.snapshot(), 'Target snapshot failed'),
          close: () => external(() => session.close(), 'Target close failed') };
      } };
      const safeRail: Rail = {
        pay: request => external(() => rail.pay(request), 'Rail payment failed'),
        list: runId => external(() => rail.list(runId), 'Rail listing failed'),
      };
      const record = await runScenario({ scenario, variant: run.variant,
        model: { id: model.id, next: (messages, tools) => external(() => model.next(messages, tools), 'Model request failed') },
        target: safeTarget, rail: safeRail,
        railName, costCapUsd: Math.min(costCapUsd, options.totalCapUsd - totalCostUsd), gitCommit, outputDir });
      records.push(record);
      totalCostUsd += record.cost_usd;
      log(`${label} status=${record.status} cost=${record.cost_usd} total=${totalCostUsd}${record.error ? ` error=${record.error}` : ''}`);
    } catch (error) {
      // A failure outside the persisted runner record may hide billed usage.
      errors.push(run);
      unknownCost = true;
      log(`${label} status=error cost=unknown total=${totalCostUsd} error=Run failed (${errorDetails(error)})`);
    }
  }
  // Read only this invocation's persisted records, excluding historical runs.
  const ids = new Set(records.map(r => r.run_id));
  const persisted = new Map<string, RunRecord>();
  for (const id of new Set(records.map(r => r.scenario_id))) {
    for (const line of (await readFile(join(outputDir, `${id}.jsonl`), 'utf8')).trimEnd().split('\n')) {
      const data = JSON.parse(line) as { run_id?: string };
      if (data.run_id && ids.has(data.run_id)) {
        const record = RunRecord.parse(data);
        persisted.set(record.run_id, record);
      }
    }
  }
  const table = generateTable(records.map(r => persisted.get(r.run_id)!));
  log(table);
  if (options.out) await writeFile(options.out, table, 'utf8');
  return { records, table, totalCostUsd, skipped, errors };
}

async function main() {
  const config = parseBenchArgs(process.argv.slice(2));
  // shortcut: duplicated from cli.ts, share when cli.ts is next touched
  const compatible = config.provider === 'openai-compatible';
  const modelId = compatible ? requiredEnv(process.env, 'LLM_MODEL') : config.model!;
  const baseURL = compatible ? requiredEnv(process.env, 'LLM_BASE_URL') : undefined;
  const apiKey = compatible ? requiredEnv(process.env, 'LLM_API_KEY') : undefined;
  const result = await runBench({ ...config, makeModel: () => {
    const options = { model: modelId, pricing: config.pricing };
    if (config.provider === 'openai') return openAIModel(options);
    if (compatible) return openAICompatibleModel({ ...options, baseURL: baseURL!, apiKey: apiKey! });
    return anthropicModel(options);
  } });
  if (result.errors.length || result.skipped.length || result.records.some(r => r.status !== 'completed')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch(error => {
    // Only our validation messages are safe to print; SDK/DB errors can contain credentials.
    const message = error instanceof Error && /^(Required:|Invalid |Missing environment variable:|STRIPE_SECRET_KEY requires|Unknown --only id\.)/.test(error.message)
      ? error.message : 'Bench failed; earlier run logs are preserved.';
    console.error(message);
    process.exitCode = 1;
  });
}
