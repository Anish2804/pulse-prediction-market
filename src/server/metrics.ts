/**
 * Minimal Prometheus-style metrics (counters, gauges, histograms) with text exposition.
 * Used by the Node server's /metrics endpoint and by the in-browser System panel.
 * Kept dependency-free because the same core runs in a Web Worker.
 */

type Labels = Record<string, string>;
const key = (l: Labels) =>
  Object.keys(l)
    .sort()
    .map((k) => `${k}="${String(l[k]).replace(/["\\\n]/g, '_')}"`)
    .join(',');

class Counter {
  values = new Map<string, number>();
  constructor(readonly name: string, readonly help: string) {}
  inc(labels: Labels = {}, by = 1) {
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels: Labels = {}) {
    return this.values.get(key(labels)) ?? 0;
  }
  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [k, v] of this.values) lines.push(`${this.name}${k ? `{${k}}` : ''} ${v}`);
    return lines.join('\n');
  }
}

class Gauge {
  values = new Map<string, number>();
  constructor(readonly name: string, readonly help: string) {}
  set(v: number, labels: Labels = {}) {
    this.values.set(key(labels), v);
  }
  add(by: number, labels: Labels = {}) {
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels: Labels = {}) {
    return this.values.get(key(labels)) ?? 0;
  }
  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const [k, v] of this.values) lines.push(`${this.name}${k ? `{${k}}` : ''} ${v}`);
    return lines.join('\n');
  }
}

class Histogram {
  private series = new Map<string, { counts: number[]; sum: number; count: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: number[],
  ) {}
  observe(v: number, labels: Labels = {}) {
    const k = key(labels);
    let s = this.series.get(k);
    if (!s) this.series.set(k, (s = { counts: this.buckets.map(() => 0), sum: 0, count: 0 }));
    for (let i = 0; i < this.buckets.length; i++) if (v <= this.buckets[i]!) s.counts[i]!++;
    s.sum += v;
    s.count++;
  }
  /** Approximate quantile from bucket counts (upper bound of the bucket). */
  quantile(q: number, labels: Labels = {}) {
    const s = this.series.get(key(labels));
    if (!s || s.count === 0) return 0;
    const target = q * s.count;
    for (let i = 0; i < this.buckets.length; i++) if (s.counts[i]! >= target) return this.buckets[i]!;
    return Number.POSITIVE_INFINITY;
  }
  stats(labels: Labels = {}) {
    const s = this.series.get(key(labels));
    return { count: s?.count ?? 0, mean: s && s.count ? s.sum / s.count : 0 };
  }
  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [k, s] of this.series) {
      const pre = k ? `${k},` : '';
      this.buckets.forEach((b, i) => lines.push(`${this.name}_bucket{${pre}le="${b}"} ${s.counts[i]}`));
      lines.push(`${this.name}_bucket{${pre}le="+Inf"} ${s.count}`);
      lines.push(`${this.name}_sum${k ? `{${k}}` : ''} ${s.sum}`);
      lines.push(`${this.name}_count${k ? `{${k}}` : ''} ${s.count}`);
    }
    return lines.join('\n');
  }
}

const MS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 1000];

export function createMetrics() {
  const m = {
    rpcTotal: new Counter('pulse_rpc_total', 'RPC requests by method and result code'),
    rpcMs: new Histogram('pulse_rpc_duration_ms', 'RPC handling time in milliseconds (includes commit wait in server mode)', MS),
    ordersTotal: new Counter('pulse_orders_total', 'Order submissions by outcome (accepted, rejected code, duplicate)'),
    matchMs: new Histogram('pulse_match_duration_ms', 'Engine time to validate and match one order, milliseconds', MS),
    tradesTotal: new Counter('pulse_trades_total', 'Trades executed'),
    engineEvents: new Counter('pulse_engine_events_total', 'Engine change events'),
    messagesOut: new Counter('pulse_messages_sent_total', 'Messages sent to clients by kind'),
    tickMs: new Histogram('pulse_sim_tick_duration_ms', 'Simulation tick time, milliseconds', MS),
    flushMs: new Histogram('pulse_flush_duration_ms', 'Fan-out flush time, milliseconds', MS),
    sessions: new Gauge('pulse_sessions', 'Connected client sessions'),
    authedSessions: new Gauge('pulse_sessions_authenticated', 'Connected sessions bound to an account'),
    commitMs: new Histogram('pulse_db_commit_duration_ms', 'PostgreSQL group-commit duration, milliseconds', MS),
    commitBatch: new Histogram('pulse_db_commit_commands', 'Commands per group commit', [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000]),
    commitFailures: new Counter('pulse_db_commit_failures_total', 'Failed group commits (each triggers recovery)'),
    invalidMessages: new Counter('pulse_invalid_messages_total', 'Client messages rejected by schema validation'),
  };
  return {
    ...m,
    render: () => Object.values(m).map((x) => x.render()).join('\n\n') + '\n',
  };
}
export type Metrics = ReturnType<typeof createMetrics>;
