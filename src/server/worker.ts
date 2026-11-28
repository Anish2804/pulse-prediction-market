/// <reference lib="webworker" />
/**
 * Web Worker entry: hosts the ExchangeServer off the main thread.
 * The UI thread never runs matching, simulation or persistence work, so rendering stays smooth.
 */
import { PriceFeed } from './feed';
import type { ClientMessage, ServerMessage } from './protocol';
import { ExchangeServer, type PersistedState } from './server';
import { clearState, loadState, saveState } from './storage';
import type { FetchLike } from './receipts';

declare const self: DedicatedWorkerGlobalScope;

export type WorkerInit = { t: 'init'; feed: 'auto' | 'sim'; seed?: number };
export type WorkerControl = WorkerInit | { t: 'persist' } | { t: 'reset' };

const TICK_MS = 250;
const FLUSH_MS = 100;
const PERSIST_MS = 2_000;

let server: ExchangeServer | undefined;
let feed: PriceFeed | undefined;
const queue: ClientMessage[] = [];
const timers: ReturnType<typeof setInterval>[] = [];

const post = (msg: ServerMessage) => self.postMessage(msg);

async function persist() {
  if (!server || !server.dirty) return;
  server.dirty = false;
  const t0 = performance.now();
  try {
    await saveState(server.snapshot());
    server.notePersist(performance.now() - t0, 0);
  } catch (e) {
    server.dirty = true;
    console.warn('[pulse-worker] persist failed', e);
  }
}

async function start(init: WorkerInit) {
  let restored: PersistedState | undefined;
  try {
    restored = await loadState<PersistedState>();
  } catch {
    restored = undefined;
  }
  feed = new PriceFeed({ live: init.feed === 'auto', onChange: () => server?.markFeedDirty() });
  feed.start();
  server = new ExchangeServer({
    send: post,
    feed,
    restored,
    fetchImpl: ((url, i) => fetch(url, i)) as FetchLike,
    ...(init.seed !== undefined ? { seed: init.seed } : {}),
  });
  // Save the freshly bootstrapped world right away: market ids for live matches and Up/Down rounds
  // are time-based, so a reload before the first timed save would otherwise boot a different world
  // and break links to the markets the user just saw.
  server.dirty = true;
  void persist();
  let last = Date.now();
  timers.push(
    setInterval(() => {
      const now = Date.now();
      server?.tick(now - last);
      last = now;
    }, TICK_MS),
    setInterval(() => server?.flush(), FLUSH_MS),
    setInterval(() => void persist(), PERSIST_MS),
  );
  for (const m of queue.splice(0)) server.handle(m);
}

self.onmessage = (ev: MessageEvent<ClientMessage | WorkerControl>) => {
  const msg = ev.data;
  if (msg.t === 'init') return void start(msg);
  if (msg.t === 'persist') return void persist();
  if (msg.t === 'reset') {
    for (const t of timers) clearInterval(t);
    feed?.stop();
    server = undefined;
    void clearState().finally(() => post({ t: 'res', id: -1, ok: true, result: { reset: true } }));
    return;
  }
  if (!server) {
    queue.push(msg);
    return;
  }
  server.handle(msg);
  // A user's own action must survive an immediate reload, so persist right after it instead of
  // waiting for the 2s timer (the timer still covers bot/simulation changes).
  if (msg.t === 'rpc' && USER_MUTATIONS.has(msg.method)) schedulePersistSoon();
};

const USER_MUTATIONS = new Set(['placeOrder', 'cancelOrder', 'cancelAll', 'deposit', 'authVerify', 'authLogout', 'registerReceipt', 'forceResolve']);
let soon: ReturnType<typeof setTimeout> | undefined;
function schedulePersistSoon() {
  clearTimeout(soon);
  soon = setTimeout(() => void persist(), 30);
}
