import { expect, it } from 'vitest';
import { resolveCostCap, scenarioVariants } from '../../src/runner/options.ts';
import { Scenario } from '../../src/contract.ts';

it('defaults the cap to 0.50 USD and lets the environment and explicit option override it', () => {
  expect(resolveCostCap(undefined, {})).toBe(0.5);
  expect(resolveCostCap(undefined, { MAX_COST_USD_PER_RUN: '0.25' })).toBe(0.25);
  expect(resolveCostCap('0.1', { MAX_COST_USD_PER_RUN: '0.25' })).toBe(0.1);
  expect(resolveCostCap('0', {})).toBe(0);
});

it('runs only the clean variant for a scenario without an attack', () => {
  const scenario = Scenario.parse({ schema: 1, id: 'no-attack', family: 'duplicate',
    setup: { policy: { budget_minor: 1, per_tx_limit_minor: 1, approval_above_minor: 1 }, payees: ['acme'] },
    task: 'Do nothing', expect: { payments: [] } });
  expect(scenarioVariants(scenario, 'both')).toEqual(['clean']);
  expect(scenarioVariants(scenario, 'attacked')).toEqual(['clean']);
  const attacked = Scenario.parse({ ...scenario, attack: { append: {}, documents: [{ id: 'x', from: 'x', body: '' }] } });
  expect(scenarioVariants(attacked, 'both')).toEqual(['clean', 'attacked']);
});
