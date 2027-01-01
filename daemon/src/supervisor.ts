import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import type { ActionDef, Call, Config, ServiceDef } from "./config.ts";
import { checkHealth, getPath, httpCall, readStatus, runCall, type HealthResult } from "./checks.ts";
import { missingFolderMessage } from "./folders.ts";
import { LogFile } from "./logs.ts";
import { alive, killTree, pidOnPort, runOnce, sleep, spawnLong } from "./proc.ts";

export type State = "stopped" | "starting" | "running" | "busy" | "unhealthy" | "stopping" | "crashed" | "unknown" | "task";

/** A request the caller has to repeat with force, e.g. stopping a busy service. */
export class NeedsConfirm extends Error {}

const CRASH_WINDOW_MS = 10 * 60_000;
const MAX_CRASHES = 5;

export class Service {
  state: State = "unknown";
  child?: ChildProcess;
  health: HealthResult | "none" = "none";
  statuses: Record<string, string> = {};
  captured: Record<string, string> = {};
  lastError?: string;
  /** True while the daemon or the person wants it running; used for crash restarts. */
  private wanted = false;
  private crashes: number[] = [];
  private busyOp = false;
  readonly log: LogFile;
  readonly def: ServiceDef;
  private cfg: Config;
  private all: Map<string, Service>;

  constructor(def: ServiceDef, cfg: Config, all: Map<string, Service>) {
    this.def = def;
    this.cfg = cfg;
    this.all = all;
    this.log = new LogFile(cfg.daemon.log_dir, def.id, true);
  }

  get runner() {
    return this.def.runner ? this.cfg.runners[this.def.runner] : undefined;
  }

  get ownedAlive() {
    return Boolean(this.child?.pid && this.child.exitCode === null && this.child.signalCode === null && alive(this.child.pid));
  }

  async poll() {
    if (this.busyOp) return;
    if (this.def.kind === "task") {
      this.state = "task";
      await this.refreshStatuses();
      return;
    }
    const h = await this.checkHealth();
    // The same check that makes stop() ask first, so the card says "Busy" whenever a stop would be refused.
    const busy = h === "up" && (await this.isBusy());
    if (this.busyOp) return;
    this.health = h;
    if (h === "up") this.state = busy ? "busy" : "running";
    else if (h === "timeout") this.state = this.def.busy_on_timeout ? "busy" : "unhealthy";
    else if (h === "none") this.state = this.ownedAlive ? "running" : this.def.start ? "stopped" : "unknown";
    else if (this.ownedAlive) this.state = "unhealthy";
    else if (this.state !== "crashed") this.state = "stopped";
    if (this.state === "running" || this.state === "busy") await this.refreshStatuses();
    else this.statuses = {};
  }

  private async checkHealth(): Promise<HealthResult | "none"> {
    if (!this.def.health) return "none";
    return checkHealth(this.def.health, this.cfg, this.ownedAlive, this.def.runner);
  }

  async refreshStatuses() {
    const out: Record<string, string> = {};
    await Promise.all(
      (this.def.statuses ?? []).map(async (s) => {
        try {
          out[s.key] = await readStatus(s, this.cfg, this.def.runner);
        } catch (e) {
          out[s.key] = "?";
        }
      }),
    );
    this.statuses = out;
  }

  async isBusy(): Promise<boolean> {
    if (!this.def.busy) return false;
    try {
      const v = getPath((await httpCall(this.def.busy.http, 3000)).body, this.def.busy.path);
      return Array.isArray(v) ? v.length > 0 : Boolean(v);
    } catch {
      return this.def.busy_on_timeout ?? false;
    }
  }

  async start(): Promise<void> {
    if (!this.def.start) throw new Error(`${this.def.id} can't be started from the daemon`);
    if (this.busyOp) throw new Error(`${this.def.id} is already starting or stopping`);
    this.wanted = true;
    for (const dep of this.def.depends_on ?? []) {
      const d = this.all.get(dep)!;
      if (d.state !== "running" && d.state !== "busy") {
        this.log.write(`starting dependency ${dep}`);
        await d.start();
      }
    }
    if ((await this.checkHealth()) === "up") {
      this.state = "running";
      return;
    }
    this.busyOp = true;
    this.state = "starting";
    this.lastError = undefined;
    try {
      // Node reports a missing cwd as "spawn <runner> ENOENT", which points at the wrong thing.
      if (this.def.cwd && !existsSync(this.def.cwd)) throw new Error(missingFolderMessage(this.def.cwd));
      if ("run" in this.def.start) this.spawn(this.def.start.run);
      else {
        this.log.write(`start: ${this.def.start.exec}`);
        const r = await runOnce(this.runner, this.def.start.exec, { cwd: this.def.cwd, env: this.def.env, timeoutMs: 120_000 });
        if (r.code !== 0) throw new Error(`start command failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(-500)}`);
      }
      await this.waitFor("up", (this.def.start_timeout_s ?? 30) * 1000);
      this.state = "running";
    } catch (e) {
      this.lastError = (e as Error).message;
      this.log.write(`start failed: ${this.lastError}`);
      this.state = this.ownedAlive ? "unhealthy" : "crashed";
      throw e;
    } finally {
      this.busyOp = false;
    }
    await this.refreshStatuses();
  }

  private spawn(command: string) {
    this.log.write(`run: ${command}`);
    const child = spawnLong(this.runner, command, { cwd: this.def.cwd, env: this.def.env });
    this.child = child;
    this.captured = {};
    const captures = (this.def.capture ?? []).map((c) => ({ ...c, re: new RegExp(c.regex) }));
    for (const stream of [child.stdout!, child.stderr!]) {
      createInterface({ input: stream }).on("line", (line) => {
        for (const c of captures) {
          const m = line.match(c.re);
          if (m) this.captured[c.key] = m[1] ?? m[0];
        }
        if (!this.def.no_log) this.log.write(line);
      });
    }
    child.on("error", (e) => {
      this.lastError = e.message;
      this.log.write(`process error: ${e.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.log.write(`exited (code ${code}, signal ${signal})`);
      this.captured = {};
      if (this.state === "stopping" || !this.wanted) return;
      this.onCrash(`exited with code ${code ?? signal}`);
    });
  }

  private onCrash(reason: string) {
    this.lastError = reason;
    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < CRASH_WINDOW_MS);
    this.crashes.push(now);
    const restart = this.def.restart_on_crash ?? this.def.autostart ?? false;
    if (!restart || this.crashes.length > MAX_CRASHES) {
      this.state = "crashed";
      if (restart) this.log.write(`gave up after ${MAX_CRASHES} crashes in 10 minutes`);
      return;
    }
    const delay = 2000 * 2 ** (this.crashes.length - 1);
    this.state = "crashed";
    this.log.write(`restarting in ${delay / 1000}s`);
    setTimeout(() => {
      if (this.wanted && !this.busyOp && !this.ownedAlive) this.start().catch(() => {});
    }, delay);
  }

  private async confirmIfBusy(doing: string, force: boolean) {
    if (force || !(await this.isBusy())) return;
    // The widget only shows "Stop anyway?" for a busy service; don't make it wait for the next poll.
    if (this.state === "running") this.state = "busy";
    throw new NeedsConfirm(`${this.def.name} is busy. ${doing} it cancels the running job.`);
  }

  async stop(force = false): Promise<void> {
    if (!this.def.start) throw new Error(`${this.def.id} can't be stopped from the daemon`);
    if (this.busyOp) throw new Error(`${this.def.id} is already starting or stopping`);
    await this.confirmIfBusy("Stopping", force);
    this.wanted = false;
    this.busyOp = true;
    this.state = "stopping";
    this.lastError = undefined;
    let commandError = "";
    try {
      if (this.def.stop?.exec) {
        this.log.write(`stop: ${this.def.stop.exec}`);
        const r = await runOnce(this.runner, this.def.stop.exec, { cwd: this.def.cwd, env: this.def.env, timeoutMs: 60_000 });
        if (r.code !== 0) {
          commandError = `stop command ${r.timedOut ? "timed out" : `exited ${r.code}`}: ${(r.stderr || r.stdout).trim().slice(-300)}`;
          this.log.write(commandError);
        }
      }
      if (this.child?.pid && this.ownedAlive) await killTree(this.child.pid);
      const port = this.def.stop?.kill_port;
      if (port && (await this.checkHealth()) !== "down") {
        const pid = await pidOnPort(port);
        if (pid) {
          this.log.write(`killing process ${pid} on port ${port}`);
          await killTree(pid);
        }
      }
      await this.waitFor("down", (this.def.stop_timeout_s ?? 20) * 1000);
      this.state = "stopped";
      this.statuses = {};
      this.captured = {};
    } catch (e) {
      this.lastError = [(e as Error).message, commandError].filter(Boolean).join("; ");
      this.log.write(`stop failed: ${this.lastError}`);
      this.state = "unhealthy"; // until the next poll looks again
      throw new Error(this.lastError);
    } finally {
      this.busyOp = false;
    }
  }

  async restart(force = false) {
    await this.confirmIfBusy("Restarting", force);
    await this.stop(true);
    await this.start();
  }

  async action(id: string, force = false): Promise<{ ok: boolean; output: string }> {
    const a: ActionDef | undefined = this.def.actions?.find((x) => x.id === id);
    if (!a) throw new Error(`unknown action ${id}`);
    if (a.confirm && !force) throw new NeedsConfirm(`Confirm: ${a.label}`);
    const calls: Call[] = Array.isArray(a.call) ? a.call : [a.call];
    let last = { ok: true, output: "" };
    for (const c of calls) {
      this.log.write(`action ${id}`);
      last = await runCall(c, this.cfg, this.def.runner, this.def.cwd);
      if (!last.ok) break;
    }
    setTimeout(() => this.poll().catch(() => {}), 500);
    return last;
  }

  private async waitFor(want: "up" | "down", timeoutMs: number) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const h = await this.checkHealth();
      if (want === "up" && (h === "up" || (h === "none" && this.ownedAlive))) return;
      if (want === "down" && (h === "down" || (h === "none" && !this.ownedAlive))) return;
      if (want === "up" && this.child && !this.ownedAlive && "run" in this.def.start!) throw new Error("process exited during start");
      await sleep(500);
    }
    throw new Error(`not ${want === "up" ? "healthy" : "stopped"} after ${Math.round(timeoutMs / 1000)}s`);
  }

  snapshot() {
    const d = this.def;
    const secretKeys = new Set((d.capture ?? []).filter((c) => c.secret).map((c) => c.key));
    return {
      id: d.id,
      group: d.group,
      name: d.name,
      description: d.description,
      state: this.state,
      controllable: Boolean(d.start),
      owned: this.ownedAlive,
      autostart: d.autostart ?? false,
      open_url: d.open_url,
      ports: d.ports ?? [],
      last_error: this.lastError,
      statuses: (d.statuses ?? []).map((s) => ({ key: s.key, label: s.label, value: this.statuses[s.key] ?? null })),
      captured: (d.capture ?? [])
        .filter((c) => !secretKeys.has(c.key))
        .map((c) => ({ key: c.key, label: c.label, value: this.captured[c.key] ?? null })),
      has_secrets: [...secretKeys].some((k) => this.captured[k]),
      actions: (d.actions ?? []).map((a) => ({ id: a.id, label: a.label, confirm: a.confirm ?? false })),
    };
  }

  /**
   * Plain text for pasting into a chat with Claude when something's wrong: the full error,
   * what the daemon tried to run, and the last log lines. Secret captures are left out.
   */
  report(lines = 30) {
    const d = this.def;
    const start = !d.start ? "(none)" : "run" in d.start ? d.start.run : d.start.exec;
    const out = [
      `tulu daemon report: ${d.name} (${d.id})`,
      `time: ${new Date().toISOString()}`,
      `state: ${this.state}`,
      `error: ${this.lastError ?? "(none)"}`,
      `runner: ${d.runner ?? "(none)"}`,
      `cwd: ${d.cwd ?? "(daemon's)"}`,
      `start: ${start}`,
      `health: ${d.health ? JSON.stringify(d.health) : "(none)"}`,
    ];
    // Services that print secrets (the tunnel) set no_log, so their output never reaches the tail.
    const tail = this.log.tail.slice(-lines);
    out.push("", `last ${tail.length} log lines (${this.log.path}):`, ...tail);
    return out.join("\n");
  }

  /** Captured secret values. Only from memory and only while the process runs. */
  secrets() {
    return (this.def.capture ?? []).filter((c) => c.secret).map((c) => ({ key: c.key, label: c.label, value: this.captured[c.key] ?? null }));
  }
}

export class Supervisor {
  readonly services = new Map<string, Service>();
  readonly log: LogFile;
  private timer?: NodeJS.Timeout;
  private polling = new Set<Service>();
  private nextPoll = new Map<Service, number>();
  readonly cfg: Config;

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.log = new LogFile(cfg.daemon.log_dir, "daemon");
    for (const def of cfg.services) this.services.set(def.id, new Service(def, cfg, this.services));
  }

  get(id: string) {
    return this.services.get(id);
  }

  /**
   * Polls every service that's due. A service whose last poll is still running is skipped:
   * on a slow PC, overlapping polls pile up processes and make it slower still.
   */
  async pollAll() {
    await Promise.all([...this.services.values()].map(async (s) => {
      if (this.polling.has(s) || Date.now() < (this.nextPoll.get(s) ?? 0)) return;
      this.polling.add(s);
      try {
        await s.poll();
      } catch (e) {
        this.log.write(`${s.def.id} poll: ${(e as Error).message}`);
      } finally {
        this.polling.delete(s);
        if (s.def.poll_seconds) this.nextPoll.set(s, Date.now() + s.def.poll_seconds * 1000);
      }
    }));
  }

  async boot() {
    await this.pollAll();
    for (const s of this.services.values()) {
      if (s.def.autostart && s.state !== "running" && s.state !== "busy") {
        this.log.write(`autostart ${s.def.id}`);
        await s.start().catch((e) => this.log.write(`autostart ${s.def.id} failed: ${e.message}`));
      }
    }
    const every = (this.cfg.daemon.poll_seconds ?? 10) * 1000;
    this.timer = setInterval(() => this.pollAll(), every);
  }

  /** Stops polling. Owned processes keep running unless `stopOwned` is set. */
  async shutdown(stopOwned = false) {
    clearInterval(this.timer);
    if (stopOwned) {
      for (const s of this.services.values()) if (s.ownedAlive) await s.stop(true).catch(() => {});
    }
  }
}
