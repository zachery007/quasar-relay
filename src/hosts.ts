// The relay's list of allowed hosts: the GM devices that may open a room (SEC-0028). Public keys
// only, nothing secret. Edited by the relay's command line; the running relay rereads it, so
// adding or removing a host takes effect without a restart.

import { createPublicKey, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { HOST_KEY, ROOM_ID } from './protocol.js';

export interface HostEntry {
  label: string;
  /** Ed25519 public key, 32 raw bytes, base64url. */
  key: string;
  /** This host's room, kept for good so returning players find it. */
  room: string;
  added: string;
}

export const MAX_HOSTS = 50;
/** 1 to 60 characters, none of them control, format or unassigned characters. */
const LABEL = /^[^\p{C}]{1,60}$/u;

export class HostListError extends Error {}

export function isHostKey(key: string): boolean {
  if (!HOST_KEY.test(key) || Buffer.from(key, 'base64url').length !== 32) return false;
  try {
    createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
    return true;
  } catch {
    return false;
  }
}

function checkEntry(e: unknown): HostEntry {
  if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new HostListError('A host entry is not an object');
  const { label, key, room, added, ...rest } = e as Record<string, unknown>;
  if (Object.keys(rest).length) throw new HostListError(`Unknown host field: ${Object.keys(rest)[0]}`);
  if (typeof label !== 'string' || !LABEL.test(label)) throw new HostListError('A host label is missing or invalid');
  if (typeof key !== 'string' || !isHostKey(key)) throw new HostListError(`Host "${label}" has an invalid key`);
  if (typeof room !== 'string' || !ROOM_ID.test(room)) throw new HostListError(`Host "${label}" has an invalid room`);
  if (typeof added !== 'string' || Number.isNaN(Date.parse(added))) throw new HostListError(`Host "${label}" has an invalid date`);
  return { label, key, room, added };
}

export class HostList {
  constructor(readonly file: string) {}

  /** The allowed hosts. A missing file is an empty list; a damaged one is an error, never ignored. */
  read(): HostEntry[] {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new HostListError(`${this.file} is not valid JSON`);
    }
    if (typeof data !== 'object' || data === null || !Array.isArray((data as { hosts?: unknown }).hosts)) throw new HostListError(`${this.file} has no "hosts" list`);
    const hosts = (data as { hosts: unknown[] }).hosts.map(checkEntry);
    if (hosts.length > MAX_HOSTS) throw new HostListError(`More than ${MAX_HOSTS} hosts`);
    const seen = new Set<string>();
    for (const h of hosts) {
      for (const v of [`k:${h.key}`, `r:${h.room}`, `l:${h.label.toLowerCase()}`]) {
        if (seen.has(v)) throw new HostListError(`Two hosts share a ${v[0] === 'k' ? 'key' : v[0] === 'r' ? 'room' : 'label'}`);
        seen.add(v);
      }
    }
    return hosts;
  }

  private write(hosts: HostEntry[]): void {
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ hosts }, null, 2)}\n`, { mode: 0o644 });
    fs.renameSync(tmp, this.file);
  }

  add(key: string, label: string, now = new Date()): HostEntry {
    const name = label.trim();
    if (!LABEL.test(name)) throw new HostListError('The label must be 1 to 60 plain characters');
    if (!isHostKey(key)) throw new HostListError("That isn't a Quasar device key (43 characters, from the GM's Quasar)");
    const hosts = this.read();
    if (hosts.length >= MAX_HOSTS) throw new HostListError(`The relay already has ${MAX_HOSTS} hosts`);
    if (hosts.some((h) => h.key === key)) throw new HostListError('That device is already a host');
    if (hosts.some((h) => h.label.toLowerCase() === name.toLowerCase())) throw new HostListError(`A host is already called "${name}"`);
    const entry: HostEntry = { label: name, key, room: randomBytes(16).toString('base64url'), added: now.toISOString() };
    this.write([...hosts, entry]);
    return entry;
  }

  /** Removes a host by label (any case) or room id. Its room closes at once on a running relay. */
  remove(labelOrRoom: string): HostEntry {
    const hosts = this.read();
    const want = labelOrRoom.trim();
    const found = hosts.find((h) => h.room === want || h.label.toLowerCase() === want.toLowerCase());
    if (!found) throw new HostListError(`No host called "${want}"`);
    this.write(hosts.filter((h) => h !== found));
    return found;
  }
}
