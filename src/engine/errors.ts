export type EngineErrorCode =
  | 'MARKET_NOT_FOUND'
  | 'MARKET_NOT_OPEN'
  | 'INVALID_PRICE'
  | 'INVALID_SIZE'
  | 'BELOW_MIN_ORDER'
  | 'ABOVE_MAX_ORDER'
  | 'INSUFFICIENT_BALANCE'
  | 'INSUFFICIENT_SHARES'
  | 'NO_LIQUIDITY'
  | 'PRICE_MOVED'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_CANCELLABLE'
  | 'FORBIDDEN'
  | 'ACCOUNT_NOT_FOUND'
  | 'AUTH_NONCE_INVALID'
  | 'AUTH_SIGNATURE_INVALID'
  | 'AUTH_MESSAGE_INVALID'
  | 'UNAUTHENTICATED'
  | 'RECEIPT_DUPLICATE'
  | 'RECEIPT_INVALID'
  | 'RATE_LIMITED'
  | 'INTERNAL';

/** A business-rule failure with a stable machine-readable code and a human message. */
export class EngineError extends Error {
  readonly code: EngineErrorCode;
  constructor(code: EngineErrorCode, message: string) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
  }
}

export function isEngineError(e: unknown): e is EngineError {
  return e instanceof EngineError;
}
