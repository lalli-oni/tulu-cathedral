// A stand-in for a real service: health, a queue that can be busy, and a token on stdout.
import { createServer } from "node:http";
const port = Number(process.argv[2]);
let busy = process.argv.includes("--busy");
createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/health") return res.end(JSON.stringify({ ok: true, n: 3 }));
  if (req.url === "/queue") return res.end(JSON.stringify({ queue_running: busy ? [["job"]] : [], queue_pending: [] }));
  if (req.url === "/interrupt" && req.method === "POST") { busy = false; return res.end("{}"); }
  res.statusCode = 404;
  res.end("{}");
}).listen(port, "127.0.0.1", () => {
  console.log(`listening on ${port}`);
  console.log("Token: abcdefghijklmnopqrstuvwx");
});
