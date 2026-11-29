// tiny CLI for the daemon's API:
//   node src/cli.ts                      list services
//   node src/cli.ts start <id>           also: stop, restart (add --force when busy)
//   node src/cli.ts action <id> <action> [--force]
//   node src/cli.ts logs <id>
//   node src/cli.ts secrets <id>
const port = Number(process.env.TULU_DAEMON_PORT ?? 7341);
const base = `http://127.0.0.1:${port}/api`;
const args = process.argv.slice(2).filter((a) => a !== "--force");
const force = process.argv.includes("--force") ? "?force=1" : "";
const [cmd, id, action] = args;

async function call(method: string, path: string) {
  const res = await fetch(base + path, { method, headers: { "x-tulu-daemon": "1" } });
  const body = await res.json();
  if (!res.ok) {
    console.error(body.error ?? res.statusText);
    if (body.needs_confirm) console.error("Add --force to do it anyway.");
    process.exit(1);
  }
  return body;
}

const dot: Record<string, string> = { running: "●", busy: "◐", starting: "…", stopping: "…", unhealthy: "!", crashed: "✕", stopped: "○", unknown: "?", task: "◇" };

if (!cmd || cmd === "status") {
  const { groups, services } = await call("GET", "/services");
  for (const g of groups) {
    console.log(`\n${g.name}`);
    for (const s of services.filter((x: { group: string }) => x.group === g.id)) {
      console.log(`  ${dot[s.state] ?? "?"} ${s.name.padEnd(28)} ${s.state}${s.last_error ? `  (${s.last_error})` : ""}`);
      for (const st of s.statuses) if (st.value !== null) console.log(`      ${st.label}: ${st.value}`);
    }
  }
} else if (["start", "stop", "restart"].includes(cmd) && id) {
  const s = await call("POST", `/services/${id}/${cmd}${force}`);
  console.log(`${s.name}: ${s.state}`);
} else if (cmd === "action" && id && action) {
  const r = await call("POST", `/services/${id}/actions/${action}${force}`);
  console.log(r.output || "done");
} else if (cmd === "logs" && id) {
  console.log((await call("GET", `/services/${id}/logs?n=200`)).lines.join("\n"));
} else if (cmd === "secrets" && id) {
  for (const s of (await call("GET", `/services/${id}/secrets`)).secrets) console.log(`${s.label}: ${s.value ?? "(not captured yet)"}`);
} else {
  console.error("usage: status | start|stop|restart <id> [--force] | action <id> <action> [--force] | logs <id> | secrets <id>");
  process.exit(2);
}
