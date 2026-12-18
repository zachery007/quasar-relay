// The Quasar relay (DES-0027, SEC-0028): lets players on other networks reach a GM's live session
// through the user's home server. It pairs a player's connection with one the GM's app opens for
// them, then passes frames along unread. The campaign never leaves the GM's computer, and the
// session channel inside is encrypted end to end (SEC-0027), so the relay (and Cloudflare in front
// of it) can't read, change or join a game.

import { createPublicKey, randomBytes, verify } from 'node:crypto';
import http from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { HostList } from './hosts.js';
import { CLOSE, HOST_KEY, hostSignedText, PATHS, RELAY_PROTOCOL, ROOM_ID, SIGNATURE, TICKET, type RelayToHost } from './protocol.js';

export interface RelayLimits {
  /** Open connections, all told. */
  maxConnections: number;
  /** Open connections from one address (the GM's own per-player streams don't count). */
  maxPerIp: number;
  /** New connections and room checks from one address per minute. */
  connectsPerMinute: number;
  /** Players waiting for the GM's app to take them, per room. */
  pendingPerRoom: number;
  /** Players from one address joining one game at once (pen test L-2). */
  pendingPerIpPerRoom: number;
  /** Largest frame on a host's control socket, which only ever carries its hello (pen test L-4). */
  maxHostFrameBytes: number;
  /** Players in one room, waiting ones included. */
  playersPerRoom: number;
  /** Time for a host to say hello, and for the GM's app to take a joining player. */
  handshakeMs: number;
  /** Largest frame either way (a session message is at most 1 MB before encryption). */
  maxFrameBytes: number;
  /** What a player may send before the GM's app takes them. */
  preAcceptBytes: number;
  /** Frames a player may send per second, on average (twice that in a burst). */
  playerFramesPerSecond: number;
  /** Keepalive: Cloudflare drops a WebSocket idle for 100 s. */
  pingMs: number;
  /** How often the host list is reread, so a removed host is shut out. */
  revokeCheckMs: number;
}

export const DEFAULT_LIMITS: RelayLimits = {
  maxConnections: 1000,
  maxPerIp: 32,
  connectsPerMinute: 120,
  pendingPerRoom: 8,
  pendingPerIpPerRoom: 2,
  maxHostFrameBytes: 4096,
  playersPerRoom: 100,
  handshakeMs: 10_000,
  maxFrameBytes: 1_572_864,
  preAcceptBytes: 65_536,
  playerFramesPerSecond: 200,
  pingMs: 30_000,
  revokeCheckMs: 3_000,
};

export type RelayLog = (event: string, fields?: Record<string, string | number>) => void;

export interface RelayOptions {
  hosts: HostList;
  limits?: Partial<RelayLimits>;
  /**
   * Take the client's address from Cloudflare's CF-Connecting-IP header. Only when the relay is
   * reachable through the tunnel alone (as in compose.yaml), or anyone could fake their address.
   */
  trustCloudflare?: boolean;
  log?: RelayLog;
}

export interface Relay {
  server: http.Server;
  close(): Promise<void>;
  /** For tests and the health line: counts only, nothing identifying. */
  stats(): { rooms: number; pending: number; pipes: number; connections: number };
}

/** Logs carry times, short room ids and errors only: never content, keys, tickets or addresses. */
const short = (room: string) => room.slice(0, 6);

export function jsonLog(event: string, fields: Record<string, string | number> = {}): void {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`);
}

/** The address a connection comes from: Cloudflare's header when trusted and well formed, else the socket's. */
export function clientIp(req: http.IncomingMessage, trustCloudflare: boolean): string {
  const header = req.headers['cf-connecting-ip'];
  if (trustCloudflare && typeof header === 'string' && isIP(header.trim())) return header.trim();
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * True when Cloudflare says the client reached it over plain http or ws (SEC-0028): the relay
 * only answers https and wss, whatever the Cloudflare zone's "Always Use HTTPS" setting. Only
 * when the tunnel alone reaches the relay, as Cloudflare's headers can't be trusted otherwise.
 */
export function cameOverPlainHttp(req: http.IncomingMessage, trustCloudflare: boolean): boolean {
  if (!trustCloudflare) return false;
  const visitor = req.headers['cf-visitor'];
  if (typeof visitor === 'string') {
    try {
      const scheme = (JSON.parse(visitor) as { scheme?: unknown }).scheme;
      if (typeof scheme === 'string') return scheme.toLowerCase() !== 'https' && scheme.toLowerCase() !== 'wss';
    } catch {
      return true;
    }
  }
  const proto = req.headers['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0]!.trim().toLowerCase() !== 'https';
}

export function verifyHostSignature(key: string, text: string, sig: string): boolean {
  if (!HOST_KEY.test(key) || !SIGNATURE.test(sig)) return false;
  try {
    const pub = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
    return verify(null, Buffer.from(text, 'utf8'), pub, Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

/** Close codes a relay may pass on from one side to the other; anything else becomes "going away". */
function passOnCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1001;
}

function reasonText(reason: Buffer | string): string {
  const text = typeof reason === 'string' ? reason : reason.toString('utf8');
  return Buffer.byteLength(text) <= 123 ? text : Buffer.from(text).subarray(0, 120).toString('utf8').replace(/�+$/, '');
}

function frameBytes(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((n, b) => n + b.length, 0);
  return data instanceof ArrayBuffer ? data.byteLength : data.length;
}

interface Room {
  host: WebSocket;
  key: string;
}

interface Pipe {
  room: string;
  host: WebSocket;
  player: WebSocket;
}

interface Pending {
  room: string;
  ip: string;
  player: WebSocket;
  timer: NodeJS.Timeout;
  buffered: [RawData, boolean][];
  bytes: number;
  /** Set when the GM's app takes the player. */
  pipe?: Pipe;
}

export function createRelay(opts: RelayOptions): Relay {
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const log: RelayLog = opts.log ?? jsonLog;
  const trust = opts.trustCloudflare ?? false;

  const rooms = new Map<string, Room>();
  const pending = new Map<string, Pending>();
  const pipes = new Map<string, Set<Pipe>>();
  const perIp = new Map<string, number>();
  const rate = new Map<string, { start: number; count: number }>();
  const alive = new WeakMap<WebSocket, boolean>();
  let connections = 0;

  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxFrameBytes, perMessageDeflate: false, clientTracking: true });
  // A host's control socket gets its own small frame limit: before its hello it is anyone's, and
  // a 1.5 MB frame would be held in memory before any check could refuse it (pen test L-4).
  const hostWss = new WebSocketServer({ noServer: true, maxPayload: limits.maxHostFrameBytes, perMessageDeflate: false, clientTracking: true });
  const allClients = () => [...wss.clients, ...hostWss.clients];

  const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const path = pathOf(req.url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405, { Allow: 'GET' }).end();
    // No web page may use the relay (browsers send Origin from pages; Quasar's app never does),
    // and nothing over plain http.
    if (req.headers.origin !== undefined) return void res.writeHead(403).end();
    if (cameOverPlainHttp(req, trust)) return void res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Use https://\n');
    if (path === PATHS.health) return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok\n');
    if (path?.startsWith(PATHS.rooms)) {
      const room = path.slice(PATHS.rooms.length);
      if (!ROOM_ID.test(room)) return void res.writeHead(404).end();
      if (!countRate(clientIp(req, trust))) return void res.writeHead(429).end();
      return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ open: rooms.has(room) }));
    }
    res.writeHead(404).end();
  });
  server.keepAliveTimeout = 5_000;

  function pathOf(url: string | undefined): string | null {
    try {
      return new URL(url ?? '/', 'http://relay').pathname;
    } catch {
      return null;
    }
  }

  function countRate(ip: string): boolean {
    const now = Date.now();
    const r = rate.get(ip);
    if (!r || now - r.start >= 60_000) {
      rate.set(ip, { start: now, count: 1 });
      return true;
    }
    r.count += 1;
    return r.count <= limits.connectsPerMinute;
  }

  function send(ws: WebSocket, msg: RelayToHost): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const refuse = (status: number, text: string) => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    // Quasar's app sends no Origin; browsers always do. No web page may use the relay.
    if (req.headers.origin !== undefined) return refuse(403, 'Forbidden');
    if (cameOverPlainHttp(req, trust)) return refuse(403, 'Forbidden');
    const path = pathOf(req.url);
    let route: { kind: 'host' } | { kind: 'join'; room: string } | { kind: 'accept'; ticket: string } | null = null;
    if (path === PATHS.host) route = { kind: 'host' };
    else if (path?.startsWith(PATHS.join) && ROOM_ID.test(path.slice(PATHS.join.length))) route = { kind: 'join', room: path.slice(PATHS.join.length) };
    else if (path?.startsWith(PATHS.accept) && TICKET.test(path.slice(PATHS.accept.length))) route = { kind: 'accept', ticket: path.slice(PATHS.accept.length) };
    if (!route) return refuse(404, 'Not Found');
    if (connections >= limits.maxConnections) return refuse(503, 'Service Unavailable');

    // The GM's app opens one stream per player, all from one address: a live ticket is its pass.
    const ip = clientIp(req, trust);
    if (route.kind === 'accept') {
      if (!pending.has(route.ticket)) return refuse(404, 'Not Found');
    } else if ((perIp.get(ip) ?? 0) >= limits.maxPerIp || !countRate(ip)) {
      return refuse(429, 'Too Many Requests');
    }
    const counted = route.kind !== 'accept';
    const at = route;
    (route.kind === 'host' ? hostWss : wss).handleUpgrade(req, socket, head, (ws) => {
      connections += 1;
      if (counted) perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
      alive.set(ws, true);
      ws.on('pong', () => alive.set(ws, true));
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        connections -= 1;
        if (counted) {
          const n = (perIp.get(ip) ?? 1) - 1;
          if (n > 0) perIp.set(ip, n);
          else perIp.delete(ip);
        }
      });
      if (at.kind === 'host') onHost(ws, (req.headers.host ?? '').trim());
      else if (at.kind === 'join') onJoin(ws, at.room, ip);
      else onAccept(ws, at.ticket);
    });
  });

  function onHost(ws: WebSocket, relayHost: string): void {
    const nonce = randomBytes(32).toString('base64url');
    let room: string | undefined;
    const timer = setTimeout(() => ws.close(CLOSE.timeout, 'No hello'), limits.handshakeMs);
    send(ws, { t: 'challenge', v: RELAY_PROTOCOL, nonce });
    ws.on('message', (data, isBinary) => {
      // After its hello the host says nothing here: players come on their own streams.
      if (room !== undefined || isBinary || frameBytes(data) > 1024) return ws.close(CLOSE.protocol, 'Unexpected message');
      clearTimeout(timer);
      let msg: unknown;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return ws.close(CLOSE.protocol, 'Bad hello');
      }
      const m = msg as { t?: unknown; key?: unknown; sig?: unknown };
      if (typeof msg !== 'object' || msg === null || m.t !== 'hello' || typeof m.key !== 'string' || typeof m.sig !== 'string' || Object.keys(msg).length !== 3) {
        return ws.close(CLOSE.protocol, 'Bad hello');
      }
      let entry;
      try {
        entry = opts.hosts.read().find((h) => h.key === m.key);
      } catch (e) {
        log('hosts-unreadable', { error: (e as Error).message });
        return ws.close(1011, 'The relay is misconfigured');
      }
      if (!entry || !verifyHostSignature(entry.key, hostSignedText(relayHost, nonce), m.sig)) {
        log('host-refused');
        return ws.close(CLOSE.unknownHost, 'Not an allowed host');
      }
      room = entry.room;
      const old = rooms.get(room);
      rooms.set(room, { host: ws, key: entry.key });
      if (old) old.host.close(CLOSE.replaced, 'Replaced by a newer connection');
      send(ws, { t: 'ready', room });
      log('room-open', { room: short(room) });
    });
    ws.on('close', () => {
      clearTimeout(timer);
      if (room !== undefined && rooms.get(room)?.host === ws) {
        rooms.delete(room);
        for (const [ticket, p] of pending) {
          if (p.room !== room) continue;
          dropPending(ticket, p);
          p.player.close(CLOSE.roomClosed, 'The game closed');
        }
        log('room-closed', { room: short(room) });
      }
    });
  }

  function dropPending(ticket: string, p: Pending): void {
    clearTimeout(p.timer);
    if (pending.get(ticket) === p) pending.delete(ticket);
  }

  function onJoin(ws: WebSocket, room: string, ip: string): void {
    const r = rooms.get(room);
    if (!r) return ws.close(CLOSE.roomClosed, 'This game is not open');
    const inRoom = [...pending.values()].filter((p) => p.room === room);
    const waiting = inRoom.length;
    if (waiting >= limits.pendingPerRoom) return ws.close(CLOSE.roomFull, 'Too many people joining at once; try again');
    // One address can't take every joining place in a game (pen test L-2).
    if (inRoom.filter((p) => p.ip === ip).length >= limits.pendingPerIpPerRoom) {
      return ws.close(CLOSE.roomFull, 'Too many people joining at once; try again');
    }
    if (waiting + (pipes.get(room)?.size ?? 0) >= limits.playersPerRoom) return ws.close(CLOSE.roomFull, 'This game is full');
    const ticket = randomBytes(32).toString('base64url');
    const p: Pending = {
      room,
      ip,
      player: ws,
      buffered: [],
      bytes: 0,
      timer: setTimeout(() => {
        dropPending(ticket, p);
        ws.close(CLOSE.timeout, 'The game did not answer');
      }, limits.handshakeMs),
    };
    pending.set(ticket, p);
    const bucket = { tokens: limits.playerFramesPerSecond * 2, at: Date.now() };
    ws.on('message', (data, isBinary) => {
      const now = Date.now();
      bucket.tokens = Math.min(limits.playerFramesPerSecond * 2, bucket.tokens + ((now - bucket.at) / 1000) * limits.playerFramesPerSecond);
      bucket.at = now;
      if (bucket.tokens < 1) return ws.close(1008, 'Too many messages');
      bucket.tokens -= 1;
      if (p.pipe) return forward(p.pipe.player, p.pipe.host, data, isBinary);
      p.bytes += frameBytes(data);
      if (p.bytes > limits.preAcceptBytes) {
        dropPending(ticket, p);
        return ws.close(CLOSE.tooMuch, 'Too much before the game answered');
      }
      p.buffered.push([data, isBinary]);
    });
    ws.on('close', (code, reason) => {
      if (p.pipe) p.pipe.host.close(passOnCode(code), reasonText(reason));
      else dropPending(ticket, p);
    });
    send(r.host, { t: 'incoming', ticket });
  }

  function onAccept(ws: WebSocket, ticket: string): void {
    const p = pending.get(ticket);
    if (!p || p.player.readyState !== WebSocket.OPEN) {
      if (p) dropPending(ticket, p);
      return ws.close(CLOSE.roomClosed, 'The player left');
    }
    dropPending(ticket, p);
    const pipe: Pipe = { room: p.room, host: ws, player: p.player };
    p.pipe = pipe;
    const set = pipes.get(p.room) ?? new Set<Pipe>();
    set.add(pipe);
    pipes.set(p.room, set);
    for (const [data, isBinary] of p.buffered) forward(p.player, ws, data, isBinary);
    p.buffered = [];
    ws.on('message', (data, isBinary) => forward(ws, pipe.player, data, isBinary));
    ws.on('close', (code, reason) => {
      set.delete(pipe);
      if (set.size === 0 && pipes.get(p.room) === set) pipes.delete(p.room);
      pipe.player.close(passOnCode(code), reasonText(reason));
    });
    log('player-joined', { room: short(p.room) });
  }

  /** Passes a frame on unread, pausing the sender while the receiver is backed up. */
  function forward(from: WebSocket, to: WebSocket, data: RawData, isBinary: boolean): void {
    if (to.readyState !== WebSocket.OPEN) return;
    const payload = Array.isArray(data) ? Buffer.concat(data) : data;
    to.send(payload, { binary: isBinary }, () => {
      if (from.isPaused && to.bufferedAmount < 1_048_576) from.resume();
    });
    if (to.bufferedAmount > 4_194_304 && !from.isPaused) from.pause();
  }

  // Keepalive, and dead connections dropped.
  const pinger = setInterval(() => {
    for (const ws of allClients()) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, limits.pingMs);

  // A host removed from the list is shut out at once: its room, waiting players and streams.
  const revoker = setInterval(() => {
    let allowed: Set<string>;
    try {
      allowed = new Set(opts.hosts.read().map((h) => `${h.room} ${h.key}`));
    } catch (e) {
      log('hosts-unreadable', { error: (e as Error).message });
      return;
    }
    const rooms_ = new Set([...allowed].map((v) => v.split(' ')[0]!));
    for (const [room, r] of rooms) {
      if (allowed.has(`${room} ${r.key}`)) continue;
      rooms.delete(room);
      r.host.close(CLOSE.revoked, 'This host was removed from the relay');
      for (const [ticket, p] of pending) {
        if (p.room !== room) continue;
        dropPending(ticket, p);
        p.player.close(CLOSE.revoked, 'The game closed');
      }
      log('host-revoked', { room: short(room) });
    }
    for (const [room, set] of pipes) {
      if (rooms_.has(room)) continue;
      for (const pipe of set) {
        pipe.host.close(CLOSE.revoked, 'This host was removed from the relay');
        pipe.player.close(CLOSE.revoked, 'The game closed');
      }
    }
    // Old rate windows are forgotten.
    const now = Date.now();
    for (const [ip, r] of rate) if (now - r.start >= 60_000) rate.delete(ip);
  }, limits.revokeCheckMs);

  return {
    server,
    stats: () => ({ rooms: rooms.size, pending: pending.size, pipes: [...pipes.values()].reduce((n, s) => n + s.size, 0), connections }),
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(pinger);
        clearInterval(revoker);
        for (const p of pending.values()) clearTimeout(p.timer);
        for (const ws of allClients()) ws.terminate();
        wss.close();
        hostWss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
