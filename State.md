# State

Maintenance notes for OP. `README.md` is for the user; this file is for whoever
works on the code next. If you change behaviour, update this file in the same
commit.

## Snapshot

| | |
|---|---|
| version | `0.4.4` (`OP_VERSION` at the top of `start`) |
| repo | https://github.com/Hailer367/OP, branch `main`, public |
| size | one bash file `start`, ~2030 lines / ~77 KB, plus docs and stateless `worker.js` |
| runtime | bash 4.3+, `curl`, `opencode`; Python 3 only for registry/node and `cloudflared` only for `./start flare` (both auto-installed on demand) |
| platform | Linux only |
| state | `~/.local/state/op` (`op.log`, `oc.pid`, `limit.flag`, `rotations`, `ask.last`, `auth.json`, `registry/`, `registry.pid`, `registry.log`, `registry_service.py`, `proxy.id`, `proxy.pass`, `proxy.log`, `proxy_server.py`, `proxies.used`, `proxies.bad`, `flare.log`, `bin/cloudflared`) |
| config | `~/.config/op/config`, patterns in `~/.config/op/patterns.conf` |

Verified end to end in a Linux sandbox with real Cloudflare WARP
(`warp-cli 2026.8.2115.0`), OpenCode `v2.4.1`, passwordless sudo, IPv6 WARP exits.

## What it does

OP runs the OpenCode TUI in a folder. A watcher tails OpenCode's log; when the
provider reports a used-up free tier, OP kills the TUI, gets a new exit IP,
verifies that the new route really works, resumes the conversation with a short
message, and reopens the TUI on the same session.

It is **supervised, not seamless**: the TUI closes and reopens. That is a design
constraint (rotation happens between sessions, not inside a live one) and is
stated in the README. Do not promise otherwise.

## Control flow

`main` → `cmd_run` (`./start`), `cmd_status`, `cmd_rotate`, `cmd_proxy`
(`./start proxy`), `cmd_flare` (`./start flare`), `self_test`.

1. **Parse args**, then `load_config` (file), `load_patterns`, `init_state`
   (creates dirs, truncates `op.log` past `LOG_MAX_KB`).
   `-h`/`--help` is answered before command dispatch. `cmd_proxy` exits without
   loading OpenCode or starting the chat.
   `opencode_install` runs for `run`/`status`/`rotate`: if OpenCode is missing
   it installs the npm package `@opencode/cli` (v2; the old `opencode-ai`
   package is v1), installing Node.js + npm first when needed.
   For `run`, `registry_service_start` starts the main registry listener before
   `cmd_run` (token has a built-in default, so this runs out of the box); an
   EXIT trap stops it only if this process started it. `flare` starts the same
   listener if needed and keeps a `cloudflared` quick tunnel to it open in the
   foreground; `./start` on another terminal sees the listener already alive and
   does not stop it on exit.
2. **`resolve_method`** brings up initial egress in this order for `auto`:
   WARP (install if missing) → TOR (install if missing) → proxy list → otherwise
   plain route. `warp`, `tor`, `proxy`, `exec`, `none` force one method.
   Tor is installed even when WARP comes up, so fallback is ready at limit time.
   During rotation in `auto`, `hunt` now runs the **self-hosted proxy pool
   first**, then WARP with its full `ROTATE_TRIES` budget, then Tor with its own
   `ROTATE_TRIES` budget. Explicit modes use only their own backend (`proxy`
   tries the pool first and falls back to `PROXY_LIST`).
3. **Header**: egress, proxy URL, exit IP, log path. Warns if there is no
   terminal to draw on.
4. **Loop**, once per chat launch:
   - `token_guard` (snapshot/restore `auth.json`)
   - `export_proxy`, pick `TTY_IN` (terminal for the TUI)
   - ignore SIGINT in the supervisor, start `watch_log`, launch the TUI in the
     background with stdin bound to the terminal
   - `wait`, then stop the watcher
5. **Limit branch** (watcher wrote `limit.flag` with `rotate` or `ask`):
   - `ask` + `ASK=1` asks the user; `ask` otherwise throttled by `ASK_COOLDOWN`
   - `rot_gate` (max `ROTATE_GATE_MAX` rotations per `ROTATE_GATE_WINDOW`)
   - `hunt` (up to `ROTATE_TRIES` fresh egress blocks, each verified; repeated
     blocks are skipped without probing)
   - `resume_args`: reopen the TUI with
     `--standalone --continue [--auto] --prompt <msg>`. The prompt is the resume;
     there is no separate `opencode run` blocking while the TUI is closed.
6. **Crash branch** (TUI exited non-zero, no limit): retry on the same route with
   the same prompt, three strikes in ten minutes, then stop.
7. **Exit**: `0` after a normal quit (`rc` 0/130/143), `1` on loop guard, crash
   streak or no usable route, `2` on usage errors.

## Rotation verification (`hunt`)

A candidate route must pass, in order:

1. trace answers and the exit IP lands in an **egress block not yet tried**
   (`ip_block`: IPv6 `/64`, IPv4 `/32`). The provider's free tier is counted per
   block, so a new address in a seen block is skipped without a probe. The
   previous IP's block is seeded as tried.
2. TLS handshake to `GATEWAY_URL` (`https://opencode.ai/`) succeeds,
3. unless `PROBE=0`: a throwaway session actually answers
   (`opencode run --format json --standalone --archived "reply with the word ok"`),
   deleted afterwards. This is a real model call and costs one free-tier request.
   It runs in `$FOLDER` (fallback `$HOME`) so project config and model match the
   TUI. `classify` decides whether the answer is a limit (not a bare grep) and
   the matched snippet is logged.

`hunt` caps fresh blocks at `ROTATE_TRIES` and total rotations at
`2 * ROTATE_TRIES`; burned blocks are remembered too. Exhaustion messages
distinguish "never left the limited block", "N of M new blocks were limited
too", and the generic attempt failure.

## OpenCode server

Every OpenCode process OP starts passes `--standalone`: the TUI, the probe, and
the `session list/export/delete` calls. A private server inherits the proxy
environment at launch, so it uses the route OP just verified.

The shared background service must not be used. It is started once, keeps the
environment (and therefore the old route) it was born with, and a killed session
can leave it wedged: a `run` against it then sits at `cli starting` forever. That
was the rotation that resumed into nothing.

## Egress backends

| method | how it rotates | notes |
|---|---|---|
| `warp` | disconnect → delete registration → new registration → proxy mode → connect | exit IP is IPv6 here; each rotation is a new Cloudflare registration, so it cannot be hammered |
| `tor` | restart tor (new circuit) | needs only `tor`; uses its HTTPTunnelPort (`TOR_SOCKS`, `TOR_HTTP`), saved in state and auto-incremented when occupied |
| `proxy` | self-hosted pool first (registered `./start proxy` nodes), then next `ip:port` from `PROXY_LIST` (URL or file) | used pool nodes are blacklisted forever on main only; free lists are unreliable |
| `exec` | runs `EGRESS_CMD` again; it prints the proxy URL | generic escape hatch, also used by tests |
| `none` | cannot rotate | `hunt` fails, OP stops with a clear message |

WARP specifics that matter:

- Install via apt or dnf when `warp-cli` is missing (`AUTO_INSTALL=1`); needs root
  or passwordless sudo, never prompts.
- `warp-svc` is started via systemd, or directly as a daemon when systemd is not
  usable (containers).
- Both CLI syntaxes are handled: `mode proxy`/`proxy port` and the older
  `set-mode`/`set-proxy-port`; `--accept-tos` is detected, not assumed.
- A route is accepted only when the proxy answers **and** the trace says
  `warp=on|plus`. A proxy that answers is not proof that WARP carries it.

## Self-hosted proxy pool

Nodes run `./start proxy`; the main server rotates through them before WARP/Tor.

- **Node** (`cmd_proxy`): generates and persists `proxy.id`/`proxy.pass` (mode
  600), discovers public IP via trace (override `PROXY_PUBLIC_IP`), writes a
  Python `ThreadingTCPServer` HTTP proxy (`PROXY_BIND:PROXY_PORT`) that requires
  HTTP Basic `Proxy-Authorization` on every request (407 otherwise) and supports
  both plain HTTP and CONNECT. It registers through `REGISTRY_URL` with
  `Authorization: Bearer REGISTRY_TOKEN` on startup, heartbeats every
  `PROXY_HEARTBEAT` seconds, re-detects IP every 10 heartbeats unless fixed, and
  POSTs `/unregister` from its EXIT/INT/TERM cleanup.
- **Worker** (`worker.js`, deployed at `https://op.nahidwin701.workers.dev`):
  stateless relay only. No KV/D1/cache. Accepts POST `/register` and
  `/unregister`, checks only shape of `Authorization: Bearer ...` and body size
  (1..4096 bytes), forwards to its `UPSTREAM` constant, and returns the main
  server's response. Main validates the token and owns all state.
- **Main registry listener** (`registry_service_start`): Python HTTP server on
  `REGISTRY_BIND:REGISTRY_PORT` (default `0.0.0.0:8080`), started by `./start`
  for `run` and by `./start flare`, only when `REGISTRY_TOKEN` is non-empty.
  Validates bearer token in constant time, validates node id/IP/port/credential
  characters, atomically writes `registry/<id>.proxy` mode 600 (dir 700) with
  fields `id,ip,port,user,pass,seen`. `/unregister` deletes the entry. Entries
  older than `PROXY_TTL` are ignored by the pool and cleaned on requests. Port
  8080 (supported by Workers outbound fetch) is the default rather than 8787.
- **Flare tunnel** (`cmd_flare`): starts the registry listener if needed, waits
  for `/health` on the local target, then runs
  `cloudflared tunnel --url http://127.0.0.1:8080 --no-autoupdate --protocol http2`
  in the foreground. Parses the `https://*.trycloudflare.com` hostname from
  `flare.log` (including subdomains such as `.z1.trycloudflare.com`), prints the
  bare URL and the exact `const UPSTREAM = ...` line for `worker.js`, and keeps
  both tunnel and listener alive until Ctrl+C/TERM. Exit cleanup kills the
  tunnel; it stops the registry listener only if `flare` started it. Missing
  `cloudflared` is downloaded from the official GitHub release into
  `$STATE/bin/cloudflared` when `AUTO_INSTALL=1`.
- **Pool selection** (`hunt_proxy_pool`): reads `registry/*.proxy` freshly on
  every rotation (so nodes added mid-session work), filters TTL, `proxies.used`
  (forever blacklist by node id or exit IP, main state only) and `proxies.bad`
  (temporary cooldown). Shuffles candidates, tries up to `PROXY_TRIES`, checks
  trace, gateway TLS, new egress block, then the normal `probe_ip`; successful
  route is exported and appended to `proxies.used`, failures go to `proxies.bad`.
- **Security/ops**: node proxy credentials stay auto-generated and out of git;
  the default registry token is intentionally built into `start` for zero-config
  clones, so it is public (override `REGISTRY_TOKEN` on main and every node for a
  private pool). Config should be mode 600. Proxy credentials are only allowed
  URL-safe chars (`A-Za-z0-9._~+,-`) so
  they can be embedded in `http://user:pass@host:port` without escaping.
  `status` and logs redact URL userinfo. The node advertises its detected public
  IP and listen port; firewall/NAT must forward that port. If main is behind NAT
  or needs TLS, Worker `UPSTREAM` can point at a Cloudflare Tunnel/reverse proxy.

## Limits

Log lines are classified; `noop` wins over `rotate` so a context-length error
never reads as `limit reached`.

| class | default pattern | effect |
|---|---|---|
| `noop` | compaction, context length, invalid model | ignored |
| `rotate` | free-limit, usage limit, quota, credits | rotate |
| `ask` | rate limit, 429 | rotate at most once per `ASK_COOLDOWN` |

`patterns.conf` (next to the config) overrides `rotate=`, `ask=`, `noop=`; an
empty value disables that class.

## Resume

The resume is not a separate `opencode run` any more. OP reopens the TUI with
`--standalone --continue [--auto] --prompt <msg>`; the prompt is sent by the
visible chat. The old run kept the TUI closed for the whole turn and, worse, went
through the shared background server: that server still used the old route and
could be left wedged, so the run sometimes never returned and OP sat with nothing
on screen.

`RESUME_MODE=continue` sends `RESUME_MSG` (`Continue`). `last` reads the newest
session export and re-sends the last real user message; it costs two extra
`--standalone` CLI calls before the TUI reopens, and duplicates the message.
`custom` sends `RESUME_TEXT`. `AUTO_CONTINUE=1` adds `--auto` to the reopened TUI
(not just the resumed turn: the flag lasts for that session instance).

## Login

`auth.json` is copied to the state dir on every launch and restored if it
disappears. A rotation or a crash must not log the user out.

## Config

Every key can come from the environment or the config file. **The environment
wins** (`RESUME_MODE=last ./start` works even with a config file). Keys in
`RESERVED` cannot be set from the file. The config path itself is `OP_CONFIG`
(`CONFIG` is reserved to prevent recursion).

| key | default | notes |
|---|---|---|
| `EGRESS` | `auto` | `auto warp tor proxy exec none` |
| `AUTO_INSTALL` | `1` | install missing WARP, Tor and OpenCode (`@opencode/cli` via npm) if possible |
| `FOLDER` | `$PWD` | chat folder |
| `OC` | `opencode` | binary or wrapper |
| `PROXY_LIST`, `PROXY_TRY_MAX`, `PROXY_TIMEOUT` | empty, 40, 8 | fallback proxy list backend |
| `REGISTRY_TOKEN`, `REGISTRY_URL` | built-in `op-pool-...` default, `https://op.nahidwin701.workers.dev` | shared pool token and Worker relay URL; override token on main + all nodes for privacy (default is public in repo) |
| `REGISTRY_PORT`, `REGISTRY_BIND` | 8080, `0.0.0.0` | main registry listener (must match Worker `UPSTREAM`) |
| `CLOUDFLARED`, `FLARE_WAIT` | `cloudflared`, 45 | `./start flare` binary (auto-downloaded if missing) and seconds to wait for the quick-tunnel URL |
| `PROXY_TRIES` | `ROTATE_TRIES` | self-hosted nodes tried per limit |
| `PROXY_PORT`, `PROXY_BIND`, `PROXY_USER`, `PROXY_PASS` | 8888, `0.0.0.0`, `op`, generated | `./start proxy` listener and Basic auth |
| `PROXY_ID`, `PROXY_PUBLIC_IP` | generated, detected | node identity and advertised IP overrides |
| `PROXY_HEARTBEAT`, `PROXY_TTL`, `PROXY_BAD_TTL` | 30, 120, 1800 | node heartbeat, entry expiry, failed-node cooldown |
| `WARP_PORT`, `WARP_WAIT` | 40000, 15 | WARP proxy port and connect wait |
| `TOR_SOCKS`, `TOR_HTTP`, `TOR_WAIT` | 9050, 8118, 45 | TOR backend |
| `EGRESS_CMD` | empty | `exec` backend; prints a proxy URL |
| `TRACE_URL`, `TRACE_CMD` | cloudflare trace, empty | `TRACE_CMD` overrides the trace (tests) |
| `GATEWAY_URL` | `https://opencode.ai/` | TLS reachability check |
| `PAT_ROTATE`, `PAT_ASK`, `PAT_NOOP` | see above | limit classes |
| `ASK_COOLDOWN` | 600 | seconds between unattended `ask` rotations |
| `ROTATE_TRIES`, `ROTATE_COOLDOWN`, `ROUTE_WAIT` | 8, 2, 15 | fresh-block attempts and pacing (total rotations capped at `2 * ROTATE_TRIES`) |
| `ROTATE_GATE_MAX`, `ROTATE_GATE_WINDOW` | 5, 1800 | loop guard |
| `PROBE`, `PROBE_TIMEOUT` | 1, 120 | throwaway-session check |
| `RESUME_MODE`, `RESUME_MSG`, `RESUME_TEXT` | continue, `Continue`, empty | resume |
| `AUTO_CONTINUE` | 1 | adds `--auto` to the reopened TUI |
| `ASK` | 0 | 1 = ask before rotating on a rate limit |
| `WATCH_INTERVAL` | 1 | log poll interval |
| `LOG_MAX_KB` | 1024 | activity log cap |
| `OP_STATE`, `OP_OC_LOG_DIR` | `~/.local/state/op`, `~/.local/share/opencode/log` | namespaced path overrides |

## Tests

There are four layers. All are cheap; run all of them when touching the loop.

**1. Built-in self-test** — `./start test` (offline, ~40s). It swaps only the
outside world: a fake `opencode` (writes a real limit line, answers `run`), a fake
trace that changes IP per rotation, `EGRESS=exec`. The loop itself is the real
one. Pass criteria: 3 rotations, 2 resumes, exit 1 from the loop guard.

Note: `test` runs *before* `load_config`, so it is hermetic — the config file
does not affect it.

**2. Behaviour checks** — rebuild the throwaway harness in `/tmp` with a fake
`opencode`, `EGRESS=exec`, `TRACE_CMD`, `ROTATE_GATE_MAX=1`. It is the only way
to check the pieces the self-test does not cover: noop/ask/rotate classification,
`ASK_COOLDOWN`, token guard, `RESUME_MODE=last`, log cap.

**3. TUI check in a pty** — the only way to catch terminal bugs, because a fake
TUI never reads stdin:

```bash
mkdir -p /tmp/rt && : >/tmp/rt/log/opencode.log
cat >/tmp/rt/wrap <<'E'
#!/usr/bin/env bash
t0=no; [ -t 0 ] && t0=yes
t1=no; [ -t 1 ] && t1=yes
echo "launch tty0=$t0 tty1=$t1" >>/tmp/rt/launches.txt
exec /usr/local/bin/opencode "$@"
E
chmod +x /tmp/rt/wrap
( sleep 6; printf 'abc'; sleep 10 ) | TERM=xterm-256color timeout 70 \
  script -qec "env OC=/tmp/rt/wrap OC_LOG_DIR=/tmp/rt/log FOLDER=/tmp/rt \
  STATE=/tmp/rt/state EGRESS=none ./start" /dev/null >/tmp/rt/screen.txt 2>&1
grep -c abc /tmp/rt/screen.txt   # typed text must be rendered
```

Expect `tty0=yes tty1=yes` and the typed text in the captured screen.

**4. Reopen after a rotation** — the bug this check exists for: a fake TUI that
appends one limit line to the watched log, `EGRESS=exec`, a fake trace, under
`script` (pty). After the rotation, the launches must read:

```
launch tty0=y args=--standalone
launch tty0=y args=run --format json --standalone --archived reply with the word ok
launch tty0=y args=--standalone --continue --auto --prompt Continue
```

If the third line is missing, or `--prompt` is missing, OP is again waiting on a
process instead of putting the chat back on screen.

**5. Proxy pool checks** — these were run offline with throwaway state and local
servers (not part of `./start test`):
- node mode against a mock registry: verifies `/register` bearer body, 407
  without/wrong Basic auth, origin fetch with valid auth, `/unregister` on TERM;
- main registry via `./start` + fake OC: verifies 401 bad token, 400 invalid
  entry, 200 register/unregister, mode 600 entry file, atomic fields, cleanup;
- `hunt_proxy_pool` with fake trace: verifies selection, `proxies.used` forever
  (same id not reused even after re-register), `proxies.bad` cooldown, and
  rotation order `pool -> WARP -> Tor` with overridden backends;
- `worker.js` imported under Node with mocked `fetch`: health, 404/405/401/400,
  request forwarding to `UPSTREAM`, and 502 on upstream failure.
- `./start flare` end to end with real `cloudflared` and public quick tunnel:
  auto-downloads cloudflared, prints the `worker.js` `UPSTREAM` line, public
  `/health` returns 200, unauthenticated `/register` returns 401, authenticated
  register/unregister create/remove mode-600 registry entries through the public
  URL, a second `./start` leaves the flare listener alive, and TERM cleanup
  stops cloudflared and the registry listener it started.

**Live check of the real route:** `./start status`, then `./start rotate` and
confirm a genuinely different exit IP.

## Do not regress these

| bug | cause | fix |
|---|---|---|
| typing dead, UI drawn over the screen | TUI launched as a background job in a non-interactive shell → POSIX gives it `stdin=/dev/null` | bind stdin to the terminal (`TTY_IN`) |
| every launch failed in detached mode | `/dev/tty` exists without a controlling terminal; the failed redirect aborted the launch | probe by opening, fall back to `/dev/null` + one warning |
| Ctrl+C took OP (and the watcher) down | same process group, no trap | ignore SIGINT in the supervisor, start the watcher after the trap |
| Ctrl+C dead inside the chat | the chat inherited the *ignored* SIGINT | `env --default-signal=INT` for the chat |
| `Connected` matched `Disconnected` | `grep -qi connected` | word-boundary match |
| rotation loop on compaction | `limit reached` also matches context errors | `noop` class checked first |
| `Terminated` printed over the screen | foreground job killed by the watcher | run the chat in the background |
| config file silently beat env overrides | `load_config` always assigned | skip keys present in the environment |
| empty `-c ""` resume | an edit deleted `token_guard`/`resume_message`; `bash -n` and the self-test still passed | isolated behaviour checks; helpers are now covered |
| a fix killed the tool's own shell | `pkill -f <pattern>` matches the command line running it | bracket trick (`pgrep -f 'prox[y].js'`) |
| rotation ended with no TUI, `Continue` apparently sent | resume used `opencode run` against the shared background server; it kept the old route and could be wedged, so OP blocked with the TUI closed | resume is the reopened TUI's `--prompt`; all launches use `--standalone` |
| rotation burned 8 probes saying "IP is already limited" and stopped | free tier is counted per egress block (IPv6 `/64`, IPv4 `/32`), so rotations within the same block always failed; `hunt` compared full addresses only | `ip_block()` compares blocks, skips tried/burned blocks without a probe, caps fresh blocks and total rotations separately, reports which outcome exhausted |
| probe rejected for wrong reason | probe ran in `$HOME` (ignoring project model/config) and matched limits with a raw grep | probe runs in `$FOLDER` (fallback `$HOME`) and uses `classify()`, logging the matched snippet |
| WARP registration failed asking to accept TOS | `warp_detect` probed `--accept-tos` with `warp-cli status` before `warp-svc` was started, so the flag was dropped | detect `--accept-tos` from `warp-cli --help`, which works without the daemon |
| Tor never came up: privoxy `can't open configuration file ... Permission denied` | Ubuntu's privoxy AppArmor profile only allows files under `/etc/privoxy`; the generated state-dir config was denied | use Tor's own `HTTPTunnelPort` instead of privoxy |
| `auto` stopped after WARP ran out of rotations | `hunt` only retried the current backend | after WARP's full `ROTATE_TRIES` budget fails, start Tor and give it its own `ROTATE_TRIES` budget |
| auto-install pulled OpenCode v1 | the older npm package is `opencode-ai` | install `@opencode/cli`, the OpenCode v2 npm package (postinstall picks the native binary) |
| `./start --help` / `-h` printed `unknown command` | first-arg dispatch captured `--help` as `cmd` and only `help` was handled later | handle `-h|--help` in the first-arg `case` before command dispatch |
| proxy credentials appeared in status/log output | URL `http://user:pass@host` printed directly | `redact_url` masks userinfo in status/header/log lines |
| Worker could not reach registry on 8787 | Cloudflare Worker outbound fetch supports 8080/8443-style ports, not arbitrary 8787 | registry defaults to 8080 and `UPSTREAM` includes the port |
| self-hosted pool entries mixed into main state | none | Worker is stateless; registry dir, used list and bad list are all local to main OP |
| `./start flare` never found its tunnel URL | regex only matched `*.trycloudflare.com`, but newer quick tunnels use `*.z1.trycloudflare.com` | allow dots in the hostname regex (`[A-Za-z0-9.-]+`) |

## Known limitations

- Rotation is not seamless: the TUI closes for the rotation itself (3-4s on WARP
  here), then reopens with the resume prompt. The resumed turn runs in the
  visible chat, so it no longer adds to the closed window.
- `AUTO_CONTINUE=1` (default) adds `--auto` to the reopened TUI, so permissions in
  that session instance are auto-approved, not just the resumed turn.
- `RESUME_MODE=last` adds a full session export inside that window, and re-sends
  your message (duplicate turn, duplicate tokens). Default stays `continue`.
- Each WARP rotation is a new registration; Cloudflare rate-limits that. The gate
  (5 per 30 min) is the guard, not a suggestion.
- `PROBE=1` spends one real free-tier request per rotation. `PROBE=0` skips it at
  the cost of accepting a route that has not spoken to the provider yet.
- Rotation requires a new egress block (IPv6 `/64`, IPv4 `/32`) because the free
  tier is counted per block. WARP can still hand out several addresses in one
  `/64`; those rotations are skipped without a probe. In practice a live
  rotation may need several WARP registrations before the `/64` changes, which
  is why total rotations are allowed up to `2 * ROTATE_TRIES`. If the pool
  returns only already-tried blocks, `hunt` reports that it never left the
  limited block instead of probing them again.
- The watcher follows the newest `*.log` by mtime and reads bytes written after
  it started. If OpenCode rotates or truncates its log mid-session, detection can
  miss lines.
- One supervised session per folder. OP does not notice another `opencode`
  running outside it, and two TUIs on the same session will fight.
- Requires root or passwordless sudo to install WARP/Tor, install OpenCode into
  the system npm prefix, and start `warp-svc`; without it the run continues on
  the next egress and says so once.
- Auto-install for `opencode` only applies to the default `OC=opencode`; a
  custom `OC=` binary/path is never installed or replaced.
- The main registry listener only runs while `./start` or `./start flare` is
  running on the main server; nodes keep retrying registration if it is down.
  Main needs a public address (or tunnel) reachable from the Cloudflare Worker,
  and each node needs its proxy port reachable from main. Plain HTTP proxy
  traffic is not encrypted; use a trusted network/tunnel or firewall rules.
- Cloudflare quick-tunnel URLs change every time `./start flare` starts, so the
  Worker `UPSTREAM` must be updated and redeployed each time. Quick tunnels also
  have no uptime guarantee; use a named Cloudflare Tunnel for a stable hostname.
- A used proxy is blacklisted forever by node id and exit IP in `proxies.used` on
  the main server. Re-registering the same node does not bring it back; clearing
  the file intentionally resets the pool.
- Python 3 (auto-installed with root) is required for the registry listener and
  `./start proxy`; the rest of OP still runs without it.
- Desktop-app mode, themes, menus and language files from the original project
  are deliberately not ported.

## Backlog (ranked earlier, still open)

1. `./start doctor` — one command that reports WARP installed/connected/`warp=on`,
   gateway TLS, auth present, log writable, state permissions, rotation count.
2. Geo targeting — `TARGET_COUNTRY`/`TARGET_PREFIX`, re-register until the exit
   matches, with a time budget.
3. Burn accounting — stop after N IPs the probe rejects (`IP_FIND_MAX`).
4. Other-window detection — close or warn about an OpenCode started outside OP.
5. Proxy pool admin — list live nodes, revoke/delete a used node, prune dead
   registry entries and optionally clear `proxies.used` on main only.
6. `./start watch` — rotate for any `opencode` process, not just one OP started.
   Riskiest: it touches logs and processes it did not start.

## Working on it

- Keep it one file with no new dependencies. The only runtime addition is
  generated Python 3 services for the optional proxy registry/node; do not add
  a shell dependency for them. `bash -n` is a syntax check, not a test: run
  `./start test` and the behaviour/proxy checks as well. Keep `worker.js`
  stateless (no KV/D1) and keep all proxy state on the main OP server.
- Adding a config key: default line at the top of `start`, `config.example`,
  `README.md`, the table above, and `./start --help` if it is user-facing.
- Anything that reads a log or a pid must be safe to run twice.
- Never write test limit lines into the real OpenCode log dir while a real
  session may be running; point `OC_LOG_DIR` at a temp dir instead.
- Log decisions to `op.log` (`log "..."`), keep user output on stdout short.
- Ship: commit to `main` on `Hailer367/OP` and push. Do not commit credentials;
  the repo is public and the push token is session-scoped.
