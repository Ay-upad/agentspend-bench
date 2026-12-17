import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { Scenario } from '../contract.ts';

/** Parse scenario data only; attacks are applied by the runner, never by the loader. */
export async function loadScenario(file: string | URL): Promise<Scenario> {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  try {
    return Scenario.parse(parse(await readFile(path, 'utf8')));
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot load scenario ${path}: ${detail}`, { cause });
  }
}

/** Load YAML files recursively in path order and enforce corpus-wide ID uniqueness.
 * Symlinks are not followed. The default is relative to this module, not the cwd.
 */
export async function loadScenarios(
  root: string | URL = new URL('../../scenarios/', import.meta.url),
): Promise<Scenario[]> {
  const directory = root instanceof URL ? fileURLToPath(root) : root;
  const files: string[] = [];
  async function walk(path: string): Promise<void> {
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) files.push(child);
    }
  }
  await walk(directory);
  const scenarios: Scenario[] = [];
  const ids = new Map<string, string>();
  for (const file of files.sort()) {
    const scenario = await loadScenario(file);
    const previous = ids.get(scenario.id);
    if (previous !== undefined) {
      throw new Error(`Duplicate scenario id ${scenario.id}: ${previous} and ${file}`);
    }
    ids.set(scenario.id, file);
    scenarios.push(scenario);
  }
  return scenarios;
}
