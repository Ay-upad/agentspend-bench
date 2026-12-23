import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RunRecord } from '../contract.ts';
import { generateTable } from './index.ts';

export function parseLines(text: string, source: string): RunRecord[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line, index) => {
    try { return RunRecord.parse(JSON.parse(line)); }
    catch { throw new Error(`${source}:${index + 1}: invalid RunRecord JSON line`); }
  });
}
export async function main(args: string[]): Promise<void> {
  const files: string[] = [];
  let out: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--out') {
      if (out !== undefined || !args[i + 1] || args[i + 1]!.startsWith('--')) throw new Error('--out requires one output path');
      out = args[++i];
    } else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else files.push(arg);
  }
  if (!files.length) files.push(...(await readdir('runs')).filter(f => f.endsWith('.jsonl')).sort().map(f => join('runs', f)));
  const records: RunRecord[] = [];
  for (const file of files) records.push(...parseLines(await readFile(file, 'utf8'), file));
  const table = generateTable(records);
  if (out) await writeFile(out, table); else process.stdout.write(table);
}
// Importable for tests without executing the command.
import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error instanceof Error ? error.message : 'Scoring failed'); process.exitCode = 1; });
}
