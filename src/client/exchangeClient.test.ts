import { describe, expect, it, vi } from 'vitest';
import type { ClientMessage, ServerMessage } from '@/server/protocol';
import { ClientRpcError, ExchangeClient, type Transport } from './exchangeClient';

function fakeTransport() {
  const sent: ClientMessage[] = [];
  let cb: (m: ServerMessage) => void = () => {};
  const t: Transport = { send: (m) => sent.push(m), onMessage: (c) => (cb = c), close: () => {} };
  return { t, sent, push: (m: ServerMessage) => cb(m) };
}

const handler = () => ({ onSnapshot: vi.fn(), onDelta: vi.fn() });

describe('ExchangeClient', () => {
  it('applies a snapshot then in-order deltas', () => {
    const { t, push } = fakeTransport();
    const c = new ExchangeClient(t);
    const h = handler();
    c.subscribe('ticker', h);
    push({ t: 'snap', channel: 'ticker', seq: 1, data: { a: 1 } });
    push({ t: 'delta', channel: 'ticker', seq: 2, data: { a: 2 } });
    push({ t: 'delta', channel: 'ticker', seq: 3, data: { a: 3 } });
    c.drain();
    expect(h.onSnapshot).toHaveBeenCalledWith({ a: 1 });
    expect(h.onDelta.mock.calls.map((x) => x[0])).toEqual([{ a: 2 }, { a: 3 }]);
  });

  it('detects a sequence gap and resubscribes for a fresh snapshot', () => {
    const { t, sent, push } = fakeTransport();
    const c = new ExchangeClient(t);
    const h = handler();
    c.subscribe('book:m1', h);
    push({ t: 'snap', channel: 'book:m1', seq: 1, data: {} });
    push({ t: 'delta', channel: 'book:m1', seq: 3, data: ['skipped 2'] });
    c.drain();
    expect(h.onDelta).not.toHaveBeenCalled();
    expect(sent.slice(-2)).toEqual([
      { t: 'unsub', channel: 'book:m1' },
      { t: 'sub', channel: 'book:m1' },
    ]);
    expect(c.info.resyncs).toBe(1);
    expect(c.info.state).toBe('resyncing');
    push({ t: 'snap', channel: 'book:m1', seq: 1, data: { fresh: true } });
    c.drain();
    expect(h.onSnapshot).toHaveBeenLastCalledWith({ fresh: true });
    expect(c.info.state).toBe('online');
  });

  it('ignores duplicate/stale deltas', () => {
    const { t, push } = fakeTransport();
    const c = new ExchangeClient(t);
    const h = handler();
    c.subscribe('ticker', h);
    push({ t: 'snap', channel: 'ticker', seq: 5, data: {} });
    push({ t: 'delta', channel: 'ticker', seq: 5, data: 'dup' });
    push({ t: 'delta', channel: 'ticker', seq: 4, data: 'old' });
    c.drain();
    expect(h.onDelta).not.toHaveBeenCalled();
  });

  it('ref-counts subscriptions: one server sub for many components', () => {
    const { t, sent } = fakeTransport();
    const c = new ExchangeClient(t);
    const h = handler();
    const off1 = c.subscribe('ticker', h);
    const off2 = c.subscribe('ticker', h);
    expect(sent.filter((m) => m.t === 'sub')).toHaveLength(1);
    off1();
    expect(sent.filter((m) => m.t === 'unsub')).toHaveLength(0);
    off2();
    expect(sent.filter((m) => m.t === 'unsub')).toHaveLength(1);
  });

  it('resolves and rejects typed RPCs', async () => {
    const { t, sent, push } = fakeTransport();
    const c = new ExchangeClient(t);
    const ok = c.rpc('stats');
    const bad = c.rpc('cancelOrder', { orderId: 'x' });
    const [a, b] = sent as Extract<ClientMessage, { t: 'rpc' }>[];
    push({ t: 'res', id: a!.id, ok: true, result: { tickMsAvg: 1 } });
    push({ t: 'res', id: b!.id, ok: false, error: { code: 'ORDER_NOT_FOUND', message: 'Order not found.' } });
    c.drain();
    await expect(ok).resolves.toMatchObject({ tickMsAvg: 1 });
    await expect(bad).rejects.toBeInstanceOf(ClientRpcError);
    await expect(bad).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });
  });

  it('going offline fails in-flight RPCs; reconnecting resyncs every channel', async () => {
    const { t, sent, push } = fakeTransport();
    const c = new ExchangeClient(t);
    c.subscribe('ticker', handler());
    c.subscribe('account', handler());
    push({ t: 'ready', serverTime: Date.now(), restored: false });
    c.drain();
    const pending = c.rpc('stats');
    c.setNetwork({ offline: true });
    await expect(pending).rejects.toMatchObject({ code: 'DISCONNECTED' });
    expect(c.info.state).toBe('offline');
    await expect(c.rpc('stats')).rejects.toMatchObject({ code: 'DISCONNECTED' });
    const before = sent.length;
    c.setNetwork({ offline: false });
    expect(sent.slice(before).filter((m) => m.t === 'sub').map((m) => (m as { channel: string }).channel)).toEqual(['ticker', 'account']);
    expect(c.info.state).toBe('resyncing');
  });

  it('batches many inbound messages into one drain (one render pass)', () => {
    const { t, push } = fakeTransport();
    const c = new ExchangeClient(t);
    const h = handler();
    c.subscribe('ticker', h);
    push({ t: 'snap', channel: 'ticker', seq: 1, data: {} });
    for (let i = 2; i <= 100; i++) push({ t: 'delta', channel: 'ticker', seq: i, data: i });
    c.drain();
    expect(c.frameStats.frames).toBe(1);
    expect(c.frameStats.maxPerFrame).toBe(100);
    expect(h.onDelta).toHaveBeenCalledTimes(99);
  });
});
