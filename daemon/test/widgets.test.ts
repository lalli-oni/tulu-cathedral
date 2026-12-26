import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { validate, loadConfig, type ServiceDef } from "../src/config.ts";
import { Supervisor } from "../src/supervisor.ts";
import { startApi } from "../src/api.ts";
import { groupView, readTemplate } from "../src/widgets.ts";

const logDir = mkdtempSync(join(tmpdir(), "tulu-widgets-"));

const svc = (id: string, extra: Partial<ServiceDef> = {}): ServiceDef => ({
  id,
  group: "img",
  name: id.toUpperCase(),
  start: { run: "true" },
  ...extra,
});

function makeSup() {
  return new Supervisor(
    validate({
      daemon: { port: 1, log_dir: logDir },
      runners: {},
      groups: [{ id: "img", name: "imagegen", widget: { headline: "gpu.queue", facts: ["gpu.vram"], secrets: "tunnel" } }],
      services: [
        svc("gpu", {
          statuses: [
            { key: "queue", label: "Current run", http: "http://x" },
            { key: "vram", label: "VRAM free", http: "http://x" },
          ],
        }),
        svc("viewer", { open_url: "http://127.0.0.1:8191/" }),
        svc("tunnel", {
          capture: [
            { key: "paste", label: "Paste", regex: "(x)", secret: true },
            { key: "url", label: "URL", regex: "(x)", secret: true },
            { key: "token", label: "Token", regex: "(x)", secret: true },
          ],
        }),
        svc("board", { start: undefined }),
        { id: "daily", group: "img", name: "Daily", kind: "task" },
      ],
    }),
  );
}

test("real config is valid and every group renders", () => {
  const cfg = loadConfig(join(import.meta.dirname, "../../config/services.yaml"));
  const sup = new Supervisor({ ...cfg, daemon: { ...cfg.daemon, log_dir: logDir } });
  for (const g of cfg.groups) assert.ok(groupView(sup, g.id, { size: "large" }), g.id);
});

test("template is valid JSON", () => {
  assert.equal(JSON.parse(readTemplate()).type, "AdaptiveCard");
});

test("medium: headline, top 3 services, buttons by state, more line", () => {
  const sup = makeSup();
  const gpu = sup.get("gpu")!;
  gpu.state = "busy";
  gpu.statuses = { queue: "1 running, 2 waiting", vram: "10.2 of 24.0 GiB" };
  sup.get("viewer")!.state = "running";
  sup.get("tunnel")!.state = "stopped";

  const v = groupView(sup, "img", { size: "medium" })!;
  assert.equal(v.headline.text, "1 running, 2 waiting");
  assert.equal(v.summary, "2 of 3 running");
  assert.deepEqual(v.services.map((s) => s.id), ["gpu", "viewer", "tunnel"]);
  assert.equal(v.services[0]!.detail, "", "rows are about the service, not app data");
  assert.deepEqual(v.facts, [{ label: "VRAM free", value: "10.2 of 24.0 GiB" }]);
  assert.deepEqual(v.services.map((s) => s.button.op), ["stop", "stop", "start"]);
  assert.equal(v.services[1]!.button.tooltip, "Stop VIEWER");
  assert.ok(v.hasMore && v.more.startsWith("+2 more"));
  assert.equal(v.hasSecrets, false, "no secrets while the tunnel is stopped");
  assert.deepEqual(v.services.map((s) => s.openUrl), ["", "http://127.0.0.1:8191/", ""], "Open only on running web apps");
});

test("settling while a service starts or stops, so the provider polls faster", () => {
  const sup = makeSup();
  for (const s of sup.services.values()) s.state = "running";
  assert.equal(groupView(sup, "img")!.settling, false);
  sup.get("gpu")!.state = "stopping";
  assert.equal(groupView(sup, "img")!.settling, true);
  assert.equal(groupView(sup, "img")!.hasProblem, false, "only the provider sets the daemon warning");
});

test("headline: item names, empty text, and the engine being off", async () => {
  const { format } = await import("../src/checks.ts");
  assert.equal(format("{|names}", [{ name: "Milk" }, { item: { name: "Coffee" } }, "Soap"]), "Milk, Coffee, Soap");
  assert.equal(format("{|names}", []), "");
  assert.equal(format("{p|bar}", { p: 0.5 }), "▰▰▰▰▱▱▱▱");
  assert.equal(format("{p|bar}", { p: 0 }), "▱▱▱▱▱▱▱▱");
  assert.equal(format("{p|bar}", { p: 100 }), "▰▰▰▰▰▰▰▰");
  assert.equal(format("{|names}", [{ id: 1 }, { id: 2 }]), "2 items");
  const sup2 = new Supervisor(validate({
    daemon: { port: 1, log_dir: logDir }, runners: {},
    groups: [{ id: "f", name: "F", widget: { headline: "fam.low", headline_empty: "Nothing's running low" } }],
    services: [{ id: "fam", group: "f", name: "Fam", start: { run: "true" }, statuses: [{ key: "low", label: "Running low", http: "http://x" }] }],
  }));
  const fam = sup2.get("fam")!;
  fam.state = "running";
  fam.statuses = { low: "" };
  assert.equal(groupView(sup2, "f")!.headline.text, "Nothing's running low");
  fam.statuses = { low: "Milk, Coffee" };
  assert.deepEqual(groupView(sup2, "f")!.headline, { label: "Running low", text: "Milk, Coffee", color: "accent" });

  const sup = makeSup();
  sup.get("gpu")!.state = "stopped";
  assert.equal(groupView(sup, "img")!.headline.text, "GPU is off");
  assert.equal(groupView(sup, "img")!.hasFacts, false, "no stale facts while it's off");
});

test("small is read-only: no services, buttons or secrets", () => {
  const sup = makeSup();
  const t = sup.get("tunnel")!;
  t.state = "running";
  t.captured = { paste: "line", url: "https://abc.trycloudflare.com/mcp", token: "s3cret" };
  const v = groupView(sup, "img", { size: "small" })!;
  assert.equal(v.services.length, 0);
  assert.equal(v.hasSecrets, false);
  assert.equal(v.hasMore, false);
});

test("secrets: values never in the card data, large shows rows, medium only the paste button", () => {
  const sup = makeSup();
  const t = sup.get("tunnel")!;
  t.state = "running";
  t.captured = { paste: "imagegen tunnel: X", url: "https://abc.trycloudflare.com/mcp", token: "s3cret-token-value" };

  const large = groupView(sup, "img", { size: "large" })!;
  assert.ok(large.secrets.hasPaste && large.secrets.showRows);
  assert.deepEqual(large.secrets.rows.map((r) => [r.key, r.display]), [["url", "abc.trycloudflare.com"], ["token", "••••••••"]]);
  const json = JSON.stringify(large);
  assert.ok(!json.includes("s3cret") && !json.includes("imagegen tunnel: X"));

  const medium = groupView(sup, "img", { size: "medium" })!;
  assert.ok(medium.secrets.hasPaste && !medium.secrets.showRows);
});

test("working looks different from ready", () => {
  const sup = makeSup();
  const gpu = sup.get("gpu")!;
  gpu.def.busy = { http: "http://x", path: "queue_running" };
  const look = () => {
    const v = groupView(sup, "img")!;
    const { dot, color, stateLabel, isBusy } = v.services[0]!;
    return { dot, color, stateLabel, isBusy, headline: v.headline.color };
  };
  gpu.state = "running";
  gpu.statuses = { queue: "0 running, 0 waiting" };
  assert.deepEqual(look(), { dot: "●", color: "good", stateLabel: "Ready", isBusy: false, headline: "default" });
  gpu.state = "busy";
  gpu.statuses = { queue: "1 running, 0 waiting" };
  assert.deepEqual(look(), { dot: "⏳", color: "warning", stateLabel: "Working…", isBusy: true, headline: "warning" });
  sup.get("viewer")!.state = "running";
  assert.equal(groupView(sup, "img")!.services[1]!.stateLabel, "Running", "no busy check, so no claim about being ready");
});

test("crash shows the error; confirm only while busy", () => {
  const sup = makeSup();
  const gpu = sup.get("gpu")!;
  gpu.state = "crashed";
  gpu.lastError = "start command failed (1): sudo: a password is required";
  const v = groupView(sup, "img", { confirm: "gpu:stop" })!;
  assert.equal(v.services[0]!.detailColor, "attention");
  assert.match(v.services[0]!.detail, /password is required/);
  assert.ok(v.services[0]!.hasReport);
  assert.ok(!v.services[1]!.hasReport);
  assert.equal(v.services[0]!.button.op, "start");
  assert.equal(v.hasConfirm, false);

  gpu.state = "busy";
  const c = groupView(sup, "img", { confirm: "gpu:stop" })!;
  assert.ok(c.hasConfirm);
  assert.equal(c.confirm.yes, "Stop anyway");
});

test("API serves template and group data", async () => {
  const sup = makeSup();
  const probe = await startApi(sup, 0);
  const { port } = probe.address() as AddressInfo;
  // startApi checked the Host header against port 0, so restart it on the real port.
  probe.close();
  const server = await startApi(sup, port);
  try {
    const base = `http://127.0.0.1:${port}/api/widgets`;
    const t = await fetch(`${base}/template`);
    assert.equal(t.status, 200);
    assert.equal((await t.json()).type, "AdaptiveCard");
    const d = await fetch(`${base}/img?size=large&note=Copied&noteColor=good`);
    const body = await d.json();
    assert.equal(body.title, "imagegen");
    assert.equal(body.flash.text, "Copied");
    assert.equal((await fetch(`${base}/nope`)).status, 404);

    sup.get("gpu")!.lastError = "folder not found: C:\\dev\\x";
    const r = await fetch(`http://127.0.0.1:${port}/api/services/gpu/report`);
    assert.match((await r.json()).text, /error: folder not found: C:\\dev\\x/);
  } finally {
    server.close();
  }
});
