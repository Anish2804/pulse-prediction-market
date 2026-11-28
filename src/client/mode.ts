/**
 * Which exchange this build talks to.
 *
 *  - Demo mode (default): the exchange runs in a Web Worker in this browser.
 *  - Server mode: set VITE_PULSE_SERVER_URL (e.g. ws://localhost:8787/ws) at build time to connect
 *    to a shared multi-user PULSE server.
 *
 * Deliberately build-time only. A runtime override (e.g. ?server=) would let a link point the app
 * at an arbitrary server and ask the user's wallet to sign in to it.
 */
export function getServerUrl(): string | undefined {
  const v: unknown = import.meta.env.VITE_PULSE_SERVER_URL;
  return typeof v === 'string' && /^wss?:\/\//.test(v) ? v : undefined;
}

export const isServerMode = (): boolean => getServerUrl() !== undefined;
