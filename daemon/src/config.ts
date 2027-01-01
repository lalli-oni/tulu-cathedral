import { readFileSync } from "node:fs";
import { parse } from "yaml";

/** How a command string turns into a process: `exec` is the argv prefix, the command goes last. */
export interface Runner {
  exec: string[];
  /** Prepended to every command, e.g. "cd ~/imagegen && ". */
  prefix?: string;
}

export interface HttpCall {
  method?: string;
  url: string;
  body?: unknown;
}

/** One-shot command, or an HTTP call. */
export type Call = { exec: string; runner?: string } | { http: HttpCall | string };

export type Health =
  | { http: string; expect_json?: Record<string, unknown>; timeout_ms?: number }
  | { tcp: number }
  | { exec: string; runner?: string }
  | { owned: true };

export interface StatusDef {
  key: string;
  label: string;
  /** Where the value comes from. */
  http?: string;
  exec?: string;
  runner?: string;
  file?: string;
  /** Template like "{queue_running|len} running". Without it, the raw value (or `path`) is shown. */
  format?: string;
  path?: string;
}

export interface ActionDef {
  id: string;
  label: string;
  confirm?: boolean;
  /** One call, or several run in order (stops at the first failure). */
  call: Call | Call[];
}

export interface CaptureDef {
  key: string;
  label: string;
  regex: string;
  secret?: boolean;
}

export interface ServiceDef {
  id: string;
  group: string;
  name: string;
  description?: string;
  /** `task`: nothing to start or stop (e.g. a scheduled job); only statuses and actions. */
  kind?: "service" | "task";
  runner?: string;
  cwd?: string;
  env?: Record<string, string>;
  /**
   * `run`: a long-running process the daemon owns and supervises.
   * `exec`: a one-shot command that starts it elsewhere (e.g. systemctl).
   */
  start?: { run: string } | { exec: string };
  /** Tried in order: a stop command, then killing the owned process tree, then whatever listens on `kill_port`. */
  stop?: { exec?: string; kill_port?: number };
  autostart?: boolean;
  restart_on_crash?: boolean;
  depends_on?: string[];
  /** Poll this service less often than daemon.poll_seconds, for checks that are costly and rarely change. */
  poll_seconds?: number;
  ports?: number[];
  open_url?: string;
  start_timeout_s?: number;
  /** How long to wait for it to be down after stopping it. Default 20. */
  stop_timeout_s?: number;
  health?: Health;
  /** A slow or timed-out health check counts as busy, not down. */
  busy_on_timeout?: boolean;
  /** Stop/restart ask for confirmation while this is true. */
  busy?: { http: string; path: string };
  statuses?: StatusDef[];
  actions?: ActionDef[];
  /** Values parsed from the process output, held in memory only. */
  capture?: CaptureDef[];
  /** Never write this service's output to disk. */
  no_log?: boolean;
}

/** One group = one widget. */
export interface GroupDef {
  id: string;
  name: string;
  widget?: WidgetDef;
}

/** How a group's widget looks. Everything is optional; services show in config order. */
export interface WidgetDef {
  /** "serviceId.statusKey": a status shown big at the top, e.g. the current imagegen run. */
  headline?: string;
  /** Shown instead of the headline when its value is empty, e.g. "Nothing's running low". */
  headline_empty?: string;
  /** "serviceId.statusKey" values shown as "Label: value" lines above the headline, e.g. the Familiar's level. */
  top?: string[];
  /** Same, below the headline, e.g. VRAM or active quests. */
  facts?: string[];
  /** A fixed line under the title, e.g. "On hold". */
  note?: string;
  /** A service whose captured secrets get copy buttons. */
  secrets?: string;
}

export interface Config {
  daemon: { port: number; log_dir: string; poll_seconds?: number };
  runners: Record<string, Runner>;
  groups: GroupDef[];
  services: ServiceDef[];
}

function expandEnv(s: string): string {
  return s
    .replace(/%([A-Za-z0-9_]+)%/g, (m, k) => process.env[k] ?? m)
    .replace(/\$\{([A-Za-z0-9_]+)\}/g, (m, k) => process.env[k] ?? m);
}

export function loadConfig(path: string): Config {
  return validate(parse(readFileSync(path, "utf8")));
}

export function validate(raw: unknown): Config {
  const c = raw as Config;
  const errors: string[] = [];
  if (!c?.daemon?.port) errors.push("daemon.port is required");
  if (!c?.daemon?.log_dir) errors.push("daemon.log_dir is required");
  c.runners ??= {};
  c.groups ??= [];
  c.services ??= [];
  const ids = new Set<string>();
  for (const s of c.services) {
    if (!s.id) { errors.push("a service has no id"); continue; }
    if (ids.has(s.id)) errors.push(`duplicate service id ${s.id}`);
    ids.add(s.id);
    if (!c.groups.some((g) => g.id === s.group)) errors.push(`${s.id}: unknown group ${s.group}`);
    const calls = (s.actions ?? []).flatMap((a) => (Array.isArray(a.call) ? a.call : [a.call]));
    const runners = [s.runner, ...calls.map((k) => (k && "exec" in k ? k.runner : undefined))];
    for (const r of runners) if (r && !c.runners[r]) errors.push(`${s.id}: unknown runner ${r}`);
    for (const k of calls) {
      if (!k || (!("exec" in k) && !("http" in k))) errors.push(`${s.id}: every action call needs exec or http`);
    }
  }
  for (const g of c.groups) {
    const w = g.widget;
    if (!w) continue;
    const refs: [string, string | undefined][] = [
      ["headline", w.headline?.split(".")[0]], ["secrets", w.secrets],
      ...[...(w.top ?? []), ...(w.facts ?? [])].map((f): [string, string] => ["top/facts", f.split(".")[0]!]),
    ];
    for (const [k, id] of refs) {
      if (id && !c.services.some((s) => s.id === id && s.group === g.id)) errors.push(`group ${g.id}: widget.${k} names ${id}, not a service in this group`);
    }
  }
  for (const s of c.services) {
    for (const d of s.depends_on ?? []) if (!ids.has(d)) errors.push(`${s.id}: depends on unknown ${d}`);
  }
  if (errors.length) throw new Error("Invalid config:\n  " + errors.join("\n  "));
  c.daemon.log_dir = expandEnv(c.daemon.log_dir);
  return c;
}
