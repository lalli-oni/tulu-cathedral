// Worker thread that runs one-shot commands for proc.ts.
// Launching a process is a blocking call in Node, and on a struggling Windows it can take many seconds.
// Doing it here blocks this thread instead of the one that answers the API.
import { execFile } from "node:child_process";
import { parentPort } from "node:worker_threads";

export interface LaunchRequest {
  id: number;
  file: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface LaunchReply {
  id: number;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** How long the blocking launch itself took. */
  launchMs: number;
}

parentPort!.on("message", (m: LaunchRequest) => {
  const started = performance.now();
  let launchMs = 0;
  const reply = (r: Omit<LaunchReply, "id" | "launchMs">) => parentPort!.postMessage({ id: m.id, launchMs, ...r });
  try {
    execFile(
      m.file,
      m.args,
      { cwd: m.cwd, env: m.env, timeout: m.timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        reply({
          code: e ? (typeof e.code === "number" ? e.code : null) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
          timedOut: Boolean(e?.killed),
        });
      },
    );
    launchMs = performance.now() - started;
  } catch (e) {
    reply({ code: null, stdout: "", stderr: (e as Error).message, timedOut: false });
  }
});
