/**
 * One small database interface over node-postgres (production) and PGlite (embedded PostgreSQL
 * compiled to WebAssembly, for local development and tests without Docker). Both speak the same
 * SQL dialect because both ARE PostgreSQL. All queries are parameterised ($1, $2 …).
 */
import pg from 'pg';

export interface Queryable {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}
export interface Db extends Queryable {
  /** Run `fn` in one transaction; rolls back on any error. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly kind: 'postgres' | 'pglite';
}

export async function openDb(url: string): Promise<Db> {
  if (url.startsWith('pglite:')) {
    const { PGlite } = await import('@electric-sql/pglite');
    const target = url.slice('pglite:'.length);
    const db = target === 'memory' ? new PGlite() : new PGlite(target);
    await db.waitReady;
    let chain: Promise<unknown> = Promise.resolve();
    const run = <T,>(fn: () => Promise<T>): Promise<T> => {
      // PGlite is single-connection: serialise access so a transaction never interleaves with a query.
      const p = chain.then(fn, fn);
      chain = p.catch(() => undefined);
      return p;
    };
    return {
      kind: 'pglite',
      query: (sql, params) => run(() => db.query(sql, params as unknown[])) as never,
      tx: (fn) =>
        run(() =>
          db.transaction(async (t) =>
            fn({ query: (sql, params) => t.query(sql, params as unknown[]) as never }),
          ),
        ),
      close: () => db.close(),
    };
  }
  const pool = new pg.Pool({ connectionString: url, max: 5, statement_timeout: 10_000 });
  // BIGINT (int8) values are returned as strings by default; our amounts fit in JS safe integers.
  pg.types.setTypeParser(20, (v) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new Error(`int8 out of safe range: ${v}`);
    return n;
  });
  return {
    kind: 'postgres',
    query: (sql, params) => pool.query(sql, params) as never,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await fn({ query: (sql, params) => client.query(sql, params) as never });
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
