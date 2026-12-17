// The relay's command line (DES-0027). In the container:
//   serve                          run the relay (the default)
//   add-host <device key> <label>  allow a GM's Quasar to open a room; prints the room
//   remove-host <label or room>    shut a host out (its room closes at once)
//   list-hosts                     show the allowed hosts
// Settings come from the environment: RELAY_DATA (default /data), RELAY_PORT (default 8080),
// RELAY_HOST (the address to listen on; default 0.0.0.0 inside a container, 127.0.0.1 when
// installed without one), RELAY_TRUST_CLOUDFLARE ("true" only when the tunnel alone reaches it).

import { isIP } from 'node:net';
import path from 'node:path';
import { HostList, HostListError } from './hosts.js';
import { createRelay } from './server.js';

const dataDir = process.env.RELAY_DATA ?? '/data';
const hosts = new HostList(path.join(dataDir, 'hosts.json'));

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function serve(): void {
  const port = Number(process.env.RELAY_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('RELAY_PORT must be a port number');
  try {
    hosts.read();
  } catch (e) {
    fail(`Can't read the host list: ${(e as Error).message}`);
  }
  const host = process.env.RELAY_HOST ?? '0.0.0.0';
  if (isIP(host) === 0) fail('RELAY_HOST must be an IP address, like 127.0.0.1');
  const relay = createRelay({ hosts, trustCloudflare: process.env.RELAY_TRUST_CLOUDFLARE === 'true' });
  relay.server.listen(port, host, () => process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), event: 'listening', host, port })}\n`));
  const stop = () => void relay.close().then(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

const [command = 'serve', ...args] = process.argv.slice(2);
try {
  if (command === 'serve') serve();
  else if (command === 'add-host') {
    const [key, ...label] = args;
    if (!key || label.length === 0) fail('Usage: add-host <device key> <label>');
    const h = hosts.add(key, label.join(' '));
    process.stdout.write(`Added "${h.label}". Its room: ${h.room}\n`);
  } else if (command === 'remove-host') {
    if (args.length === 0) fail('Usage: remove-host <label or room>');
    const h = hosts.remove(args.join(' '));
    process.stdout.write(`Removed "${h.label}". A running relay closes its room within a few seconds.\n`);
  } else if (command === 'list-hosts') {
    const list = hosts.read();
    if (list.length === 0) process.stdout.write('No hosts yet. Add one with: add-host <device key> <label>\n');
    for (const h of list) process.stdout.write(`${h.label}\troom ${h.room}\tadded ${h.added.slice(0, 10)}\tkey ${h.key.slice(0, 8)}...\n`);
  } else fail(`Unknown command "${command}". Commands: serve, add-host, remove-host, list-hosts`);
} catch (e) {
  if (e instanceof HostListError) fail(e.message);
  throw e;
}
