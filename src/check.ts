// Checks a running relay the way a player's Quasar reaches it: `relay.cjs check <hostname>`.
// Read-only and needs no keys: it only knocks on the doors and checks each one answers as it
// should. Run it on the server or any computer with Node; through Cloudflare it tests the whole
// path (DNS, the tunnel, WebSockets, the relay).

import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { WebSocket } from 'ws';
import { CLOSE, PATHS } from './protocol.js';

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  /** What to do when it fails. */
  fix?: string;
}

const TIMEOUT_MS = 10_000;

/** "relay.example.com", "https://relay.example.com/..." or, for tests, "http://127.0.0.1:8080". */
export function relayBase(target: string): URL | null {
  const t = target.trim();
  if (!t || /\s/.test(t)) return null;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(t) ? t : `https://${t}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return new URL(url.origin);
  } catch {
    return null;
  }
}

interface WsOutcome {
  opened: boolean;
  first?: string;
  code?: number;
  reason?: string;
  status?: number;
  error?: string;
  timedOut?: boolean;
}

function knock(url: string, opts: { headers?: Record<string, string>; onFirst?: (ws: WebSocket) => void } = {}): Promise<WsOutcome> {
  return new Promise((resolve) => {
    const out: WsOutcome = { opened: false };
    const ws = new WebSocket(url, { headers: opts.headers, handshakeTimeout: TIMEOUT_MS });
    const done = () => {
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => {
      out.timedOut = true;
      ws.terminate();
      done();
    }, TIMEOUT_MS + 2_000);
    ws.on('open', () => (out.opened = true));
    ws.on('message', (data) => {
      if (out.first !== undefined) return;
      out.first = String(data);
      if (opts.onFirst) opts.onFirst(ws);
      else ws.close(1000);
    });
    ws.on('unexpected-response', (_req, res) => {
      out.status = res.statusCode;
      res.resume();
      ws.terminate();
      done();
    });
    ws.on('close', (code, reason) => {
      out.code = code;
      out.reason = String(reason);
      done();
    });
    ws.on('error', (e) => (out.error = e.message));
  });
}

const describe = (o: WsOutcome) =>
  o.status !== undefined ? `HTTP ${o.status}` : o.timedOut ? 'no answer' : o.code !== undefined ? `closed ${o.code}${o.reason ? ` "${o.reason}"` : ''}` : (o.error ?? 'no answer');

export async function checkRelay(target: string, log: (r: CheckResult) => void = () => {}): Promise<CheckResult[]> {
  const base = relayBase(target);
  const results: CheckResult[] = [];
  const note = (r: CheckResult) => {
    results.push(r);
    log(r);
  };
  if (!base) {
    note({ name: 'Address', ok: false, detail: `"${target}" isn't a hostname`, fix: 'Give the public hostname, like relay.example.com' });
    return results;
  }
  const http = base.origin;
  const wsBase = http.replace(/^http/, 'ws');
  const get = (path: string, init: RequestInit = {}) => fetch(`${http}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
  const room = () => randomBytes(16).toString('base64url');

  if (isIP(base.hostname) === 0 && base.hostname !== 'localhost') {
    try {
      const found = await lookup(base.hostname, { all: true });
      note({ name: 'The name resolves', ok: true, detail: found.map((a) => a.address).join(', ') });
    } catch (e) {
      note({ name: 'The name resolves', ok: false, detail: (e as NodeJS.ErrnoException).code ?? String(e), fix: "Check the tunnel's public hostname in Cloudflare (step 3), and the spelling." });
      return results;
    }
  }

  try {
    const r = await get(PATHS.health);
    const body = await r.text();
    const ok = r.status === 200 && body.trim() === 'ok';
    note({
      name: 'Health page says ok',
      ok,
      detail: `HTTP ${r.status}${r.headers.get('server') ? `, server ${r.headers.get('server')}` : ''}`,
      ...(ok ? {} : { fix: r.status === 502 || r.status === 530 ? "Cloudflare can't reach the relay: check `docker compose ps` and that the hostname's URL is relay:8080." : 'Something other than the relay answered. Check the tunnel hostname and any Cloudflare challenge on it.' }),
    });
    if (!ok) return results;
  } catch (e) {
    note({ name: 'Health page says ok', ok: false, detail: (e as Error).message, fix: 'Nothing answered. Is the tunnel running (`docker compose ps`)?' });
    return results;
  }

  if (base.protocol === 'https:') {
    try {
      const r = await fetch(`http://${base.host}${PATHS.health}`, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
      await r.arrayBuffer();
      const ok = r.status === 403 || (r.status >= 300 && r.status < 400);
      note({ name: 'Plain http:// refused or sent to https', ok, detail: `HTTP ${r.status}`, ...(ok ? {} : { fix: 'Update the relay (see Updating): it refuses plain http behind Cloudflare.' }) });
    } catch (e) {
      note({ name: 'Plain http:// refused or sent to https', ok: true, detail: `no plain http (${(e as Error).message})` });
    }
  }

  const status = async (path: string, init: RequestInit = {}) => {
    try {
      const r = await get(path, init);
      await r.arrayBuffer();
      return r.status;
    } catch {
      return 0;
    }
  };
  let s = await status('/no-such-page');
  note({ name: 'Unknown pages are 404', ok: s === 404, detail: `HTTP ${s}` });
  s = await status(PATHS.health, { headers: { Origin: 'https://example.com' } });
  note({ name: 'Web pages (browsers) refused', ok: s === 403, detail: `HTTP ${s}`, ...(s === 403 ? {} : { fix: 'Update the relay (see Updating).' }) });
  try {
    const r = await get(`${PATHS.rooms}${room()}`);
    const body = await r.text();
    const ok = r.status === 200 && /"open"\s*:\s*false/.test(body);
    note({ name: 'An unknown game reads as closed', ok, detail: `HTTP ${r.status} ${body.slice(0, 40)}` });
  } catch (e) {
    note({ name: 'An unknown game reads as closed', ok: false, detail: (e as Error).message });
  }

  const host = await knock(`${wsBase}${PATHS.host}`);
  let challenge: { t?: unknown; v?: unknown; nonce?: unknown } | null = null;
  try {
    challenge = JSON.parse(host.first ?? 'null');
  } catch {
    challenge = null;
  }
  const wsOk = !!challenge && challenge.t === 'challenge' && challenge.v === 1 && typeof challenge.nonce === 'string';
  note({
    name: 'WebSockets get through to the relay',
    ok: wsOk,
    detail: wsOk ? 'host challenge received' : describe(host),
    ...(wsOk ? {} : { fix: 'Check that WebSockets are on for the zone (Cloudflare: Network → WebSockets) and nothing challenges the hostname.' }),
  });
  if (wsOk) {
    const stranger = await knock(`${wsBase}${PATHS.host}`, {
      onFirst: (ws) => ws.send(JSON.stringify({ t: 'hello', key: randomBytes(32).toString('base64url'), sig: randomBytes(64).toString('base64url') })),
    });
    note({ name: 'An unknown computer cannot host', ok: stranger.code === CLOSE.unknownHost, detail: describe(stranger) });
    const join = await knock(`${wsBase}${PATHS.join}${room()}`);
    note({ name: 'Joining a closed game is refused', ok: join.code === CLOSE.roomClosed, detail: describe(join) });
    const browser = await knock(`${wsBase}${PATHS.host}`, { headers: { Origin: 'https://example.com' } });
    note({ name: 'Browser WebSockets refused', ok: browser.status === 403, detail: describe(browser) });
  }
  return results;
}
