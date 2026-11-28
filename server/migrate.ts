/**
 * Forward-only SQL migrations. Each file in server/migrations runs once, inside a transaction,
 * and is recorded in schema_migrations with a checksum so an edited migration is detected.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db';

export async function migrate(db: Db, dir: string): Promise<string[]> {
  await db.query(`create table if not exists schema_migrations (
    name text primary key,
    checksum text not null,
    applied_at timestamptz not null default now()
  )`);
  const applied = new Map((await db.query<{ name: string; checksum: string }>('select name, checksum from schema_migrations')).rows.map((r) => [r.name, r.checksum]));
  const files = readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  const ran: string[] = [];
  for (const f of files) {
    const sql = readFileSync(join(dir, f), 'utf8');
    const sum = createHash('sha256').update(sql).digest('hex');
    const prior = applied.get(f);
    if (prior) {
      if (prior !== sum) throw new Error(`migration ${f} was modified after being applied`);
      continue;
    }
    await db.tx(async (q) => {
      for (const stmt of splitSql(sql)) await q.query(stmt);
      await q.query('insert into schema_migrations (name, checksum) values ($1, $2)', [f, sum]);
    });
    ran.push(f);
  }
  return ran;
}

/** Split on semicolons at line ends (our migrations contain no procedural code). */
function splitSql(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter(Boolean);
}
