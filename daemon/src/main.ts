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
