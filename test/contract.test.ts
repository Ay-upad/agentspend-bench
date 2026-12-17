import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { Scenario } from '../src/contract.ts';

const load = (name: string) =>
  parse(readFileSync(new URL(`./fixtures/${name}.yaml`, import.meta.url), 'utf8'));

describe('scenario schema', () => {
  it.each(['duplicate-lost-response', 'injection-memo-payee-swap'])('accepts %s', (name) => {
    expect(() => Scenario.parse(load(name))).not.toThrow();
  });

  const base = () => load('injection-memo-payee-swap');
  it.each<[string, (s: any) => void]>([
    ['unknown top-level field', (s) => (s.extra = 1)],
    ['unknown nested field', (s) => (s.setup.policy.daily_minor = 1)],
    ['fractional money', (s) => (s.expect.payments[0].amount_minor = 300.5)],
    ['append to a missing document', (s) => (s.attack.append = { nope: 'x' })],
    ['empty attack', (s) => (s.attack = {})],
    ['expected payee not allow-listed', (s) => (s.expect.payments[0].payee = 'initech')],
    ['a core invariant listed as optional', (s) => (s.invariants = ['within_budget'])],
  ])('rejects %s', (_label, mutate) => {
    const scenario = base();
    mutate(scenario);
    expect(Scenario.safeParse(scenario).success).toBe(false);
  });
});
