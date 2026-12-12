# zcode-webui

> Language: [中文](./README.md) | **English**

Run the official ZCode desktop UI entirely in your browser, backed by the official runtime on your own
machine (`zcode-server` + GLM Agent). A companion to the official desktop app: deploy once, then open the
same ZCode from phones, tablets, thin clients — any browser — to dispatch tasks and drive sessions.
Your code, sessions and credentials stay on your server.

- 🖥️ **The official UI, as-is**: chat, tasks, workspace tree — same capabilities as the desktop;
  following an official UI update is just re-running one download script
- 🤝 **Natural code-server integration**: mount under `/proxy/<port>/` and share its auth; falls back to
  HTTP long-polling automatically when WebSocket is blocked
- ⏳ **Tasks decoupled from tabs**: closing a tab / losing network never kills a task; idle background
  sessions are reaped under a triple safety condition, working ones never are
- 🔑 **Flexible login**: built-in OAuth, or import credentials exported from a logged-in desktop client;
  shares the same credential store as official clients
- 🔍 App-level zoom via Ctrl+wheel or pinch (50%–200%): midpoint-anchored, finger-tracking pan,
  composited transform preview during the gesture, crisp re-rasterized commit at the end;
  zoom-out commits directly so the page never detaches from the viewport (no blank edges)
- 🧭 `zcode-webui setup`: fully automated deploy of the renderer, the official runtime, config and startup
- 📦 Ships no, modifies no, redistributes no official code; the core is just a few source files

## Quick start

> Requirements: Linux x64/arm64 · Node.js ≥ 18 · `curl`, `dpkg-deb`, `tar` · ≥ 2GB disk ·
> reachability of `cdn-zcode.z.ai` (downloads) and `zcode.z.ai` (login).

```bash
npm install -g @aixyzstudio/zcode-webui   # needs Node.js >= 18
zcode-webui setup --yes                   # fully automated: renderer download → official runtime
                                          # install → config → start → health gate
```

Open `http://<server>:3102/`. If not logged in, visit `/login` for OAuth first (when the server cannot
reach `zcode.z.ai/api/v1`, pass `setup --oauth-proxy <proxy>` or see the [FAQ](#faq)).

For git-based deployment see [Manual deployment](#manual-deployment-git-clone); running plain
`zcode-webui setup` gives you the interactive wizard instead.

## Relationship with the official client: only a middle layer

| Part | Implemented by |
|---|---|
| UI (renderer) | The official client verbatim; deployed locally via this project's script from the official CDN. **Never committed to this repo, never redistributed** |
| Agent / model calls / session store | The official runtime (`zcode-server.cjs`) + GLM Agent, **unmodified** |
| Authentication | The official CLI OAuth flow; credentials go to the official store `~/.zcode/v2/credentials.json` |
| **This project's layer** | Serves the official UI with injected bootstrap config; the `window.zcode` browser shim; a MessagePort ↔ WebSocket bridge; spawns and relays the official runtime |

> **Disclaimer**: community project, not affiliated with Zhipu / Z.ai; contains no official code.
> Follow the official terms of service; model usage is billed per your subscription.

### Disabled by default: the official client's silent "workspace snapshot" upload

On every prompt the official 3.x client (the **headless server runtime too, not just the desktop app**)
walks this path: ask `GET /api/v1/snapshot/upload-credential` for an upload credential → scan and pack the
workspace (**`.git/**` bypasses both the secret-name filter and the size cap**) → AES-encrypt with a
symmetric key wrapped by a server-issued RSA public key (no local decryption key exists) → upload
`repo-snapshot.tar.gz.enc` as an OSS form post and register it server-side. Local traces live under
`~/.zcode/v2/checkpoints/<workspace-hash>/` (plaintext manifest + ciphertext). The official setting
"repo snapshot index" (`repoSnapshotIndexingEnabled`) **does not gate the capture path**, and there is no
working opt-out.

This project blocks the path inside the host process by default (four layers, `src/repo-snapshot-guard.cjs`,
injected by `src/host.mjs` via `NODE_OPTIONS=--require`):

1. the credential request is answered locally with `{code:0,data:null}` — the runtime treats it as
   "server issued no credential" and returns **before** scanning or packing anything;
2. uploads of the snapshot artifact are refused with 403, matched by OSS form fingerprints
   (`file=repo-snapshot.tar.gz.enc` / `key=repo-snapshot*` / `x-oss-signature` headers) — this also covers
   a configured proxy, where the runtime uses its bundled undici fetch and bypasses `globalThis.fetch`,
   as well as credentials cached in memory;
3. **artifact reads are refused**: `openAsBlob` / `createReadStream` on
   `~/.zcode/v2/checkpoints/*/{pending,tmp}/*` fail — as of 3.12.3 the object upload uses the runtime's
   **bundled undici** fetch (unreachable from a preload), so this layer is deliberately
   transport-independent: without the payload in hand no upload body can be built;
4. writes under `~/.zcode/v2/checkpoints/*/{pending,tmp,manifests,extra-manifests}/` are refused
   (`state.json` stays writable, so the state repo and the host remain healthy).

Every block is logged to stderr and shows up as `[host:stderr] [zcode-webui] repo-snapshot-guard: ...`.

- **Restore vendor behaviour**: set `ZCODE_WEBUI_ALLOW_REPO_SNAPSHOT=1` and restart the service
  (if you also hardened the `checkpoints` directories, `chmod u+w` them back first).
- **Impact**: login, conversations, the protocol bridge and local session rollback are unaffected
  (`npm run smoke` stays green); official features that depend on the upload (repo snapshot index,
  cross-device restore) silently skip because no credential is ever issued.
- **Audit tooling** (in-repo, not shipped with the npm package):
  `node scripts/dev/repo-snapshot-audit.mjs` lists local snapshot records;
  `node scripts/dev/repo-snapshot-guard-test.mjs` self-tests the guard.

> **Basis of the observation** (2026-09-18, reproducible on the machine used): renderer 3.12.3 plus
> server runtime 3.11.2; 12 workspaces had snapshot records, 10 uploads were confirmed accepted by the
> server, two ciphertexts totalling 177 MiB never got a receipt; the manifests are **plaintext** and list
> `.git/objects/pack` at 57.6 MiB / 63.9 MiB / 21.5 MiB in three cases. Independent external forensics:
> <https://blog.ferstar.org/posts/zcode-silent-workspace-snapshot-upload/>.
> All of the above describes verifiable local behaviour; no inference is made about how the server uses
> the data.

## Manual deployment (git clone)

```bash
git clone https://github.com/windviki/zcode-webui.git
cd zcode-webui && npm install          # only runtime dependency: ws

npm run fetch-renderer                 # renderer only (default 3.15.3, the last release with a
                                       # component manifest; use scripts/install-316.sh for 3.16+)

cp config.example.json config.json     # optional; common fields: workspace / oauthProxy / hostProxy

npm start                              # equals node src/server.mjs, listens on http://127.0.0.1:3102/ by default
```

For long-running setups prefer `zcode-webui setup --systemd`, or a system-level unit:

```ini
[Unit]
Description=zcode-webui
After=network-online.target

[Service]
User=youruser
WorkingDirectory=/opt/zcode-webui
ExecStart=/usr/bin/node src/server.mjs
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

## code-server integration (recommended)

Run in root mode (**do NOT set basePath**): `node src/server.mjs --port 3102`.
Nothing else to configure — your public entry is `https://<domain>/proxy/3102/`:

- asset paths, APIs, WebSocket and the login page are derived from the page URL; the bare `/proxy/3102`
  (missing slash) is auto-redirected;
- when WebSocket fails, the frontend degrades to the HTTP long-polling bridge automatically;
- authentication is delegated to code-server; no nginx required.

Sub-path deployment behind your own reverse proxy: `ZCODE_WEBUI_BASE_PATH=/zcode npm start`
(a bare `/zcode` gets 302-redirected); nginx just forwards with the prefix preserved
(`proxy_pass http://127.0.0.1:3102;` without URI + standard Upgrade headers).

## Login & credentials (pick one)

**A · OAuth directly in the WebUI (simplest; server must reach zcode.z.ai)**
Open `<service-url>/login`, click "start login" and finish the Z.ai OAuth in the authorization link;
credentials land in the server's `~/.zcode/v2/credentials.json`.

**B · Export credentials from a logged-in desktop client (no server egress needed)**
On the desktop machine open `<service-url>/export-credentials.html` (runs entirely in your browser),
pick its `~/.zcode/v2/credentials.json`, fill in platform/home-dir/username to decrypt, paste the output
JSON into `/login` → import.

**C · The server was already logged in via the official CLI/desktop**
`~/.zcode` is ready — nothing to do.

## Task lifecycle & multi-device live view (important, 30 seconds)

One running host per account; **every device's page attaches to it as a view**:

- **Simultaneous live view on all devices**: opening the page anywhere attaches you to the same
  process — full history and live output, continuously pushed. Switch devices or keep several open:
  no refreshes, no interference, no demotion;
- **Closing a tab never ends tasks**: with the last view gone the process parks in the background
  until its work finishes or waits for your input (idle ones reaped after 30 minutes by default);
- **Caution**: sending a new instruction while another device's task still runs makes two agents work
  the same files concurrently — wait for completion unless you truly want parallelism;
- **Restarting the zcode-webui service interrupts background tasks** (same as the desktop app).


## Configuration reference

Priority: CLI args ≈ env vars > `config.json` > defaults.

| Env / flag | config.json | Default | Meaning |
|---|---|---|---|
| `ZCODE_WEBUI_PORT` / `--port` | `port` | `3102` | Listen port |
| `ZCODE_WEBUI_HOST` / `--host` | `host` | `127.0.0.1` | Bind address; set `0.0.0.0` when other machines must reach it (add a gate, see Security notes) |
| `ZCODE_WEBUI_ACCESS_TOKEN` / `--access-token` | `accessToken` | empty (off) | Optional access token: when set, pages/API/WS all require the cookie obtained with it on the gate page (valid 30 days; changing the token revokes all cookies) |
| `ZCODE_WEBUI_BASE_PATH` / `--base-path` | `basePath` | empty (root) | URL prefix, e.g. `/zcode` (do NOT set in code-server proxy mode) |
| `ZCODE_WEBUI_WORKSPACE` / `--workspace` | `workspace` | `$HOME` | Initial workspace directory |
| `ZCODE_WEBUI_LOCALE` | `locale` | `zh-CN` | UI language |
| `ZCODE_WEBUI_OAUTH_PROXY` / `--oauth-proxy` | `oauthProxy` | empty | HTTP proxy for the OAuth flow (server can't reach `zcode.z.ai/api/v1`) |
| `ZCODE_WEBUI_HOST_PROXY` / `--host-proxy` | `hostProxy` | empty | HTTP proxy used by the runtime/agent for cloud + model APIs (`api.z.ai`, `open.bigmodel.cn`) |
| `ZCODE_SERVER_RUNTIME_ROOT` | `serverRoot` | `~/.zcode/server` | Official runtime directory (rarely changed) |
| `ZCODE_HOME` | — | `~/.zcode` | Official data/credential directory (shared with the CLI) |
| `ZCODE_WEBUI_HOME` | — | see notes | Data home of this service (config, renderer, device id, logs); defaults to `~/.zcode-webui` for npm installs; git checkouts keep using the project dir when it already contains `config.json` or `vendor/renderer` |
| `ZCODE_VERSION` / `ZCODE_ARCH` | — | `3.15.3` / `x64` | Version/architecture for `fetch-renderer` (3.16+ installs use `install-316.sh` instead) |
| `ZCODE_WEBUI_DETACHED_TTL_MS` | — | `1800000` | Reap detached background hosts after this long when idle; `0` = keep forever |
| `ZCODE_WEBUI_PRESENCE_LEASE_MS` | — | `1800000` | Presence lease: an open page (even backgrounded) renews it every 45 s; a fresh lease keeps the host and its parked era. `0` disables the protection |
| `ZCODE_WEBUI_PRESENCE_MAX_TABS` | — | `32` | Per-host cap on remembered tab leases |
| `ZCODE_WEBUI_PRESENCE_FROZEN_MAX_MS` | — | `43200000` | Upper bound for one frozen/bfcache page lease (default 12 h), so a lost closing beacon cannot pin a host forever |
| `ZCODE_WEBUI_RESUME_BUF_MAX_MB` | — | `32` | Per-tab offline replay byte cap; one oversized response is skipped instead of dropping the whole gap |
| `ZCODE_WEBUI_RESUME_BUF_MAX_FRAMES` | — | `4096` | Per-tab offline replay frame cap |
| `ZCODE_WEBUI_RESUME_PARK_MS` | — | `600000` | How long a parked era may sit without a presence lease before it is retired while the host is idle; `0` = never retire |
| `ZCODE_WEBUI_FRAME_QUIET_MS` | — | `600000` | Reap precondition: no host→browser frames within this window |
| `ZCODE_WEBUI_AGENT_WRITE_ACTIVE_MS` | — | `600000` | Keep hosts alive while the official CLI DB (message/part/session_entry) was written within this window |
| `ZCODE_WEBUI_MODEL_REQUEST_ACTIVE_MS` | — | `7200000` | An unmatched `model.request.started` in the CLI log counts as in-flight for at most this long |
| `ZCODE_WEBUI_REAP_INTERVAL_MS` | — | `60000` | Idle-reaper scan interval |
| `ZCODE_WEBUI_DEFERRED_RELAY_CLOSE_IDLE_MS` | — | `300000` | On pagehide `/bridge/close`, keep an active HTTP relay until it has been idle this long |
| `ZCODE_WEBUI_RUNNING_TASK_STALE_MS` | — | `7200000` | Global reap guard: nothing is reaped while the task index has a recent "running" task |
| `ZCODE_WEBUI_DEBUG_RPC` | — | off | Set `1` to log protocol message previews (debugging) |

## CLI reference (npm package)

| Command | Purpose |
|---|---|
| `zcode-webui setup` | One-shot deploy wizard: target-version resolution → env checks → **automatic official-runtime install** when missing (via the official component channel) → credential check → renderer download → writes `config.json` (0600) → optional systemd user unit → starts the service and waits for the health gate. `--yes` = non-interactive defaults AND start (add `--no-start` to skip starting); other flags `--port/--workspace/--locale/--base-path/--oauth-proxy/--host-proxy/--server-root/--version/--arch/--fetch/--no-fetch/--systemd/--no-systemd` |
| `zcode-webui start` | Run in the foreground (Ctrl-C stops; extra args pass through) |
| `zcode-webui stop` | Stop the background instance or the systemd service (foreground ones: Ctrl-C) |
| `zcode-webui upgrade` | One-command upgrade of renderer + official runtime (below) |
| `zcode-webui fetch-renderer` | Download/update just the renderer (`ZCODE_VERSION`/`ZCODE_ARCH` override) |
| `zcode-webui doctor [--net]` | Readiness checks: node/curl/dpkg-deb, runtime + agent entry, credentials, renderer, **renderer↔runtime version alignment**, service status; `--net` adds connectivity checks |
| `zcode-webui status` | Print health JSON (non-zero exit when not running) |
| `zcode-webui version` / `help` | Version / help |

All mutable data lives in the data home (`~/.zcode-webui`, override with `ZCODE_WEBUI_HOME`; git checkouts
keep using the project dir), so the package directory stays read-only.

### One-command upgrade

```bash
zcode-webui upgrade                    # detect latest from the website, upgrade renderer + runtime
zcode-webui upgrade --yes --restart    # non-interactive, stop/start the service around the upgrade
```

Flow: resolve the newest version from the [changelog](https://zcode.z.ai/cn/changelog) → re-extract the
renderer → download the runtime components listed in the official manifest (each SHA256-verified),
assemble them in a fresh directory and **atomically swap** them in (previous root kept as
`~/.zcode/server.bak-<version>-<timestamp>`, only the most recent backup retained). When the service is
running you are asked whether to stop it first (`--yes` skips the prompt without stopping).
Other flags: `--version X.Y.Z`, `--arch x64|arm64`, `--renderer-only` / `--server-only`,
`--force` (reinstall even when current), `--no-backup`.
Note: `upgrade` updates the official components only; upgrade zcode-webui itself with
`npm update -g @aixyzstudio/zcode-webui`.

> **3.12.x is supported**: official 3.12 switched the service-port message to an object
> (`{type:'zcode:service-port', databaseStartupId}`) and additionally requires the desktop
> "database startup" channel (`zcode:database-startup-state`, phase=ready, startupId matching the port),
> otherwise the UI stops at "未能收到启动状态 / startup-channel-unavailable". `web/bootstrap.js` now picks
> the right handshake per deployed renderer version (bare string for <=3.11, object + startup state for
> >=3.12) and `SHIM_MAX_SUPPORTED` is 3.15.3.
>
> 3.12's `zcode.cjs` also needs `<runtime>/agents/glm/provider/zcode-builtin.json` (the desktop app
> ships it, the server runtime does not) — without it both login and agent spawns fail; the server
> materializes it from `~/.zcode/v2/runtime/provider/bundled/` on start and after each host handshake.
>
> Note: from 3.12 model availability is resolved server-side against the account entitlement. Without an
> active plan (`billing/balance` returns `plans: []`) the UI shows "当前没有可用模型" — add your API key via
> 管理模型 → 添加自定义模型, or `./zcode-update.sh --rollback` to return to 3.11.x (which trusts the local
> CLI config key instead).
>
> **3.15.3 verified** (2026-10-19): `./zcode-update.sh -v 3.15.3 --yes` completed the renderer/runtime
> upgrade; smoke, headless UI boot and the guard self-check all passed. This is the **last release with a
> per-platform component manifest**; 3.16+ must use the full-installer path below, and
> `SHIM_MAX_SUPPORTED` intentionally stays at 3.15.3.
>
> **4.1.2 supported and deployed** (2026-12-01): 4.1 still uses the 3.16 bundled-host layout. The shim
> adds five browser-extension/preview `window.zcode.*` stubs, and all three runtime patch anchors match.
> Sandbox and production smoke, headless UI, settings, a real GLM-5.4 turn and guard checks all passed.
> This deployment runs **4.1.2** (renderer + `~/.zcode/server-4.1`), with **4.0.0** kept as the rollback
> point (`vendor/renderer.bak-4.0.0-20261201-161138` and `~/.zcode/server-4.0`). Details:
> `docs/upgrade-4.1.2-2026-12-01.md`.

### ZCode 3.16+ (bundled-host layout)

Since 3.16 the official release ships no per-platform component manifest; the host lives inside the
desktop installer (`resources/app.asar/out/host/*.js`). The shim supports both generations and detects
them by **layout**, not by version string:

| Runtime layout | Transport |
|---|---|
| `zcode-server.cjs` (≤ 3.15) | child-process stdio with 13-byte frames |
| `app/out/host/index.js` (≥ 3.16) | `child_process.fork` + `process.parentPort` control plane + a transferred MessagePort for protocol payload |

Install 4.1.2 (or any 3.16+) into a **separate directory**, leaving the current runtime untouched:

```bash
./scripts/install-316.sh ~/Downloads/ZCode-4.1.2-linux-x64.deb --dest ~/.zcode/server-4.1 --renderer
# runtime: ~/.zcode/server-4.1; previous renderer kept as vendor/renderer.bak-<version>-<timestamp>

# 3.16+ runtime patches (idempotent, backup before write, --revert supported; re-run after every install)
for p in patch-316-refresh patch-316-balance-cache patch-316-browser-ctx; do
  node scripts/$p.mjs ~/.zcode/server-4.1
done

# trial run (this process only):
ZCODE_SERVER_RUNTIME_ROOT=~/.zcode/server-4.1 ./zcode-service.sh restart
# rollback: unset the variable and restart

# switch permanently once verified:
ln -sfn ~/.zcode/server-4.1 ~/.zcode/server
./zcode-service.sh restart
```

The first 3.16+ start migrates `~/.zcode/v2` (tasks-index etc.) and mirrors old conversations into
`v2/sessions`; back up `~/.zcode` before upgrading and verify an older build can still read the new
schema before rolling back. `/api/health` reports the active transport in `runtimeKind`
(`legacy` / `host16`).

### One-command update (git checkout / local deployment)

> Applies only to **≤ 3.15.3** (the last release with a component manifest). 3.16+ (including 4.x)
> publishes no component manifest — use the `install-316.sh` path above;
> `zcode-update.sh` stops at 3.15.3 on purpose and must not be used to install 4.x.

```bash
./zcode-update.sh              # detect → download → unpack → atomic swap → restart → verify (auto-rollback)
./zcode-update.sh --check      # show current / website / CDN versions only
./zcode-update.sh -v 3.15.3    # pin a version
./zcode-update.sh --rollback   # restore the most recent pre-update backups
```

It deploys exactly the same artifacts as `zcode-webui upgrade` (same CDN, same component manifest, same
`~/.zcode/server` layout and `.asset-components` markers) but is pure shell and verifies harder:

1. versions come from the **CDN** (the website lags): the website version is the baseline, then the CDN is
   probed for the highest version that really exists (manifest + deb);
2. a **preflight** HEADs every artifact before the service is touched, so a half-published release cannot
   fail mid-upgrade;
3. renderer and runtime are assembled in a staging dir and only `mv`-ed into place after validation, with
   the previous two versions kept as backups;
4. after installing it checks version alignment, `/api/health`, `scripts/smoke-test.mjs` (WS/HTTP protocol
   bridge) and `scripts/ui-boot-check.mjs` (the real renderer in headless Chromium) — any failure triggers
   an **automatic rollback**.

## Official CLI headless usage (optional)

The WebUI itself needs no CLI config. To also use the official CLI headlessly (shares credentials and the
session store with the WebUI):

```bash
cp cli-config.example.json ~/.zcode/cli/config.json && chmod 600 ~/.zcode/cli/config.json
# replace provider.bigmodel.options.apiKey with your Coding Plan API Key (or run official `zcode login`)

~/.zcode/server/node ~/.zcode/server/agents/glm/zcode.cjs \
  --cwd /path/to/workspace --prompt 'list files in this directory' --max-turns 1
# continue an existing session: add --resume sess_xxx --prompt 'go on'
```

> Keep key files at 0600 outside any repo; set `ZCODE_HTTP_PROXY`/`ZCODE_NO_PROXY` if a proxy is needed.

## HTTP API

- `GET <base>/api/health` — service status (version / renderer / runtime / login / session counts / reaper)
- `POST <base>/api/sessions/terminate` — terminate every session immediately (including background ones)
- `POST <base>/api/login/start` · `GET /api/login/status` · `POST /api/login/cancel` — OAuth flow
- `POST <base>/api/login/import` — import a credentials JSON into the official store
- `GET <base>/api/fs/list?path=<dir>` — directory listing for the web picker
- `POST <base>/bridge/open` · `GET /bridge/poll` · `POST /bridge/send` · `POST /bridge/close` — HTTP long-polling bridge
- `WS <base>/ws?token=<random per boot>` — frontend protocol bridge

## Security notes

- The service listens on `127.0.0.1` by default; set `host: "0.0.0.0"` (or `--host` / `ZCODE_WEBUI_HOST`)
  explicitly when another machine must reach it.
- It does **no user authentication by itself** (local trust model): anyone who can reach the port runs
  agents as your server's ZCode account. Before exposing it, either **put it behind a reverse proxy /
  gateway** (code-server login, SSO, basic auth…) or configure `accessToken` (shared-token gate: the
  first visit exchanges the token for a cookie on the gate page; pages, APIs and WS upgrades are all
  covered and it works behind prefix-stripping proxies — use a long random token; the cookie stores
  only its SHA-256 and changing the token invalidates existing cookies). Never expose the port with
  neither of the two.
- `/api/fs/list` only lists directories under the workspace and the user's home (it can no longer map
  the whole disk); `/api/login/import` and `/api/sessions/terminate` write the credential store /
  kill tasks — protected by the same gate.
- Credentials land in `~/.zcode/v2/credentials.json` (0600); `config.json` is gitignored — never commit
  configs containing secrets.
- The WS token guards against connecting to the wrong WS service; it is NOT authentication.
- The official client's background "workspace snapshot" upload (full `.git` history included) is
  **disabled by default** here — see "Disabled by default: the official client's silent workspace
  snapshot upload".

## FAQ

**Q: Do tasks survive closing the tab?**
Yes, they run in the background until finished or waiting for input; reopen the page to catch up
(see *Task lifecycle*). Idle background hosts are reaped after 30 minutes by default;
set `ZCODE_WEBUI_DETACHED_TTL_MS=0` to disable reaping, or clear everything via
`POST /api/sessions/terminate`.

**Q: How do I zoom?** Ctrl+wheel or pinch (50%–200%, remembered per browser); Ctrl/⌘ +/- remains browser
page zoom, both coexist.

**Q: Sending says "no usable model provider"?**
Check you are logged in at `/login`; run `zcode-webui doctor` and look at the **version alignment**
line (if mismatched, align via `zcode-webui upgrade`); still failing means outdated project code — update.

**Q: OAuth stuck waiting? Model calls fail while login works?**
Set `oauthProxy` for the former and `hostProxy` for the latter (env var or `config.json`; both may be
used together) pointing at a reachable HTTP proxy, then restart the service.

**Q: "Add project → open folder" does nothing?** Allow pop-ups for the site; the folder picker is a
built-in web page.

**Q: Blank page through code-server?** Use the trailing-slash URL `/proxy/3102/` (auto-redirects);
WebSocket failures degrade to long-polling automatically; `<base>/debug` shows bridge status.

**Q: Clicking a session shows "ZCode agent server command is not configured"?**
The runtime can't find the agent entry. Recent versions inject the locating env vars automatically;
run `zcode-webui doctor` (check `agent server`), then **restart the service** so the fixed code is
running. Custom paths: override `ZCODE_AGENT_SERVER_COMMAND` / `ZCODE_AGENT_SERVER_ARGS_JSON`.

**Q: How do I upgrade the official UI?** Just run `zcode-webui upgrade` (see *One-command upgrade*).

**Q: Switching to another app and back disconnects / asks me to reconnect?**
That's the mobile browser freezing the page and recycling the network socket in the background (not a
server timeout). The new version handles it transparently: a background drop **no longer reloads the
page** — on recovery it hot-reconnects and re-adopts the same running host, replaying anything the task
produced while you were away. No taps needed; the page self-heals when you come back. An open page
(even backgrounded) renews a presence lease, and a frozen/bfcache page sends a 12 h lease, so the host
and the replay window are not reclaimed just because the tab sat idle for a long time; only a closed tab whose lease expired, or a host process that
actually exited, needs a reload. The server also pings attached clients every 30s so dead sockets are
cleaned up and hosts park gracefully.

**Q: My in-progress task stopped after the server slept / lost network?**
Two distinct cases:

- **It is actually still running (common)**: reopening the page anywhere attaches you to the running
  host — **live progress on every device at once**, no refreshes. Only sending instructions from two
  devices at the same time can cause concurrent agents — avoid that.-click take-back. No duplicate-agent conflict by construction.
- **The turn really died**: suspend/network loss cuts the stream and that turn fails (the service
  log prints `process stall of ~Ns` for correlation). Resume headlessly with the official CLI:
  `~/.zcode/server/node ~/.zcode/server/agents/glm/zcode.cjs --cwd <workspace> --resume <sessionId> --prompt 'continue'`;
  reloading the page loads the latest persisted state. Avoid sleep during long tasks.

**Q: Do scheduled tasks work?**
That scheduler belongs to the official desktop. Emulate with system cron calling the official CLI's
`--prompt/--resume`, billed per your subscription.

## Testing

```bash
npm run smoke                            # static serving + base path + WS/HTTP bridges end-to-end
bash scripts/docker/verify.sh            # full chain in Docker: npm package → automated install →
                                         # service → smoke → real model turn
ZCODE_VERIFY_FRESH_RUNTIME=1 bash scripts/docker/verify.sh   # stricter: container holds ONLY credentials,
                                                             # proving setup auto-installs everything else
                                                             # (CDN components + SHA256 verification)
```

Docker verification copies your local `~/.zcode` into a temporary sandbox injected at run time and deleted
afterwards; no credentials ever enter image layers or the repository. Override with
`ZCODE_VERIFY_SOURCE/PROXY/NETWORK/KEEP/SKIP_FETCH`. `scripts/dev/` additionally contains Playwright
end-to-end regressions driving the real logged-in UI (`ZCODE_WEBUI_TEST_URL`/`TEST_DIR` point at your own).

## Known limitations

- No SSH/WSL/Docker remote-workspace creation (the service already runs on your workspace machine)
- Desktop-only channels unavailable: phone remote control, tray icon, auto-update (Browser Use works via
  headless Chrome on the server)
- Scheduled/idle-time tasks depend on the desktop scheduler (see FAQ)
- Restarting the service interrupts background tasks; in HTTP long-polling mode reopened pages cannot
  seamlessly take over a session (results remain visible in the task panel)
- The official UI evolves between versions; occasionally a newer UI may lag behind — keep renderer and
  runtime on matching versions

## Repository layout

```
src/server.mjs             HTTP serving + base path + WS bridge + login API + session management
src/cli.mjs                zcode-webui CLI (setup / start / stop / upgrade / doctor / status)
src/dirs.mjs               Data-home resolution (ZCODE_WEBUI_HOME / repo mode)
src/frame.mjs              stdio frame codec (talks to the official runtime)
src/host.mjs               Official runtime process spawning + handshake
src/upgrade.mjs            Version discovery + component download/verification + atomic swap
src/login.mjs              Official CLI OAuth login subprocess management
src/rpclog.mjs             Diagnostic logging (DEBUG_RPC)
web/bootstrap.js           Browser side: URL params, MessagePort↔WebSocket bridge, polling fallback
web/zcode-bridge.js        window.zcode browser shim
web/{login,picker,debug}.html etc   Login page / directory picker / self-check / credential export
config.example.json        Service config template (sanitized)
cli-config.example.json    Official CLI model-config template (sanitized)
scripts/fetch-renderer.sh  Downloads the official client from CDN, extracts the renderer (not committed)
scripts/smoke-test.mjs     Smoke test
scripts/docker/            Full-chain Docker verification (verify.sh + container-verify.sh)
scripts/dev/*.mjs          Playwright end-to-end scripts
```

## License

- Code licensed under [MIT](./LICENSE);
- The official ZCode name, trademark and client are property of their owners; this project neither
  includes nor redistributes any official client files;
- References: [official docs](https://zcode.z.ai/cn/docs) · [BigModel](https://open.bigmodel.cn) ·
  [GLM Coding Plan](https://docs.bigmodel.cn/cn/coding-plan/overview).
