/**
 * Runtime validation at the protocol boundary (zod).
 *
 * TypeScript types disappear at runtime; anything arriving over postMessage or a WebSocket is
 * untrusted until it parses. The exchange validates every client message here before dispatch,
 * and the WebSocket client validates every server envelope before applying it.
 * The engine still re-validates business rules (price range, limits, balances): these schemas
 * reject malformed shapes, the engine rejects invalid trades.
 */
import { z } from 'zod';
import type { RpcMethod } from './protocol';

const id = z.string().min(1).max(128);
const outcome = z.enum(['YES', 'NO']);
const micro = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const cents = z.int().min(1).max(99);
const shares = z.int().min(1).max(10_000_000);
const base58 = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]+$/);
const clientOrderId = z.string().min(8).max(64).regex(/^[\w:.-]+$/);

const placeOrder = z.strictObject({
  clientOrderId,
  marketId: id,
  outcome,
  side: z.enum(['BUY', 'SELL']),
  type: z.enum(['LIMIT', 'MARKET']),
  price: cents.optional(),
  shares: shares.optional(),
  amountMicro: micro.optional(),
});

/** Params schema per RPC method. `undefined` params are normalised to `{}`. */
export const RPC_PARAMS: Record<RpcMethod, z.ZodType> = {
  listMarkets: z.object({}).strict().optional(),
  getMarket: z.strictObject({ idOrSlug: z.string().min(1).max(200) }),
  getHistory: z.strictObject({ marketId: id, range: z.enum(['1H', '6H', '1D', '1W', 'ALL']) }),
  placeOrder,
  cancelOrder: z.strictObject({ orderId: id }),
  replaceOrder: z.strictObject({ orderId: id, clientOrderId, price: cents.optional(), shares: shares.optional() }),
  cancelAll: z.strictObject({ marketId: id.optional() }),
  getPortfolio: z.object({}).strict().optional(),
  deposit: z.strictObject({ amountMicro: micro }),
  leaderboard: z.strictObject({ by: z.enum(['pnl', 'volume']) }),
  authNonce: z.strictObject({ address: base58.min(32).max(44), origin: z.url().max(200) }),
  authVerify: z.strictObject({ address: base58.min(32).max(44), message: z.string().min(1).max(2000), signature: z.array(z.int().min(0).max(255)).length(64) }),
  authSession: z.strictObject({ token: z.string().min(1).max(128) }),
  authLogout: z.strictObject({ token: z.string().min(1).max(128) }),
  receiptPayload: z.strictObject({ tradeId: id }),
  registerReceipt: z.strictObject({ token: z.string().min(1).max(128), tradeId: id, signature: base58.min(64).max(90) }),
  listReceipts: z.object({}).strict().optional(),
  setIntensity: z.strictObject({ intensity: z.enum(['calm', 'normal', 'busy', 'stress']) }),
  forceResolve: z.strictObject({ marketId: id, outcome: z.enum(['YES', 'NO', 'VOID']) }),
  resetDemo: z.object({}).strict().optional(),
  stats: z.object({}).strict().optional(),
};

const channel = z.string().regex(/^(ticker|account|feed|book:[\w.-]{1,128}|trades:[\w.-]{1,128})$/);

export const ClientMessageSchema = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('rpc'), id: z.int().min(0), method: z.enum(Object.keys(RPC_PARAMS) as [RpcMethod, ...RpcMethod[]]), params: z.unknown().optional() }),
  z.strictObject({ t: z.literal('sub'), channel }),
  z.strictObject({ t: z.literal('unsub'), channel }),
  z.strictObject({ t: z.literal('auth'), token: z.string().min(1).max(128) }),
  z.strictObject({ t: z.literal('ping'), ts: z.number() }),
]);

/** Envelope validation for the client (payload shapes are owned by the server's types). */
export const ServerMessageSchema = z.union([
  z.object({ t: z.literal('res'), id: z.int(), ok: z.literal(true), result: z.unknown() }),
  z.object({ t: z.literal('res'), id: z.int(), ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
  z.object({ t: z.literal('snap'), channel, seq: z.int().min(1), data: z.unknown() }),
  z.object({ t: z.literal('delta'), channel, seq: z.int().min(1), data: z.unknown() }),
  z.object({ t: z.literal('ready'), serverTime: z.number(), restored: z.boolean(), mode: z.enum(['demo', 'server']).optional() }),
  z.object({ t: z.literal('pong'), ts: z.number() }),
  z.object({ t: z.literal('authed'), accountId: z.string().nullable() }),
]);

export function formatZodError(e: z.ZodError): string {
  const first = e.issues[0];
  if (!first) return 'Invalid request.';
  const path = first.path.join('.');
  return `Invalid request${path ? ` (${path})` : ''}: ${first.message}`;
}
