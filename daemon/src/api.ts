import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { NeedsConfirm, type Supervisor } from "./supervisor.ts";
import { groupView, readTemplate, type ViewOpts } from "./widgets.ts";

/**
 * Localhost API for the widgets, the tray panel and the CLI.
 *
 * Guards, because a browser tab can also reach 127.0.0.1:
 * - binds to 127.0.0.1 only
 * - rejects any Host header that isn't 127.0.0.1/localhost on this port (stops DNS rebinding)
 * - POSTs need the `X-Tulu-Daemon: 1` header. Browsers can't send it cross-origin
 *   without a CORS preflight, and this server never answers preflights.
 * - it can only run what config/services.yaml defines; there's no free-form command endpoint.
 */
export const CLIENT_HEADER = "x-tulu-daemon";

const SLOW_GET_MS = 2000;

export function startApi(sup: Supervisor, port = sup.cfg.daemon.port): Promise<Server> {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const server = createServer(async (req, res) => {
    // Widgets give up on a GET after 4 s and show "daemon isn't running"; log the slow ones.
    const started = Date.now();
    if (req.method === "GET") {
      res.on("finish", () => {
        const ms = Date.now() - started;
        if (ms > SLOW_GET_MS) sup.log.write(`slow request: GET ${(req.url ?? "").split("?")[0]} took ${ms} ms`);
      });
    }
    try {
      if (!allowedHosts.has(req.headers.host ?? "")) return send(res, 403, { error: "bad host" });
      if (req.method === "OPTIONS") return send(res, 405, { error: "no CORS" });
      if (req.method !== "GET" && req.headers[CLIENT_HEADER] !== "1") {
        return send(res, 403, { error: `missing ${CLIENT_HEADER} header` });
      }
      await route(sup, req, res);
    } catch (e) {
      if (e instanceof NeedsConfirm) return send(res, 409, { error: e.message, needs_confirm: true });
      send(res, 500, { error: (e as Error).message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function route(sup: Supervisor, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const parts = url.pathname.split("/").filter(Boolean);
  const force = url.searchParams.get("force") === "1";

  if (req.method === "GET" && url.pathname === "/api/health") return send(res, 200, { ok: true });

  if (req.method === "GET" && url.pathname === "/api/services") {
    return send(res, 200, {
      groups: sup.cfg.groups,
      services: [...sup.services.values()].map((s) => s.snapshot()),
    });
  }

  // Widgets: the card template, and one group's card data.
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "widgets") {
    if (parts[2] === "template" && !parts[3]) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(readTemplate());
    }
    const q = url.searchParams;
    const view = parts[2] && !parts[3] ? groupView(sup, parts[2], {
      size: (q.get("size") ?? undefined) as ViewOpts["size"],
      confirm: q.get("confirm") ?? undefined,
      note: q.get("note") ?? undefined,
      noteColor: (q.get("noteColor") ?? undefined) as ViewOpts["noteColor"],
    }) : undefined;
    return view ? send(res, 200, view) : send(res, 404, { error: `unknown group ${parts[2]}` });
  }

  if (parts[0] !== "api" || parts[1] !== "services" || !parts[2]) return send(res, 404, { error: "not found" });
  const svc = sup.get(parts[2]);
  if (!svc) return send(res, 404, { error: `unknown service ${parts[2]}` });
  const verb = parts[3];

  if (req.method === "GET") {
    if (!verb) return send(res, 200, svc.snapshot());
    if (verb === "logs") return send(res, 200, { lines: svc.log.tail.slice(-Number(url.searchParams.get("n") ?? 100)) });
    if (verb === "report") return send(res, 200, { text: svc.report(Number(url.searchParams.get("n") ?? 30)) });
    if (verb === "secrets") return send(res, 200, { secrets: svc.secrets() });
    return send(res, 404, { error: "not found" });
  }

  if (req.method === "POST") {
    if (verb === "start") { await svc.start(); return send(res, 200, svc.snapshot()); }
    if (verb === "stop") { await svc.stop(force); return send(res, 200, svc.snapshot()); }
    if (verb === "restart") { await svc.restart(force); return send(res, 200, svc.snapshot()); }
    if (verb === "actions" && parts[4]) {
      const r = await svc.action(parts[4], force);
      return send(res, r.ok ? 200 : 502, r);
    }
  }
  send(res, 404, { error: "not found" });
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
