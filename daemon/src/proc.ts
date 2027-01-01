import { spawn, type ChildProcess } from "node:child_process";
import { Worker } from "node:worker_threads";
import type { Runner } from "./config.ts";
import type { LaunchReply, LaunchRequest } from "./launcher.ts";

const isWin = process.platform === "win32";

/** The default runner: the platform shell. */
export const defaultRunner: Runner = isWin
  ? { exec: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"] }
  : { exec: ["bash", "-c"] };

export function argv(runner: Runner | undefined, command: string): string[] {
  const r = runner ?? defaultRunner;
  return [...r.exec, (r.prefix ?? "") + command];
}

export interface SpawnOpts {
  cwd?: string;
  env?: Record<string, string>;
}

/** Start a long-running process. On POSIX it gets its own process group so the whole tree can be killed. */
export function spawnLong(runner: Runner | undefined, command: string, opts: SpawnOpts = {}): ChildProcess {
  const [file, ...args] = argv(runner, command);
  return spawn(file, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: !isWin,
  });
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const SLOW_COMMAND_MS = 5000;
let onSlow: (message: string) => void = () => {};
/** Where to report commands that take long to launch or finish. */
export function reportSlowCommands(fn: (message: string) => void) {
  onSlow = fn;
}

let launcher: Worker | undefined;
let nextId = 1;
const pending = new Map<number, (r: LaunchReply) => void>();

function getLauncher(): Worker {
  if (launcher) return launcher;
  const w = new Worker(new URL("./launcher.ts", import.meta.url));
  launcher = w;
  w.on("message", (r: LaunchReply) => pending.get(r.id)?.(r));
  // If the thread dies, fail what it was running; the next command starts a new one.
  const died = (why: string) => {
    if (launcher !== w) return;
    launcher = undefined;
    for (const [id, done] of [...pending]) {
      done({ id, code: null, stdout: "", stderr: `launcher thread died: ${why}`, timedOut: false, launchMs: 0 });
    }
  };
  w.on("error", (e) => died((e as Error).message));
  w.on("exit", (code) => died(`exit ${code}`));
  return w;
}

/** Run a one-shot command and collect its output. Launched off the main thread, see launcher.ts. */
export function runOnce(runner: Runner | undefined, command: string, opts: SpawnOpts & { timeoutMs?: number } = {}): Promise<RunResult> {
  const [file, ...args] = argv(runner, command);
  return new Promise((resolve) => {
    const id = nextId++;
    const started = performance.now();
    const w = getLauncher();
    pending.set(id, (r) => {
      pending.delete(id);
      if (pending.size === 0) w.unref(); // an idle launcher must not keep the process alive
      const ms = performance.now() - started;
      if (ms > SLOW_COMMAND_MS) {
        onSlow(`slow command: ${(ms / 1000).toFixed(1)} s, of which launching ${(r.launchMs / 1000).toFixed(1)} s: ${file} ... ${command.slice(0, 80)}`);
      }
      resolve({ code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut });
    });
    w.ref();
    w.postMessage({
      id, file, args, cwd: opts.cwd, env: { ...process.env, ...opts.env }, timeoutMs: opts.timeoutMs ?? 60_000,
    } satisfies LaunchRequest);
  });
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Kill a process and all its children. */
export async function killTree(pid: number): Promise<void> {
  if (isWin) {
    await runOnce({ exec: ["taskkill.exe", "/T", "/F", "/PID"] }, String(pid));
    return;
  }
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(-pid, sig);
    } catch {
      try { process.kill(pid, sig); } catch { /* gone */ }
    }
    for (let i = 0; i < 30 && alive(pid); i++) await sleep(100);
    if (!alive(pid)) return;
  }
}

/** The PID listening on a local TCP port, if any. */
export async function pidOnPort(port: number): Promise<number | undefined> {
  if (isWin) {
    const r = await runOnce({ exec: ["netstat.exe"] }, "-ano", { timeoutMs: 10_000 });
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.trim().split(/\s+/);
      if (m[0] === "TCP" && m[3] === "LISTENING" && m[1]?.endsWith(`:${port}`)) return Number(m[4]);
    }
    return undefined;
  }
  const r = await runOnce(undefined, `lsof -t -iTCP:${port} -sTCP:LISTEN 2>/dev/null | head -1`, { timeoutMs: 10_000 });
  const n = Number(r.stdout.trim());
  return n > 0 ? n : undefined;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
