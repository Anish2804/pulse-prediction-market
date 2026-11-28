/**
 * WebSocket transport for server mode (loaded only when VITE_PULSE_SERVER_URL is set).
 *
 *  - Reconnects with exponential backoff + full jitter (0.5 s → 30 s cap), forever.
 *  - Heartbeat: `ping` every 10 s; no inbound traffic for 25 s ⇒ assume a dead connection, reconnect.
 *  - Every inbound message is validated (ServerMessageSchema) before the client sees it.
 *  - Messages sent while connecting are buffered and flushed on open. After a reconnect the
 *    ExchangeClient resubscribes every channel, so state always recovers from fresh snapshots.
 *  - The session token (if signed in) is re-sent on every open, re-binding the new connection.
 */
import type { ClientMessage, ServerMessage } from '@/server/protocol';
import { ServerMessageSchema } from '@/server/schemas';
import type { Transport, TransportStatus } from './exchangeClient';

const PING_MS = 10_000;
const DEAD_MS = 25_000;
const BACKOFF_MIN = 500;
const BACKOFF_MAX = 30_000;

export function createWebSocketTransport(url: string): Transport & { setAuthToken(token: string | null): void } {
  let ws: WebSocket | undefined;
  let onMsg: ((m: ServerMessage) => void) | undefined;
  let onStatus: ((s: TransportStatus) => void) | undefined;
  let buffer: string[] = [];
  let attempt = 0;
  let closed = false;
  let lastInbound = Date.now();
  let token: string | null = null;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let everOpened = false;

  const sendRaw = (text: string) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(text);
    else if (buffer.length < 500) buffer.push(text);
  };

  const connect = () => {
    if (closed) return;
    ws = new WebSocket(url);
    ws.onopen = () => {
      attempt = 0;
      lastInbound = Date.now();
      if (token) ws!.send(JSON.stringify({ t: 'auth', token } satisfies ClientMessage));
      onStatus?.(everOpened ? 'reconnected' : 'open');
      everOpened = true;
      const pending = buffer;
      buffer = [];
      for (const t of pending) ws!.send(t);
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (Date.now() - lastInbound > DEAD_MS) {
          ws?.close(4000, 'heartbeat timeout');
          return;
        }
        ws?.send(JSON.stringify({ t: 'ping', ts: Date.now() } satisfies ClientMessage));
      }, PING_MS);
    };
    ws.onmessage = (ev: MessageEvent) => {
      lastInbound = Date.now();
      let raw: unknown;
      try {
        raw = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const parsed = ServerMessageSchema.safeParse(raw);
      if (!parsed.success) {
        console.warn('[pulse] dropped invalid server message');
        return;
      }
      onMsg?.(parsed.data as ServerMessage);
    };
    ws.onclose = () => {
      clearInterval(pingTimer);
      if (closed) return;
      onStatus?.('down');
      // Full jitter: random delay in [0, min(cap, base·2^attempt)] spreads reconnect storms.
      const ceiling = Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** attempt++);
      retryTimer = setTimeout(connect, Math.max(BACKOFF_MIN, Math.random() * ceiling));
    };
    ws.onerror = () => ws?.close();
  };

  connect();

  return {
    send: (msg) => sendRaw(JSON.stringify(msg)),
    onMessage: (cb) => {
      onMsg = cb;
    },
    onStatus: (cb) => {
      onStatus = cb;
    },
    setAuthToken(t) {
      token = t;
      if (t && ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'auth', token: t } satisfies ClientMessage));
    },
    close: () => {
      closed = true;
      clearInterval(pingTimer);
      clearTimeout(retryTimer);
      ws?.close(1000, 'client closed');
    },
  };
}
