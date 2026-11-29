import { connect } from "node:net";
import { readFile } from "node:fs/promises";
import type { Call, Config, Health, HttpCall, StatusDef } from "./config.ts";
import { runOnce } from "./proc.ts";

export type HealthResult = "up" | "down" | "timeout";

export async function httpCall(call: HttpCall | string, timeoutMs = 5000): Promise<{ status: number; body: unknown }> {
  const c: HttpCall = typeof call === "string" ? parseHttpString(call) : call;
  const res = await fetch(c.url, {
    method: c.method ?? "GET",
    headers: c.body === undefined ? {} : { "content-type": "application/json" },
    body: c.body === undefined ? undefined : JSON.stringify(c.body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body };
}

/** "POST http://x/y {json}" or a bare URL (GET). */
export function parseHttpString(s: string): HttpCall {
  const m = s.trim().match(/^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)(?:\s+(.+))?$/s);
  if (!m) return { url: s.trim() };
  return { method: m[1], url: m[2], body: m[3] ? JSON.parse(m[3]) : undefined };
}

function isTimeout(e: unknown): boolean {
  const n = (e as Error)?.name;
  return n === "TimeoutError" || n === "AbortError";
}

export async function checkHealth(h: Health, cfg: Config, ownedAlive: boolean, runner?: string): Promise<HealthResult> {
  try {
    if ("owned" in h) return ownedAlive ? "up" : "down";
    if ("tcp" in h) return (await tcpOpen(h.tcp)) ? "up" : "down";
    if ("http" in h) {
      const r = await httpCall(h.http, h.timeout_ms ?? 4000);
      if (r.status < 200 || r.status >= 300) return "down";
      if (h.expect_json) {
        for (const [k, v] of Object.entries(h.expect_json)) {
          if (getPath(r.body, k) !== v) return "down";
        }
      }
      return "up";
    }
    if ("exec" in h) {
      const r = await runOnce(cfg.runners[h.runner ?? runner ?? ""], h.exec, { timeoutMs: 20_000 });
      if (r.timedOut) return "timeout";
      return r.code === 0 ? "up" : "down";
    }
  } catch (e) {
    return isTimeout(e) ? "timeout" : "down";
  }
  return "down";
}

export function tcpOpen(port: number, host = "127.0.0.1", timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ port, host });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** "a.b.0.c" into an object. */
export function getPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const ops: Record<string, (v: unknown) => unknown> = {
  len: (v) => (Array.isArray(v) || typeof v === "string" ? v.length : v && typeof v === "object" ? Object.keys(v).length : 0),
  gib: (v) => (typeof v === "number" ? (v / 1024 ** 3).toFixed(1) : v),
  yesno: (v) => (v ? "yes" : "no"),
  // An array of items as "Milk, Coffee": strings as-is, objects by name/title/label.
  // Unknown item shapes fall back to a count, so a list never reads as empty.
  names: (v) => {
    if (!Array.isArray(v)) return v;
    const n = v.map(itemName).filter(Boolean);
    return n.length ? n.join(", ") : v.length ? `${v.length} item${v.length === 1 ? "" : "s"}` : "";
  },
  // A 0–1 fraction (or 0–100 percent) as a text progress bar: ▰▰▰▱▱▱▱▱
  bar: (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return v;
    const f = Math.min(1, Math.max(0, n > 1 ? n / 100 : n));
    const full = Math.round(f * 8);
    return "▰".repeat(full) + "▱".repeat(8 - full);
  },
  lastline: (v) => String(v ?? "").trimEnd().split(/\r?\n/).pop() ?? "",
};

function itemName(x: unknown): string {
  if (typeof x === "string") return x;
  if (!x || typeof x !== "object") return "";
  const o = x as Record<string, unknown>;
  for (const k of ["name", "title", "label", "itemName"]) if (typeof o[k] === "string") return o[k] as string;
  for (const k of ["item", "supply"]) if (o[k] && typeof o[k] === "object") return itemName(o[k]);
  return "";
}

/** Fill "{path|op}" placeholders from a value. */
export function format(template: string, value: unknown): string {
  return template.replace(/\{([^}|]*)(?:\|([a-z]+))?\}/g, (_, p: string, op?: string) => {
    let v = getPath(value, p.trim());
    if (op && ops[op]) v = ops[op](v);
    return v === undefined || v === null ? "?" : typeof v === "object" ? JSON.stringify(v) : String(v);
  });
}

export async function readStatus(s: StatusDef, cfg: Config, runner?: string): Promise<string> {
  let raw: unknown;
  if (s.http) raw = (await httpCall(s.http)).body;
  else if (s.exec) {
    const r = await runOnce(cfg.runners[s.runner ?? runner ?? ""], s.exec, { timeoutMs: 20_000 });
    raw = r.stdout.trim();
  } else if (s.file) raw = await readFile(s.file, "utf8");
  if (s.format) return format(s.format, raw);
  const v = s.path ? getPath(raw, s.path) : raw;
  if (v === null || v === undefined) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

export async function runCall(call: Call, cfg: Config, runner?: string, cwd?: string): Promise<{ ok: boolean; output: string }> {
  if ("http" in call) {
    const r = await httpCall(call.http, 30_000);
    return { ok: r.status >= 200 && r.status < 300, output: typeof r.body === "string" ? r.body : JSON.stringify(r.body) };
  }
  const r = await runOnce(cfg.runners[call.runner ?? runner ?? ""], call.exec, { cwd, timeoutMs: 180_000 });
  return { ok: r.code === 0, output: (r.stdout + r.stderr).trim().slice(-4000) };
}
