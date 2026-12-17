# Quasar relay

Lets players on other networks join a GM's live session in [Quasar](#about-this-repository)
through your own server. The campaign never leaves the GM's computer: the relay only pairs
connections and passes encrypted frames along. It can't read, change or join a game, and neither
can Cloudflare in front of it.

Wherever it runs, the relay keeps two private things that are never in this repository:

- its **host list** (`data/hosts.json`), which says which GM computers may open a game;
- the **tunnel token** (`.env`).

Everything else comes from this repository.

## Pick a way to run it

- **A. In a Proxmox container with Docker** (recommended): steps 1 to 7.
- **B. On any Linux machine, NAS or PC that has Docker:** skip step 1, then follow steps 2 to 7.
- **C. Without Docker** (Node and systemd on a Linux machine): see "Install without Docker".

### 1. Make the Proxmox container

In Proxmox, create a container (CT):

- **Template:** Debian 13 (or 12), **unprivileged**.
- **Size:** 1 core, 512 MB memory, 4 GB disk.
- **After creating it:** go to **Options → Features** and tick **nesting** and **keyctl**. Docker
  needs both.

Start the container and open its console, or run `pct enter <CTID>` on the Proxmox host (the
CTID is the container's number in the Proxmox list). Install Docker and its compose plugin by
following Docker's instructions for Debian (docs.docker.com, "Install Docker Engine on Debian").

**Firewall (recommended).** Nothing needs to reach the relay from your network, because the
tunnel connects outwards. In the container's **Firewall → Options**, turn the firewall on and set
the input policy to **DROP**. Then add these output rules, in this order:

1. Allow DNS (port 53) to your resolver.
2. Allow TCP 443 and TCP/UDP 7844 to the internet. These cover GitHub, Docker Hub, npm and
   Cloudflare.
3. Drop 10.0.0.0/8, 172.16.0.0/12 and 192.168.0.0/16, so the container can't reach the rest of
   your home network.

### 2. Get the files

On the server (inside the container):

```sh
apt update && apt install -y git
git clone https://github.com/zachery007/quasar-relay.git /opt/quasar-relay
cd /opt/quasar-relay
mkdir -p data && chown 1000:1000 data
cp .env.example .env && chmod 600 .env
```

The clone needs no GitHub account or password, since the repository is public.

### 3. Make the Cloudflare Tunnel

1. In Cloudflare, go to **Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**.
2. Name it (say `quasar-relay`) and choose **Docker**.
3. Copy the token (the long value after `--token`) into `.env`, after `TUNNEL_TOKEN=`. You can
   edit the file with `nano .env`. This token works for this one tunnel only. Never put a global
   API key here.
4. Add a public hostname to the tunnel:
   - **Hostname:** for example `quasar.<your domain>`;
   - **Service type:** **HTTP**;
   - **URL:** **relay:8080** (for method C, **localhost:8080**).

Quasar's app isn't a browser, so make sure Cloudflare doesn't challenge it on that hostname. If
Bot Fight Mode or a WAF rule shows challenges, add a skip rule for this hostname.

Recommended: in Cloudflare, go to **SSL/TLS → Edge Certificates** and turn on **Always Use
HTTPS**. The relay refuses plain `http://` anyway; this setting sends browsers to `https://`
instead of showing "Use https://".

### 4. Start it

```sh
cd /opt/quasar-relay
docker compose up -d --build   # builds the image here, which takes a minute or two
docker compose ps              # the relay should be "healthy" and cloudflared "running"
```

From any device, even on mobile data, open `https://quasar.<your domain>/health`. It should say
`ok`.

### 5. Check it from outside

Run the relay's own check. It goes out through Cloudflare and back in through the tunnel, the
same way players reach the relay:

```sh
cd /opt/quasar-relay
docker compose exec relay node /app/relay.cjs check quasar.<your domain>
```

It knocks on each door and checks that each one answers as it should:

- the name resolves, and the health page says `ok`;
- plain `http://` is refused;
- unknown pages are 404;
- browsers are refused;
- WebSockets get through Cloudflare;
- an unknown computer can't host;
- joining a game that isn't open is refused.

It needs no keys and changes nothing. It should end with **"10/10 passed. The relay is ready."**
Anything marked FAIL has a line under it saying what to do.

You can run the same check from any computer with Node.js 24 and a clone of this repository:
`npm ci --ignore-scripts && npm run build && node dist/relay.cjs check quasar.<your domain>`.

### 6. Allow the GM's computer to host

1. In Quasar, open **Settings**. Under **This computer's device key**, click **Copy**.
2. On the server, add the key once:

```sh
cd /opt/quasar-relay
docker compose exec relay node /app/relay.cjs add-host <device key> "GM laptop"
docker compose exec relay node /app/relay.cjs list-hosts
docker compose exec relay node /app/relay.cjs remove-host "GM laptop"   # shuts it out at once
```

The label is up to you (at most 60 characters). Players never need adding: the GM's Quasar
admits them with one-time invites.

Quasar's app doesn't use the relay yet: connecting through it comes with live sessions. Until
then, steps 1 to 6 are the whole job. When Quasar can, its Settings will ask for the relay's
address (`https://quasar.<your domain>`).

### 7. Back it up

Copy `data/` and `.env` somewhere safe; they're small. With those two and this repository, the
relay can be rebuilt anywhere.

## Updating

```sh
cd /opt/quasar-relay
git fetch && git log --oneline HEAD..origin/main   # see what's new first, if you like
git pull --ff-only
docker compose up -d --build
docker compose exec relay node /app/relay.cjs check quasar.<your domain>   # 10/10 passed
```

Your `data/` and `.env` stay as they are: git ignores them.

If `git pull` complains about local changes, you edited a tracked file such as `compose.yaml`.
Run `git stash`, pull, then `git stash pop`, or redo your edit.

## Install without Docker

On a Debian or Ubuntu machine. A Proxmox container works too, and doesn't need the nesting
feature.

1. **Install the tools:**
   - Node.js 24 with npm (NodeSource's instructions for Debian);
   - git;
   - cloudflared (Cloudflare's instructions, "Install cloudflared", from the Debian repository).
2. **Get the files and build:**

   ```sh
   git clone https://github.com/zachery007/quasar-relay.git /opt/quasar-relay
   cd /opt/quasar-relay
   npm ci --ignore-scripts && npm run build        # makes dist/relay.cjs
   cp deploy/quasar-relay.service /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now quasar-relay
   curl http://127.0.0.1:8080/health               # ok
   ```

   The service listens only on 127.0.0.1. It runs as a throwaway system user with almost no
   rights, and keeps its host list in `/var/lib/quasar-relay`.
3. **Make the tunnel** as in step 3, choosing **Debian** instead of Docker. Cloudflare shows a
   `cloudflared service install <token>` command: run it. Use **localhost:8080** as the public
   hostname's URL.
4. **Allow the GM's computer:**

   ```sh
   RELAY_DATA=/var/lib/quasar-relay node /opt/quasar-relay/dist/relay.cjs add-host <device key> "GM laptop"
   ```

5. **Check it from outside** (see step 5 above):

   ```sh
   node /opt/quasar-relay/dist/relay.cjs check quasar.<your domain>
   ```

6. **To update later:**

   ```sh
   cd /opt/quasar-relay && git pull --ff-only && npm ci --ignore-scripts && npm run build && systemctl restart quasar-relay
   ```

## Other places it can run

- **Synology (Container Manager) or Unraid:** create a compose project from a clone of this
  repository (method B). Make the `data` folder writable by user 1000.
- **A Windows or Mac PC with Docker Desktop or Podman:** method B works, but the PC must stay on
  while people play.
- **A Raspberry Pi:** method B or method C. Both build on the Pi itself.
- **A server that can't reach GitHub:** clone on another computer and copy the folder over, for
  example `scp -r quasar-relay root@<server>:/opt/`. Then continue from step 2's `cd`. Building
  still needs Docker Hub and npm.

## Moving it to another machine

1. **On the old machine, stop it first.** Run `docker compose down` (or
   `systemctl stop quasar-relay cloudflared`). Two copies running with the same tunnel token
   would both get players and split games.
2. **On the new machine,** set it up with any method above, up to the point of starting it.
3. **Copy the host list and token across:**
   - **Docker:** `data/hosts.json` and `.env`. Then `chown 1000:1000 data/hosts.json`.
   - **Without Docker:** `/var/lib/quasar-relay/hosts.json`. Run
     `cloudflared service install <token>` again with the token from Cloudflare's dashboard.
4. **Start it.**

Players notice nothing. The address stays the same through Cloudflare, and so do the games'
rooms, which live in `hosts.json`.

## Logs

`docker compose logs relay` (or `journalctl -u quasar-relay`) shows connection times, short room
ids and errors. It never shows content, keys, invite codes or addresses. Docker logs are capped
at 30 MB per service.

## Limits

- **Per address:** 32 open connections, and 120 new ones a minute.
- **Per game:** 8 players joining at once, and 100 in all.
- **A joining player** may send 64 KB before the GM's Quasar takes them.
- **Frames:** at most 1.5 MB each, and a player may send 200 a second on average.
- **Time to connect:** hosts have 10 s to prove who they are, and the GM's Quasar has 10 s to
  take a joining player.

## If something goes wrong

- **`docker compose ps` shows the relay unhealthy, or it keeps restarting:** run
  `docker compose logs relay`.
  - "Can't read the host list" means `data/hosts.json` is damaged.
  - "EACCES" on `/data` means you need to run `chown 1000:1000 data` again.
- **cloudflared keeps restarting:** run `docker compose logs cloudflared`.
  - If it says the token is invalid, copy the token into `.env` again.
  - If it complains about a read-only file system, remove `read_only: true` from the cloudflared
    service in `compose.yaml`.
- **`/health` works on the server but not from outside:** check two things:
  - the tunnel's public hostname points at `relay:8080` (or `localhost:8080` without Docker);
  - Cloudflare shows no challenge on that hostname.
- **A page says "Use https://", or the app can't connect over `http://`:** that's on purpose.
  Behind Cloudflare the relay answers only `https://` and `wss://`. You can also turn on
  **Always Use HTTPS** in Cloudflare (SSL/TLS → Edge Certificates), so browsers are sent there
  instead.
- **Docker won't start in the Proxmox container:** make sure **nesting** and **keyctl** are
  ticked under Options → Features, then restart the container.
- **The build fails to download:** the container needs TCP 443 out to Docker Hub
  (registry-1.docker.io) and npm (registry.npmjs.org). Check the firewall rules from step 1.

## About this repository

This is the server half of live sessions in Quasar, a desktop app for tabletop RPG campaigns.
It's published from the `relay/` folder of Quasar's main repository, where its tests live.
Changes are made there and copied here, so edits made directly in this repository are
overwritten by the next copy.

## License

Everything in this repository is licensed under the
[Creative Commons Attribution 4.0 International License (CC BY 4.0)](LICENSE). That covers the
source in `src/`, the `Dockerfile`, `compose.yaml`, the systemd unit in `deploy/`, and these
instructions.

You may share and adapt it for any purpose, including commercially, as long as you:

- give credit ("Quasar relay by Quasar");
- link to the license;
- say whether you made changes.

The relay's dependencies (`ws`, `esbuild`) and the container images it builds on (`node`,
`cloudflare/cloudflared`) keep their own licenses.
