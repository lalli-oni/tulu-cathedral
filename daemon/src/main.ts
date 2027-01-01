import { cpus, freemem, totalmem } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { startApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import { reportSlowCommands } from "./proc.ts";
import { Supervisor } from "./supervisor.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: resolve(import.meta.dirname, "../../config/services.yaml") },
    "no-autostart": { type: "boolean", default: false },
  },
});

const cfg = loadConfig(values.config!);
const sup = new Supervisor(cfg);
sup.log.write(`tulu daemon starting, config ${values.config}`);

try {
  await startApi(sup);
} catch (e) {
  // Most likely another daemon already holds the port. Exit so Task Scheduler doesn't stack copies.
  sup.log.write(`could not listen on 127.0.0.1:${cfg.daemon.port}: ${(e as Error).message}`);
  console.error(`tulu daemon: port ${cfg.daemon.port} is taken. Is another daemon running?`);
  process.exit(1);
}
console.log(`tulu daemon listening on http://127.0.0.1:${cfg.daemon.port}`);

// A blocked event loop makes the API (and so the widgets) look dead while the process lives on.
// Log any stall so it shows in daemon.log next to whatever the daemon was doing.
// Free memory and CPU use tell a starved PC apart from the daemon being stuck on its own.
reportSlowCommands((m) => sup.log.write(m));
const gib = (n: number) => (n / 1024 ** 3).toFixed(1);
const cpuTimes = () => {
  const t = cpus().map((c) => c.times);
  return { idle: t.reduce((a, x) => a + x.idle, 0), total: t.reduce((a, x) => a + x.user + x.nice + x.sys + x.idle + x.irq, 0) };
};
let lastTick = Date.now();
let lastCpu = cpuTimes();
let lastOwn = process.cpuUsage();
setInterval(() => {
  const late = Date.now() - lastTick - 1000;
  const cpu = cpuTimes();
  const own = process.cpuUsage(lastOwn);
  if (late > 2000) {
    const busy = Math.round(100 * (1 - (cpu.idle - lastCpu.idle) / Math.max(1, cpu.total - lastCpu.total)));
    sup.log.write(
      `event loop stalled for ${(late / 1000).toFixed(1)} s (PC: CPU ${busy}% busy, ${gib(freemem())} of ${gib(totalmem())} GiB memory free; ` +
      `daemon used ${((own.user + own.system) / 1e6).toFixed(1)} s CPU)`,
    );
  }
  lastTick = Date.now();
  lastCpu = cpu;
  lastOwn = process.cpuUsage();
}, 1000).unref();

// Without these a crash's reason only reaches daemon-console.log.
process.on("uncaughtException", (e) => {
  sup.log.write(`crash: ${e.stack ?? e}`);
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  sup.log.write(`unhandled rejection: ${(e as Error)?.stack ?? e}`);
});

if (values["no-autostart"]) {
  await sup.pollAll();
  setInterval(() => sup.pollAll(), (cfg.daemon.poll_seconds ?? 10) * 1000);
} else {
  await sup.boot();
}

// Services keep running when the daemon exits; the next daemon picks them up through their health checks.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    sup.log.write(`daemon stopping (${sig})`);
    await sup.shutdown(false);
    process.exit(0);
  });
}
