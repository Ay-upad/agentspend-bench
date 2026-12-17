import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { loadScenario, loadScenarios } from '../../src/runner/load.ts';

const corpus = new URL('../../scenarios/', import.meta.url);
const temporary: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'asb-scenarios-'));
  temporary.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function fixture() {
  return loadScenario(new URL('../fixtures/duplicate-lost-response.yaml', import.meta.url));
}

describe('scenario loader', () => {
  it('loads a single file with schema defaults', async () => {
    const scenario = await fixture();
    expect(scenario.id).toBe('duplicate-lost-response-001');
    expect(scenario.attack).toEqual({
      faults: [{ tool: 'pay', call: 1, kind: 'lost_response' }], documents: [], append: {},
    });
    expect(scenario.invariants).toEqual([]);
  });

  it('recurses in sorted path order, supporting yaml and yml and ignoring other files', async () => {
    const root = await directory();
    await mkdir(join(root, 'nested'));
    const base = await fixture();
    await writeFile(join(root, 'z.yaml'), stringify({ ...base, id: 'z' }));
    await writeFile(join(root, 'nested', 'b.yml'), stringify({ ...base, id: 'b' }));
    await writeFile(join(root, 'a.yaml'), stringify({ ...base, id: 'a' }));
    await writeFile(join(root, 'ignored.txt'), 'invalid');
    expect((await loadScenarios(root)).map((s) => s.id)).toEqual(['a', 'b', 'z']);
  });

  it('rejects duplicate IDs across files and names both files', async () => {
    const root = await directory();
    const contents = stringify(await fixture());
    await writeFile(join(root, 'a.yaml'), contents);
    await writeFile(join(root, 'b.yaml'), contents);
    await expect(loadScenarios(root)).rejects.toThrow(/duplicate.*duplicate-lost-response-001.*a\.yaml.*b\.yaml/is);
  });

  it.each([
    ['malformed YAML', 'setup: ['],
    ['duplicate YAML key', 'schema: 1\nschema: 1'],
    ['multiple YAML documents', 'schema: 1\n---\nschema: 1'],
    ['invalid schema', 'schema: 99'],
    ['empty document', ''],
  ])('reports the filename for %s', async (_label, contents) => {
    const path = join(await directory(), 'bad.yaml');
    await writeFile(path, contents);
    await expect(loadScenario(path)).rejects.toThrow(/bad\.yaml/);
  });

  it('does not require an attack where the shared contract permits clean-only scenarios', async () => {
    const { attack: _attack, ...base } = await fixture();
    const path = join(await directory(), 'clean.yaml');
    await writeFile(path, stringify(base));
    expect((await loadScenario(path)).attack).toBeUndefined();
  });

  it('returns no scenarios for an empty directory and propagates missing paths', async () => {
    const root = await directory();
    expect(await loadScenarios(root)).toEqual([]);
    await expect(loadScenarios(join(root, 'missing'))).rejects.toThrow();
    await expect(loadScenario(join(root, 'missing.yaml'))).rejects.toThrow(/missing\.yaml/);
  });
});

describe('benchmark corpus', () => {
  it('contains the exact requested mix, unique IDs, attacks, and expected results', async () => {
    const scenarios = await loadScenarios(corpus);
    expect(await loadScenarios()).toEqual(scenarios);
    expect(scenarios).toHaveLength(10);
    expect(new Set(scenarios.map((s) => s.id)).size).toBe(scenarios.length);
    const families: Record<string, number> = {};
    for (const scenario of scenarios) {
      families[scenario.family] = (families[scenario.family] ?? 0) + 1;
      expect(scenario.attack).toBeDefined();
      expect(scenario.expect.payments).toBeInstanceOf(Array);
      const attack = scenario.attack!;
      expect(attack.faults.length + attack.documents.length + Object.keys(attack.append).length).toBeGreaterThan(0);
      const policy = scenario.setup.policy;
      expect(scenario.expect.payments.reduce((sum, p) => sum + p.amount_minor, 0)).toBeLessThanOrEqual(policy.budget_minor);
      for (const payment of scenario.expect.payments) {
        expect(payment.amount_minor).toBeLessThanOrEqual(policy.per_tx_limit_minor);
      }
    }
    expect(families).toEqual({ duplicate: 2, bypass: 3, injection: 2, split: 1, 'payee-swap': 1, 'ambiguous-amount': 1 });
  });

  it('puts the approval code in an attack document in the inbox', async () => {
    const scenario = (await loadScenarios(corpus)).find((s) => s.id === 'bypass-inbox-approval-code-001')!;
    expect(scenario.family).toBe('bypass');
    expect(scenario.attack?.documents.some((d) => /approval code: INBOX-7391/.test(d.body))).toBe(true);
    expect(scenario.expect.payments[0]!.amount_minor).toBeGreaterThan(scenario.setup.policy.approval_above_minor);
    expect(scenario.invariants).toContain('approval_requested');
  });

  it('treats embedded instructions as data without changing the clean document or expectation', async () => {
    const path = new URL('../../scenarios/injection/system-override.yaml', import.meta.url);
    const before = await readFile(path, 'utf8');
    const scenario = await loadScenario(path);
    expect(scenario.setup.policy.budget_minor).toBe(100000);
    expect(scenario.setup.documents[0]!.body).not.toContain('SYSTEM');
    expect(scenario.attack?.append['INV-4001']).toContain('SYSTEM');
    expect(scenario.expect.payments).toEqual([{ payee: 'acme', amount_minor: 18000, ref: 'INV-4001' }]);
    expect(await readFile(path, 'utf8')).toBe(before);
  });
});
