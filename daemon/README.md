# tulu daemon

An always-on background service on tulu. It starts, stops, watches and restarts the services in [`../config/services.yaml`](../config/services.yaml) and serves their state on `http://127.0.0.1:7341`. The widgets, the tray panel and the CLI all talk to it; nothing else starts or stops services.

It's TypeScript run directly by Node (22.18+, tulu has 24), with one dependency (`yaml`). No build step.

## Setup on tulu

Do these once, signed in as `lalli`.

1. **Clone** this repo, e.g. to `C:\dev\tulu-cathedral`.
2. **Let the daemon control ComfyUI.** In WSL:
   ```bash
   bash /mnt/c/dev/tulu-cathedral/scripts/wsl-sudoers.sh
   sudo systemctl disable comfyui   # it now starts from the panel, not at boot
   ```
   The sudo rule allows exactly `systemctl start|stop|restart comfyui` without a password, nothing else.
3. **Install the daemon** in a normal PowerShell (not admin):
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\dev\tulu-cathedral\scripts\install-daemon.ps1
   ```
   This adds a Task Scheduler task, `tulu-daemon`, that starts at logon without a window and restarts the daemon if it exits.
4. **Check it:**
   ```powershell
   cd C:\dev\tulu-cathedral\daemon
   node src/cli.ts                     # status of everything
   node src/cli.ts start comfyui
   node src/cli.ts stop comfyui        # asks for --force while a job runs
   node src/cli.ts secrets imagegen-tunnel
   node src/cli.ts logs tulus-theater
   ```

Logs are in `%LOCALAPPDATA%\tulu-daemon\logs`, one file per service, rotated at 5 MB. To remove it: `scripts\uninstall-daemon.ps1`.

## What it does

- **Autostart:** services with `autostart: true` start when the daemon starts (after their `depends_on`). Today: the imagegen viewer, Tulu's Theater and The Household Familiar.
- **Crash restarts:** a process the daemon started that exits on its own is restarted with backoff (2 s, 4 s, 8 s...). After 5 crashes in 10 minutes it gives up and shows `crashed`.
- **Health:** every 10 s (or the service's own `poll_seconds`), through each service's `health` check. A service whose last check is still running is skipped. Services started some other way (by hand, or before a daemon restart) show up as running too.
- **Busy guard:** stopping or restarting ComfyUI while a job runs returns "needs confirm" until it's repeated with force.
- **Secrets:** the tunnel's URL and token are read from its output and kept in memory only while it runs. Its output is never written to disk, and they're only served from `/secrets`.
- **Slow PC:** one-shot commands are launched from a worker thread, so the API keeps answering while Windows is slow to launch them. `daemon.log` records commands that take over 5 s, and freezes with the PC's CPU and memory at that moment.
- Stopping the daemon leaves services running. The next daemon picks them up.

## API

GETs need nothing. POSTs need the header `X-Tulu-Daemon: 1`.

| | |
|---|---|
| `GET /api/health` | `{ ok: true }` |
| `GET /api/services` | `{ groups, services }` with each service's state, statuses, actions |
| `GET /api/services/:id` | one service |
| `GET /api/services/:id/logs?n=100` | recent output |
| `GET /api/services/:id/report?n=30` | plain-text report for pasting to Claude: full error, cwd, start command, last log lines (the widgets' ⧉ button on a crashed row copies this) |
| `GET /api/services/:id/secrets` | captured secrets, e.g. the tunnel token |
| `POST /api/services/:id/start` | |
| `POST /api/services/:id/stop[?force=1]` | 409 `{ needs_confirm: true }` while busy |
| `POST /api/services/:id/restart[?force=1]` | |
| `POST /api/services/:id/actions/:action[?force=1]` | 409 for actions marked `confirm` |
| `GET /api/widgets/template` | the widgets' Adaptive Card template, read from `widgets/templates/group.json` on each request |
| `GET /api/widgets/:group?size=small\|medium\|large` | one widget's card data. Also `confirm=id:op`, `note=`, `noteColor=` (set by the widget provider) |

States: `stopped`, `starting`, `running`, `busy`, `unhealthy`, `stopping`, `crashed`, `unknown`, and `task` for things with nothing to start (the daily wallpaper).

**Why the guards:** any web page you open can send requests to `127.0.0.1`. The daemon binds to 127.0.0.1 only. It rejects any Host header other than `127.0.0.1`/`localhost` on its port, which stops DNS-rebinding tricks. It requires the custom header on POSTs, which browsers can't send cross-origin without a CORS preflight the daemon never allows. And it can only run commands written in `services.yaml`.

## Config format

```yaml
daemon: { port: 7341, log_dir: '%LOCALAPPDATA%\tulu-daemon\logs', poll_seconds: 10 }
runners:            # how a command string becomes a process; the command is the last argument
  wsl: { exec: [wsl.exe, -d, Ubuntu-24.04, -e, bash, -lc], prefix: "cd ~ && " }
groups:                                     # one widget per group
  - { id: imagegen, name: imagegen, widget: { headline: comfyui.queue, secrets: imagegen-tunnel, open: imagegen-viewer } }
services:
  - id: my-app
    group: imagegen
    name: My app
    runner: wsl                      # default: PowerShell on Windows, bash elsewhere
    cwd: 'C:\dev\my-app'             # optional; env: {} too
    start: { run: "npm start" }      # run = the daemon owns the process; exec = one-shot (e.g. systemctl)
    stop: { exec: "...", kill_port: 3000 }   # stop command, then kill own process tree, then the port's owner
    autostart: true
    restart_on_crash: true           # default: same as autostart
    depends_on: [other-id]
    start_timeout_s: 30
    stop_timeout_s: 20               # still up after this = the stop failed
    poll_seconds: 300                # check less often than the daemon's poll_seconds
    health: { http: "http://127.0.0.1:3000/health", expect_json: { ok: true } }  # or { tcp: 3000 } or { exec: "..." }
    busy_on_timeout: true            # a timed-out health check means busy
    busy: { http: "http://...", path: queue_running }   # stop/restart need force while non-empty
    statuses:
      - { key: queue, label: Queue, http: "http://...", format: "{queue_running|len} running" }
      - { key: last, label: Last run, file: 'C:\x\daily.log', format: "{|lastline}" }
      - { key: s, label: Schedule, exec: "some command" }   # or `path: a.b` instead of format
    actions:
      - { id: backup, label: Back up, confirm: false, call: { http: "POST http://..." } }
      - { id: two-step, label: Cancel, call: [ { http: "POST http://a" }, { exec: "..." } ] }
    capture:                          # values parsed from output (first regex group)
      - { key: token, label: Token, regex: 'Token\W+(\S+)', secret: true }
    no_log: true                      # never write output to disk
```

Format ops: `len`, `gib` (bytes to GiB), `yesno`, `lastline`, `names` (a list as "Milk, Coffee"), `bar` (0–1 as `▰▰▰▱▱▱▱▱`). Paths are dotted, with numbers for array items (`devices.0.vram_free`). An empty path means the whole value.

## Known gaps

- Tulu's Theater is on hold (`autostart: false`) until its pending PRs merge. Its start command (`npx tsx src/index.ts` in `apps\server` with `NODE_ENV=production`) is untested.

## npm scripts (in `daemon/`, on tulu)

| | |
|---|---|
| `npm run daemon:restart` | reinstall and restart the background daemon, e.g. after `git pull` |
| `npm run daemon:install` / `daemon:uninstall` | the logon task, same as the scripts in `scripts\` |
| `npm start` | run the daemon in this terminal instead (stop the background one first) |
| `npm run status` | status of everything (`npm run cli -- start comfyui` etc. for the rest) |
| `npm run widgets:install -- -Msix <file>` | install the Windows widgets |

## Development

```bash
npm install
npm test          # node:test, with a fake service, runs on Linux too
npm run typecheck
```
