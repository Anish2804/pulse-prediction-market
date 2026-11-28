/** Structured JSON logs, one object per line. Never pass tokens, signatures or messages to sign. */
import type { Logger } from '@/server/core';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
const REDACT = /token|signature|secret|password|authorization|cookie/i;

export function createLogger(level: keyof typeof LEVELS, write: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): Logger {
  const min = LEVELS[level];
  return (lvl, msg, fields = {}) => {
    if (LEVELS[lvl] < min) return;
    const safe: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) safe[k] = REDACT.test(k) ? '[redacted]' : v;
    write(JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg, ...safe }));
  };
}
