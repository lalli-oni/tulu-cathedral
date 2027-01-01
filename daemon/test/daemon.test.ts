import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { validate, type ServiceDef } from "../src/config.ts";
import { Supervisor } from "../src/supervisor.ts";
import { startApi } from "../src/api.ts";
import { format, getPath, parseHttpString } from "../src/checks.ts";
import { killTree, runOnce, sleep, spawnLong } from "../src/proc.ts";
import { groupView } from "../src/widgets.ts";

const fake = join(import.meta.dirname, "fixtures", "fake-service.mjs");
const logDir = mkdtempSync(join(tmpdir(), "tulu-daemon-"));
const tmp = mkdtempSync(join(tmpdir(), "tulu-svc-"));

const svc = (port: number, extra: Partial<ServiceDef> = {}): ServiceDef => ({
  id: `fake-${port}`,
  group: "g",
  name: `Fake ${port}`,
  start: { run: `exec node ${fake} ${port}` },
  health: { http: `http://127.0.0.1:${port}/health`, expect_json: { ok: true } },
  ports: [port],
  ...extra,
});

function makeSup(services: ServiceDef[]) {
  return new Supervisor(
    validate({ daemon: { port: 1, log_dir: logDir }, runners: {}, groups: [{ id: "g", name: "G" }], services }),
  );
}

const sups: Supervisor[] = [];
after(async () => {
  for (const s of sups) await s.shutdown(true);
});

test("format and paths", () => {
  assert.equal(getPath({ a: [{ b: 2 }] }, "a.0.b"), 2);
  assert.equal(format("{q|len} running, {p|len} waiting", { q: [1], p: [] }), "1 running, 0 waiting");
  assert.equal(format("{v|gib} GiB", { v: 2 * 1024 ** 3 }), "2.0 GiB");
  assert.equal(format("{|len}", [1, 2, 3]), "3");
  assert.equal(format("{missing}", {}), "?");
  assert.deepEqual(parseHttpString('PUT http://x/y {"a": 1}'), { method: "PUT", url: "http://x/y", body: { a: 1 } });
  assert.deepEqual(parseHttpString("http://x/y"), { url: "http://x/y" });
});

test("config validation catches mistakes", () => {
  assert.throws(
    () => validate({ daemon: { port: 1, log_dir: "x" }, groups: [], services: [{ id: "a", group: "nope", depends_on: ["b"] }] }),
    /unknown group nope[\s\S]*depends on unknown b/,
  );
});

test("starts, reports statuses, captures secrets without logging them, stops", async () => {
  const s = svc(47101, {
    no_log: true,
    statuses: [{ key: "n", label: "N", http: "http://127.0.0.1:47101/health", format: "{n} things" }],
    capture: [{ key: "token", label: "Token", regex: "[Tt]oken\\W+([A-Za-z0-9]{16,})", secret: true }],
  });
  const sup = makeSup([s]);
  sups.push(sup);
  const service = sup.get(s.id)!;
  await service.start();
  assert.equal(service.state, "running");
  assert.equal(service.statuses.n, "3 things");
  await sleep(200);
  assert.equal(service.secrets()[0].value, "abcdefghijklmnopqrstuvwx");
  assert.equal(JSON.stringify(service.snapshot()).includes("abcdefgh"), false, "secret not in snapshot");
  const logged = existsSync(service.log.path) ? readFileSync(service.log.path, "utf8") : "";
  assert.equal(logged.includes("abcdefgh"), false, "secret not on disk");
  assert.equal(service.log.tail.join("\n").includes("abcdefgh"), false, "secret not in memory log");
  await service.stop();
  assert.equal(service.state, "stopped");
  assert.equal(service.secrets()[0].value, null, "secret cleared on stop");
});

test("stop asks for confirmation while busy", async () => {
  const s = svc(47102, {
    start: { run: `exec node ${fake} 47102 --busy` },
    busy: { http: "http://127.0.0.1:47102/queue", path: "queue_running" },
    actions: [{ id: "cancel", label: "Cancel", confirm: true, call: { http: "POST http://127.0.0.1:47102/interrupt" } }],
  });
  const sup = makeSup([s]);
  sups.push(sup);
  const service = sup.get(s.id)!;
  await service.start();
  await assert.rejects(service.stop(), /busy/);
  await assert.rejects(service.action("cancel"), /Confirm/);
  assert.equal((await service.action("cancel", true)).ok, true);
  await service.stop();
  assert.equal(service.state, "stopped");
});

test("a refused stop shows the confirm box in the widget, also while health checks answer", async () => {
  const s = svc(47109, {
    start: { run: `exec node ${fake} 47109 --busy` },
    busy: { http: "http://127.0.0.1:47109/queue", path: "queue_running" },
    actions: [{ id: "cancel", label: "Cancel", call: { http: "POST http://127.0.0.1:47109/interrupt" } }],
  });
  const sup = makeSup([s]);
  sups.push(sup);
  const service = sup.get(s.id)!;
  await service.start();
  const confirmShown = () => groupView(sup, "g", { confirm: `${s.id}:stop` })!.hasConfirm;
  await assert.rejects(service.stop(), /busy/);
  assert.equal(confirmShown(), true, "right after the press");
  await service.poll();
  assert.equal(service.state, "busy");
  assert.equal(confirmShown(), true, "after a poll");
  await service.action("cancel");
  await service.poll();
  assert.equal(service.state, "running");
  assert.equal(confirmShown(), false, "the job is done");
  await service.stop();
});

test("a stop that doesn't stop the service is an error", async () => {
  const s = svc(47110, { stop: { exec: "echo not allowed >&2; exit 1" }, stop_timeout_s: 1 });
  const sup = makeSup([s]);
  const service = sup.get(s.id)!;
  // Started outside this daemon, so only the stop command could stop it.
  const other = spawnLong(undefined, `exec node ${fake} 47110`);
  try {
    for (let i = 0; i < 50 && service.state !== "running"; i++) { await service.poll(); await sleep(100); }
    await assert.rejects(service.stop(), /not allowed/);
    assert.equal(service.state, "unhealthy");
    assert.match(groupView(sup, "g")!.services[0]!.detail, /not allowed/);
    await service.poll();
    assert.equal(service.state, "running");
  } finally {
    await killTree(other.pid!);
  }
});

test("a missing working folder gives a clear error", async () => {
  const sup = makeSup([svc(47107, { cwd: join(tmp, "nope") })]);
  sups.push(sup);
  await assert.rejects(sup.get("fake-47107")!.start(), /folder not found/);
});

test("a misspelled folder names the near miss", async () => {
  mkdirSync(join(tmp, "tulus-theater", "apps", "server"), { recursive: true });
  const sup = makeSup([svc(47108, { cwd: join(tmp, "tulus-teater", "apps", "server") })]);
  sups.push(sup);
  const service = sup.get("fake-47108")!;
  await assert.rejects(service.start(), /has no "tulus-teater"\. Did you mean "tulus-theater"\?/);
  assert.equal(service.state, "crashed");
  const report = service.report();
  assert.match(report, /state: crashed/);
  assert.match(report, /error: folder not found: .*tulus-teater/);
  assert.match(report, /start failed: folder not found/);
});

test("restarts a crashed autostart service", async () => {
  const s = svc(47103, { autostart: true });
  const sup = makeSup([s]);
  sups.push(sup);
  const service = sup.get(s.id)!;
  await service.start();
  const firstPid = service.child!.pid!;
  process.kill(firstPid, "SIGKILL");
  for (let i = 0; i < 60 && !(service.state === "running" && service.child?.pid !== firstPid); i++) await sleep(100);
  assert.equal(service.state, "running");
  assert.notEqual(service.child!.pid, firstPid);
  await service.stop();
});

test("exec start/stop for services owned by something else, with dependencies", async () => {
  const pidFile = join(tmp, "dep.pid");
  const dep = svc(47104, {
    id: "dep",
    start: { exec: `nohup node ${fake} 47104 >/dev/null 2>&1 & echo $! > ${pidFile}` },
    stop: { exec: `kill $(cat ${pidFile})` },
  });
  const main = svc(47105, { id: "main", depends_on: ["dep"] });
  const sup = makeSup([dep, main]);
  sups.push(sup);
  await sup.get("main")!.start();
  assert.equal(sup.get("dep")!.state, "running");
  assert.equal(sup.get("dep")!.ownedAlive, false, "dep is not a child of the daemon");
  await sup.get("main")!.stop();
  await sup.get("dep")!.stop();
  assert.equal(sup.get("dep")!.state, "stopped");
});

test("API guards and routes", async () => {
  const sup = makeSup([svc(47106)]);
  sups.push(sup);
  const server = await startApi(sup, 0);
  const port = (server.address() as AddressInfo).port;
  // startApi checked the Host header against port 0, so restart it on the real port.
  server.close();
  const real = await startApi(sup, port);
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    const list = await (await fetch(`${base}/api/services`)).json();
    assert.equal(list.services[0].id, "fake-47106");
    assert.equal((await fetch(`${base}/api/services/fake-47106/start`, { method: "POST" })).status, 403, "needs header");
    const ok = await fetch(`${base}/api/services/fake-47106/start`, { method: "POST", headers: { "x-tulu-daemon": "1" } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).state, "running");
    const stop = await fetch(`${base}/api/services/fake-47106/stop`, { method: "POST", headers: { "x-tulu-daemon": "1" } });
    assert.equal((await stop.json()).state, "stopped");
    // fetch() won't override Host, so use http.request.
    const status = await new Promise<number>((resolve) =>
      request({ host: "127.0.0.1", port, path: "/api/services", headers: { host: `evil.example:${port}` } }, (r) => {
        r.resume();
        resolve(r.statusCode!);
      }).end(),
    );
    assert.equal(status, 403, "DNS rebinding guard");
  } finally {
    real.close();
  }
});

test("one-shot commands report output, exit codes, timeouts and launch errors", async () => {
  const ok = await runOnce(undefined, "echo out; echo err >&2; exit 3");
  assert.deepEqual(ok, { code: 3, stdout: "out\n", stderr: "err\n", timedOut: false });
  assert.equal((await runOnce(undefined, "exec sleep 5", { timeoutMs: 100 })).timedOut, true);
  assert.equal((await runOnce({ exec: ["/no/such/program"] }, "x")).code, null);
  assert.equal((await runOnce(undefined, 'printf %s "$TULU_X"', { env: { TULU_X: "hi" } })).stdout, "hi");
});

test("one-shot commands are never launched on the main thread", async () => {
  // A launch blocks its thread, and on the main thread that freezes the API.
  const { execFile, spawn } = childProcess;
  const fail = () => { throw new Error("launched on the main thread"); };
  Object.assign(childProcess, { execFile: fail, spawn: fail });
  syncBuiltinESMExports();
  try {
    assert.equal((await runOnce(undefined, "echo hi")).stdout, "hi\n");
  } finally {
    Object.assign(childProcess, { execFile, spawn });
    syncBuiltinESMExports();
  }
});

test("polls don't pile up behind a slow service, and poll_seconds spaces them out", async () => {
  const sup = makeSup([svc(47120), svc(47121), svc(47122, { poll_seconds: 60 })]);
  const counts: Record<string, number> = {};
  let release = () => {};
  for (const s of sup.services.values()) {
    s.poll = async () => {
      counts[s.def.id] = (counts[s.def.id] ?? 0) + 1;
      if (s.def.id === "fake-47120") await new Promise<void>((r) => { release = r; });
    };
  }
  const first = sup.pollAll();
  await sleep(10);
  await sup.pollAll();
  assert.deepEqual(counts, { "fake-47120": 1, "fake-47121": 2, "fake-47122": 1 });
  release();
  await first;
  const again = sup.pollAll();
  await sleep(10);
  assert.equal(counts["fake-47120"], 2, "polled again once the slow poll finished");
  release();
  await again;
});
