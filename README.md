# OP

OpenCode that does not stop when the free tier does.

OP runs the OpenCode TUI in a folder. When the provider answers with a limit, it
swaps the exit IP, checks the new route can actually reach the gateway, proves it
with a throwaway session, and resumes the same chat.

One file, `./start`. bash + curl + opencode. Linux only, no build step. The
optional Cloudflare relay is one stateless `worker.js` with no KV or storage.

## First run

```bash
./start
```

On first run OP installs whatever is missing: Cloudflare WARP (apt or dnf), Tor
(apt, dnf or yum), and the OpenCode CLI via npm (`npm install -g @opencode/cli`,
the OpenCode v2 package). It then starts `warp-svc`, registers the client,
switches it to proxy mode and connects — then opens the chat on that route. No
flags, no config, no setup step. Python 3 is installed too on first run for the
self-hosted proxy pool registry/node.

That needs root or passwordless sudo for system packages and a global npm install.
If npm is missing too, OP installs Node.js and npm from apt/dnf/yum first. Without
root OP says so once and keeps working on whatever egress is available.
`AUTO_INSTALL=0` turns auto-install off.

## Use

```bash
./start                 # run the chat in the current folder
./start status          # route, exit IP, paths
./start rotate          # new exit IP, verified
./start proxy           # run as a self-hosted proxy node (no chat/TUI)
./start flare           # registry listener + Cloudflare Tunnel for the Worker
./start test            # offline self-test of the whole loop
./start --help
```

Flags: `--folder DIR`, `--egress auto|warp|tor|proxy|exec|none`, `--no-probe`,
`--dry-run`.

Run it from a terminal. The chat is a full-screen TUI and needs one for input and
drawing; through `nohup`, `setsid`, a pipe or a CI shell there is nothing to type
into and OP says so instead of opening a broken screen. Ctrl+C goes to the chat,
not to OP: interrupting a response will not take the supervisor down with it.

## Egress

`auto` (the default) starts on WARP if it can, then falls back to Tor and then a
`PROXY_LIST` route. When a limit triggers rotation, the order is strict:

1. **self-hosted proxy pool** (`./start proxy` nodes registered through the Worker)
2. **WARP**, with its full `ROTATE_TRIES` budget
3. **Tor**, with its own `ROTATE_TRIES` budget

| method | needs | rotation |
|---|---|---|
| `warp` | `warp-cli` + `warp-svc`, root or passwordless sudo | re-register, reconnect |
| `tor` | `tor` | restart the circuit |
| `proxy` | `curl` + `REGISTRY_TOKEN` / `PROXY_LIST` | self-hosted pool first, then `PROXY_LIST` |
| `exec` | your `EGRESS_CMD` | your command runs again |
| `none` | — | no rotation |

## Self-hosted proxy pool

Run OP on any server you control as an authenticated HTTP proxy node. The main
OP discovers it automatically, uses it for a rotation, and remembers it as used
forever on the main server.

```
node servers: ./start proxy  --POST /register-->  Cloudflare Worker (stateless relay)
                                                        |
                                                        v
main OP: registry listener on REGISTRY_PORT 8080 -> ~/.local/state/op/registry/*.proxy
         -> hunt_proxy_pool rotates through nodes -> ~/.local/state/op/proxies.used
```

The Worker has **no KV, D1 or cache**. It only validates the request shape and
forwards `/register` and `/unregister` to the main OP server. All proxy entries,
credentials, freshness and the permanent used-proxy blacklist live on the main
OP server only.

### 1. Main OP server

No config edit is needed for the default setup: `start` contains a built-in
pool token shared by main and nodes. Clone, run `./start`, and the registry
listener starts alongside the chat. The built-in token is public because this
repo is public; to lock the pool down with your own secret, set the **same**
`REGISTRY_TOKEN` on the main server and every node (keep custom values out of
git):

```ini
REGISTRY_TOKEN=<same private token on main and every node>
REGISTRY_PORT=8080
REGISTRY_BIND=0.0.0.0
```

Generate one with:

```bash
python3 -c 'import secrets; print(secrets.token_hex(24))'
```

If the main server has no public inbound port, run the built-in Cloudflare
Tunnel helper in one terminal:

```bash
./start flare
```

It starts the registry listener (if it is not already running), keeps a
`cloudflared` quick tunnel open to it, and prints a copy-ready line:

```js
const UPSTREAM = "https://something-something.trycloudflare.com";
```

Copy that line into `worker.js`, deploy the Worker, and leave `./start flare`
running. In another terminal run `./start` normally: it sees the already-running
registry listener and shuts it down only if it started it itself. The quick
tunnel URL changes every time `./start flare` starts, so update the Worker each
time. `cloudflared` is downloaded into `~/.local/state/op/bin` on first use when
missing (`CLOUDFLARED=` overrides the binary, `FLARE_WAIT=45` controls how long
to wait for the URL). Ctrl+C closes the tunnel and stops the registry listener
only if `flare` started it.

Alternatively, make `REGISTRY_PORT` reachable directly:

- public host: allow inbound TCP 8080 and use `http://MAIN_HOST:8080`, or
- your own Cloudflare Tunnel / TLS reverse proxy pointed at
  `http://127.0.0.1:8080` (set `REGISTRY_BIND=127.0.0.1` if desired) and give
  the Worker that `https://...` address.

`./start` also starts the registry listener alongside the chat when no `flare`
is already providing it, and stops it when OP exits.

### 2. Cloudflare Worker

Create the Worker at `https://op.nahidwin701.workers.dev`, paste the contents of
[`worker.js`](worker.js), and replace the first constant:

```js
const UPSTREAM = "http://MAIN_HOST:8080";  // or the URL printed by ./start flare
```

Deploy it. No KV/D1 bindings or environment variables are needed. The token is
not stored in the Worker; nodes send `Authorization: Bearer ...` and the main OP
validates it.

### 3. Proxy nodes

On each server you control, clone OP and run:

```bash
./start proxy
```

It uses the built-in token and `https://op.nahidwin701.workers.dev` by default.
If you changed `REGISTRY_TOKEN` on main, set the same value in the node's
environment or `~/.config/op/config`. No other config edit is needed.

The node listens on `PROXY_BIND:PROXY_PORT` (default `0.0.0.0:8888`) and requires
HTTP Basic auth on every proxy request. Open or forward that port publicly (the
same port is advertised; override `PROXY_PUBLIC_IP` if public-IP detection is
wrong). It detects its public IP, registers `id`, IP, port and generated
credentials through `REGISTRY_URL`, sends a heartbeat every 30 seconds, and
deregisters on clean exit. Stale entries expire after `PROXY_TTL` seconds.

Generated node ID and password are kept in `~/.local/state/op/proxy.id` and
`proxy.pass` (mode 600), so restarts keep the same node identity. No list is
edited by hand: the main OP reads the registry directory on every rotation, so a
new node becomes usable mid-session.

On the main server, each candidate must answer the trace, pass the gateway TLS
check and not repeat an already-tried egress block. Only then is it accepted.
Accepted nodes are appended to `~/.local/state/op/proxies.used` by node ID and
exit IP and are never selected again; failed nodes cool down in `proxies.bad`
for `PROXY_BAD_TTL` seconds. Both files are local to the main OP. To deliberately
reset the blacklist, stop the main OP and remove `proxies.used`.

If you set a custom `REGISTRY_TOKEN`, keep it secret: an authenticated node can
egress traffic and an authenticated registration can add proxies. The built-in
default token is public because this repo is public, so it is a convenience
default, not a security boundary; override it on main and every node for a
private pool. The node itself speaks plain HTTP proxy; use a TLS tunnel or
trusted network if proxy traffic crosses the internet.

### WARP

```bash
curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg \
  | sudo gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] \
https://pkg.cloudflareclient.com/ $(. /etc/os-release; echo $VERSION_CODENAME) main" \
  | sudo tee /etc/apt/sources.list.d/cloudflare-client.list
sudo apt-get update && sudo apt-get install -y cloudflare-warp
sudo systemctl enable --now warp-svc
```

OP starts `warp-svc` if it is down, registers the client, switches it to proxy mode
on `WARP_PORT`, connects, and refuses the route unless the proxy reports `warp=on`.
Both CLI syntaxes are handled (`mode proxy` / `proxy port` and the older
`set-mode` / `set-proxy-port`). Rotation is a fresh registration, so each rotation
costs one — that is what the loop guard is for.

`PROXY_LIST` is a URL or a local file, any format: every `ip:port` in it is a
candidate. Free lists are unreliable; WARP is faster and steadier.

### Tor

Tor needs only the `tor` package, which OP installs automatically when it is
missing (apt, dnf or yum):

```bash
sudo apt-get install -y tor   # manual install, if desired
```

OP starts its own private Tor instance and uses Tor's HTTP tunnel port directly
(no `privoxy`). When a rotation runs under `auto` and WARP uses up its
`ROTATE_TRIES` attempts without finding a usable route, OP switches to Tor and
tries another `ROTATE_TRIES` rotations on fresh Tor circuits. A system Tor already
listening on `9050`/`8118` is left alone; OP picks free ports next to it.

`exec` is the escape hatch for anything else — WireGuard, an SSH SOCKS tunnel,
Mullvad, a cloud function:

```bash
EGRESS=exec
EGRESS_CMD='mullvad relay set location de && mullvad connect && echo http://127.0.0.1:8080'
```

It prints the HTTP proxy URL it created, or nothing when the host route changed.

## What a rotation checks

1. The route answers the trace endpoint, and the exit IP lands in a new
   **egress block** (IPv6 `/64`, IPv4 `/32`). The free tier counts usage per
   block, so a new address in an already-tried `/64` would hit the same limit;
   those rotations are skipped without a probe.
2. A TLS handshake with `opencode.ai` succeeds through that same route. An exit
   that answers the trace but fails here is the one that kills the chat a minute
   later with `SSL handshake failed ... net_error -202`.
3. A throwaway session (`run --standalone --archived`) gets an answer and is then
   deleted. A limit answer means the block is burned; OP remembers it and tries
   the next block. `ROTATE_TRIES` limits fresh blocks tried; repeated-block
   rotations are allowed up to twice that before OP gives up with the reason.

Only then does OP reopen the TUI: `--standalone --continue --prompt Continue`.
The chat is on screen before the resumed turn starts, so a slow turn (or a stale
OpenCode background server) can no longer leave OP with no TUI to show. A limit in
that turn is seen by the watcher like any other and rotates again.

Every OpenCode process OP starts uses `--standalone`. The shared background
service was started on an older route, ignores the current proxy environment, and
can be left wedged by a killed session; a private server always inherits the route
OP just verified.

## What counts as a limit

Three classes, matched against new log lines. `noop` is checked first, so a
context-length error never reads as `limit reached`.

| class | default matches | what OP does |
|---|---|---|
| `noop` | compaction, context length, invalid model | nothing, keeps watching |
| `rotate` | free-limit, usage limit, quota, credits | rotates |
| `ask` | rate limit, 429 | rotates, but at most once per `ASK_COOLDOWN` (600s) |

A transient 429 is not a used-up free tier. Rotating on every one burns the whole
pool and interrupts you for nothing, so `ask` is throttled. Override the classes in
`~/.config/op/patterns.conf`:

```
rotate=free-limit|usage limit|quota
ask=rate limit|429
noop=compact|context length
```

An empty value disables that class entirely.

## Resume

`RESUME_MODE` decides what is sent to nudge the chat forward, as the TUI's
`--prompt` on reopen:

- `continue` (default) — the literal `RESUME_MSG`, which is `Continue`.
- `last` — your last real message, read from the session export. The resume
  messages themselves are skipped, so it cannot loop on its own text.
- `custom` — `RESUME_TEXT`.

`AUTO_CONTINUE=1` (default) also passes `--auto` when the TUI reopens after a
rotation, so the resumed turn does not stop on a permission prompt. Set it to `0`
to have those prompts shown.

## Login

OP keeps a copy of `auth.json` in the state directory and restores it if it
disappears. A rotation or a crash cannot log you out.

## Loop guard

`ROTATE_GATE_MAX` rotations (default 5) per `ROTATE_GATE_WINDOW` (default 30 min).
Past that OP stops instead of rotating forever. A limit that follows the account
rather than the IP cannot be fixed by another IP, and OP reports it rather than
spinning.

## Config

`~/.config/op/config`, `KEY=VALUE`, one per line, no quotes. Same keys as the
defaults at the top of `start`; see `config.example`. Anything can also be set in
the environment. State and logs live in `~/.local/state/op/` (`op.log` has one
line per rotation, resume, and detected limit).

Useful keys:

```
EGRESS=auto
OC=opencode
PROXY_LIST=
REGISTRY_TOKEN=       # shared pool token (built-in default; override on main + nodes)
REGISTRY_URL=https://op.nahidwin701.workers.dev
REGISTRY_PORT=8080    # main registry listener (Worker UPSTREAM port)
CLOUDFLARED=cloudflared  FLARE_WAIT=45  # ./start flare tunnel helper
PROXY_TRIES=8         # self-hosted proxies tried per limit (default: ROTATE_TRIES)
PROXY_PORT=8888       # ./start proxy listen/advertised port
PROXY_HEARTBEAT=30
PROXY_TTL=120
ROTATE_TRIES=8        # fresh egress blocks tried per limit
ROTATE_GATE_MAX=5
PROBE=1
RESUME_MSG=continue
PAT_ROTATE=free-limit|free usage|usage limit|rate limit|429
ASK=0
```

Limit patterns are matched against new lines in
`~/.local/share/opencode/log/*.log`. Only bytes written after the session starts
are read, so an old limit line in a shared log cannot trigger a rotation.

## Requirements

bash 4.3+ and curl. OpenCode, WARP and Tor are installed automatically on first
run when missing (needs root or passwordless sudo; OpenCode is installed with npm
as `@opencode/cli`). Python 3 is used by the registry listener and proxy node and
is installed automatically when needed. `jq` not needed.

## License

MIT.
