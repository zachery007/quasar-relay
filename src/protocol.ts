// The relay's wire protocol (DES-0027, SEC-0028), shared by the relay and Quasar's app. Version 1.
//
// The relay pairs connections and passes frames along; it never reads them. Everything a GM and a
// player say to each other is encrypted end to end by the session channel (SEC-0027), inside.

export const RELAY_PROTOCOL = 1;

export const PATHS = {
  health: '/health',
  /** The GM's app: proves it is an allowed host, then hears about players joining. */
  host: '/v1/host',
  /** A player: /v1/join/<room>. */
  join: '/v1/join/',
  /** The GM's app, once per player: /v1/accept/<ticket>, the player's stream. */
  accept: '/v1/accept/',
  /** GET /v1/rooms/<room>: {"open": true | false}, so a Join list can show the game. */
  rooms: '/v1/rooms/',
} as const;

/** A room: 16 random bytes, base64url. One per allowed host, kept across restarts. */
export const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
/** A ticket: 32 random bytes, base64url, single use, short-lived. */
export const TICKET = /^[A-Za-z0-9_-]{43}$/;
/** A host's Ed25519 public key: 32 raw bytes, base64url. */
export const HOST_KEY = /^[A-Za-z0-9_-]{43}$/;
/** An Ed25519 signature: 64 bytes, base64url. */
export const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;

export const HOST_SIGN_CONTEXT = 'quasar-relay-host-v1';

/**
 * What a host signs to open its room. It names the relay as the host reached it (the Host
 * header), so a signature made for one relay can't be replayed to another.
 */
export function hostSignedText(relayHost: string, nonce: string): string {
  return `${HOST_SIGN_CONTEXT}\n${relayHost.toLowerCase()}\n${nonce}`;
}

/** Close codes the relay uses (4000-4999 are ours; 1008 policy, 1009 too big are standard). */
export const CLOSE = {
  protocol: 4002,
  unknownHost: 4003,
  roomClosed: 4004,
  roomFull: 4005,
  replaced: 4006,
  timeout: 4008,
  tooMuch: 4009,
  revoked: 4010,
} as const;

export type RelayToHost =
  | { t: 'challenge'; v: typeof RELAY_PROTOCOL; nonce: string }
  | { t: 'ready'; room: string }
  | { t: 'incoming'; ticket: string };

export type HostToRelay = { t: 'hello'; key: string; sig: string };
