import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { startApi } from "./api.ts";
import { loadConfig } from "./config.ts";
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
let lastTick = Date.now();
setInterval(() => {
  const late = Date.now() - lastTick - 1000;
  if (late > 2000) sup.log.write(`event loop stalled for ${(late / 1000).toFixed(1)} s`);
  lastTick = Date.now();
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
