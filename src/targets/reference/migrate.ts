import { readdir, readFile } from 'node:fs/promises';
import type pg from 'pg';

const DIR = new URL('./migrations/', import.meta.url);
const LOCK = 727001; // arbitrary; stops two processes migrating at once

export async function migrate(pool: pg.Pool): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1)', [LOCK]);
    await c.query('CREATE SCHEMA IF NOT EXISTS guardrail');
    await c.query('CREATE TABLE IF NOT EXISTS guardrail.schema_migrations (name text PRIMARY KEY)');
    const done = new Set((await c.query('SELECT name FROM guardrail.schema_migrations')).rows.map((r) => r.name));
    for (const name of (await readdir(DIR)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      await c.query('BEGIN');
      try {
        await c.query(await readFile(new URL(name, DIR), 'utf8'));
        await c.query('INSERT INTO guardrail.schema_migrations(name) VALUES ($1)', [name]);
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
    c.release();
  }
}
