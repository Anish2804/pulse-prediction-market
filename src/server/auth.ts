import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { getBase58Encoder } from '@solana/kit';
import { EngineError } from '@/engine/errors';
import type { Session, SignInChallenge } from './protocol';

/**
 * Wallet sign-in following the Sign-In With Solana (SIWS) message shape.
 *
 * Security properties:
 *  - The SERVER builds the message, so the client cannot choose what gets signed.
 *  - Nonces are random (128-bit), expire after 5 minutes and are deleted on first use (replay protection).
 *  - The signature is verified as Ed25519 over the exact message bytes against the claimed public key.
 *  - Sessions are random bearer tokens with a 24h expiry. They never contain or derive from key material.
 *  - Only SHA-256(token) is stored, so a leaked snapshot or database dump contains no usable tokens.
 */

const NONCE_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 24 * 60 * 60_000;
const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface AuthState {
  nonces: Record<string, { nonce: string; message: string; expiresAt: number }>;
  /** Keyed by SHA-256(token) hex. The stored Session's `token` field is blanked. */
  sessions: Record<string, Session>;
}

export const hashToken = (token: string) => bytesToHex(sha256(new TextEncoder().encode(token)));

export const createAuthState = (): AuthState => ({ nonces: {}, sessions: {} });

function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildSignInMessage(p: { domain: string; origin: string; address: string; nonce: string; issuedAt: number; expiresAt: number }): string {
  return [
    `${p.domain} wants you to sign in with your Solana account:`,
    p.address,
    '',
    'Sign in to PULSE, a simulated prediction-market demo. This is not a transaction and costs nothing.',
    '',
    `URI: ${p.origin}`,
    'Version: 1',
    'Chain ID: devnet',
    `Nonce: ${p.nonce}`,
    `Issued At: ${new Date(p.issuedAt).toISOString()}`,
    `Expiration Time: ${new Date(p.expiresAt).toISOString()}`,
  ].join('\n');
}

export function issueChallenge(state: AuthState, address: string, origin: string, now: number): SignInChallenge {
  if (!ADDRESS_RE.test(address)) throw new EngineError('AUTH_MESSAGE_INVALID', 'That does not look like a Solana address.');
  let domain: string;
  try {
    domain = new URL(origin).host;
  } catch {
    throw new EngineError('AUTH_MESSAGE_INVALID', 'Invalid origin.');
  }
  const nonce = randomHex(16);
  const expiresAt = now + NONCE_TTL_MS;
  const message = buildSignInMessage({ domain, origin, address, nonce, issuedAt: now, expiresAt });
  // One outstanding challenge per address; issuing a new one invalidates the old.
  state.nonces[address] = { nonce, message, expiresAt };
  return { address, nonce, message, expiresAt };
}

export function verifySignIn(state: AuthState, address: string, message: string, signature: Uint8Array, now: number): Session {
  const pending = state.nonces[address];
  if (!pending) throw new EngineError('AUTH_NONCE_INVALID', 'No sign-in request found. Start again.');
  // Single use, whatever happens next.
  delete state.nonces[address];
  if (now > pending.expiresAt) throw new EngineError('AUTH_NONCE_INVALID', 'Sign-in request expired. Start again.');
  if (message !== pending.message) throw new EngineError('AUTH_MESSAGE_INVALID', 'Signed message does not match the request.');
  let publicKey: Uint8Array;
  try {
    publicKey = new Uint8Array(getBase58Encoder().encode(address));
  } catch {
    throw new EngineError('AUTH_MESSAGE_INVALID', 'Invalid address encoding.');
  }
  if (publicKey.length !== 32 || signature.length !== 64) throw new EngineError('AUTH_SIGNATURE_INVALID', 'Malformed signature.');
  let ok: boolean;
  try {
    ok = ed25519.verify(signature, new TextEncoder().encode(message), publicKey);
  } catch {
    ok = false;
  }
  if (!ok) throw new EngineError('AUTH_SIGNATURE_INVALID', 'Signature verification failed.');
  const session: Session = { token: randomHex(32), address, issuedAt: now, expiresAt: now + SESSION_TTL_MS };
  state.sessions[hashToken(session.token)] = { ...session, token: '' };
  return session;
}

export function requireSession(state: AuthState, token: string | undefined, now: number): Session {
  const key = token ? hashToken(token) : undefined;
  const s = key ? state.sessions[key] : undefined;
  if (!s || now > s.expiresAt) {
    if (key) delete state.sessions[key];
    throw new EngineError('UNAUTHENTICATED', 'Connect and sign in with your wallet first.');
  }
  return { ...s, token: token! };
}

export function revokeSession(state: AuthState, token: string) {
  delete state.sessions[hashToken(token)];
}

/** Token bucket rate limiter: `capacity` requests, refilled at `perSecond`. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
  ) {}
  take(key: string, now: number): boolean {
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: now };
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.perSecond);
    b.at = now;
    if (b.tokens < 1) {
      this.buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
    return true;
  }
}
