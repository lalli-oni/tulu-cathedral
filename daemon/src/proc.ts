import { spawn, execFile, type ChildProcess } from "node:child_process";
import type { Runner } from "./config.ts";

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

/** Run a one-shot command and collect its output. */
export function runOnce(runner: Runner | undefined, command: string, opts: SpawnOpts & { timeoutMs?: number } = {}): Promise<RunResult> {
  const [file, ...args] = argv(runner, command);
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        timeout: opts.timeoutMs ?? 60_000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        resolve({
          code: e ? (typeof e.code === "number" ? e.code : null) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
          timedOut: Boolean(e?.killed),
        });
      },
    );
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
    await new Promise<void>((r) => execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => r()));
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
