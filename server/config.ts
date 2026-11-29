/** Environment-driven configuration. Nothing secret has a default; nothing secret is logged. */

export interface Config {
  port: number;
  host: string;
  /** `postgres://…` for PostgreSQL, `pglite:memory` or `pglite:<dir>` for embedded Postgres (dev/test). */
  databaseUrl: string;
  allowedOrigins: string[];
  feed: 'auto' | 'sim';
  demoControls: boolean;
  signupGrantMicro: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  metricsToken: string | undefined;
  checkpointEvery: number;
  commitIntervalMs: number;
  verifyReceipts: boolean;
  orderBurst: number;
  orderPerSecond: number;
  rpcBurst: number;
  simTakers: boolean;
  rpcPerSecond: number;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const int = (k: string, d: number) => {
    const v = env[k];
    if (v === undefined || v === '') return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${k} must be a non-negative integer`);
    return n;
  };
  const origins = (env.PULSE_ALLOWED_ORIGINS ?? 'http://localhost:5173,http://localhost:4173')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const o of origins) if (!/^https?:\/\/[^/]+$/.test(o)) throw new Error(`PULSE_ALLOWED_ORIGINS entry is not an origin: ${o}`);
  const level = env.LOG_LEVEL ?? 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(level)) throw new Error('LOG_LEVEL must be debug|info|warn|error');
  return {
    port: int('PORT', 8787),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: env.DATABASE_URL ?? 'pglite:memory',
    allowedOrigins: origins,
    feed: env.PULSE_FEED === 'sim' ? 'sim' : 'auto',
    demoControls: env.PULSE_DEMO_CONTROLS === '1',
    signupGrantMicro: int('PULSE_SIGNUP_GRANT_USDC', 1_000) * 1_000_000,
    logLevel: level as Config['logLevel'],
    metricsToken: env.METRICS_TOKEN || undefined,
    checkpointEvery: int('PULSE_CHECKPOINT_EVERY', 5_000),
    commitIntervalMs: int('PULSE_COMMIT_INTERVAL_MS', 20),
    verifyReceipts: env.PULSE_VERIFY_RECEIPTS !== '0',
    orderBurst: int('PULSE_ORDER_BURST', 12),
    orderPerSecond: int('PULSE_ORDER_PER_SECOND', 6),
    rpcBurst: int('PULSE_RPC_BURST', 120),
    simTakers: env.PULSE_SIM_TAKERS !== '0',
    rpcPerSecond: int('PULSE_RPC_PER_SECOND', 60),
  };
}
