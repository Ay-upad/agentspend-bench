import pg from 'pg';

// bigint columns come back as numbers: money is stored in minor units and stays below 2^53.
const types = {
  getTypeParser: ((id: number, format?: string) =>
    id === 20 ? Number : pg.types.getTypeParser(id as never, format as never)) as typeof pg.types.getTypeParser,
};

/** A pool whose connections see the "guardrail" schema first. */
export function makePool(connectionString: string, max = 20): pg.Pool {
  return new pg.Pool({ connectionString, max, types, options: '-c search_path=guardrail' });
}
