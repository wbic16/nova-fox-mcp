#!/usr/bin/env node
// stress-standin.mjs — per-node HTTPS stand-in for phext.tech (greeter pattern).
// Binds 127.0.0.23:443 (arg), self-signed CN=phext.tech cert generated once
// per node under ~/nova-fox-mcp/stress-cert/. Proxies host phext.tech
// (HTTP + WS upgrade) to the upstream relay 100.88.154.1:18963; any other
// host -> 404. Run via sudo (binds 443). Left running after runs (greeter
// precedent). EE 1642 stress harness (LEG B). Zero deps.
import { createServer as createHttps } from "node:https";
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
function arg(name, dflt) { const i = process.argv.indexOf("--" + name); return i >= 0 ? process.argv[i + 1] : dflt; }
const BIND = arg("bind", "127.0.0.23");
const PORT = Number(arg("port", "443"));
const UP = arg("upstream", "100.88.154.1:18963");
const [UP_HOST, UP_PORT] = [UP.split(":")[0], Number(UP.split(":")[1] || 18963)];
const certDir = join(homedir(), "nova-fox-mcp", "stress-cert");
mkdirSync(certDir, { recursive: true });
const keyP = join(certDir, "k.pem"), certP = join(certDir, "c.pem");
if (!existsSync(keyP) || !existsSync(certP)) {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", keyP, "-out", certP, "-days", "30", "-nodes", "-subj", "/CN=phext.tech"], { stdio: "ignore" });
}
const creds = { key: readFileSync(keyP), cert: readFileSync(certP) };
const srv = createHttps(creds, (req, res) => {
  const host = String(req.headers.host || "");
  if (!host.startsWith("phext.tech")) { res.writeHead(404); res.end("nf"); return; }
  const up = httpRequest({ host: UP_HOST, port: UP_PORT, path: req.url, method: req.method, headers: { ...req.headers, host: `${UP_HOST}:${UP_PORT}` } }, (back) => {
    res.writeHead(back.statusCode || 502, back.headers); back.pipe(res);
  });
  up.on("error", () => { try { res.writeHead(502); res.end("gw down"); } catch {} });
  req.pipe(up);
});
srv.on("upgrade", (req, socket, head) => {
  const host = String(req.headers.host || "");
  if (!host.startsWith("phext.tech")) { socket.destroy(); return; }
  const back = netConnect({ host: UP_HOST, port: UP_PORT }, () => {
    back.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n\r\n");
    if (head && head.length) back.write(head);
    back.pipe(socket); socket.pipe(back);
  });
  back.on("error", () => socket.destroy());
  socket.on("error", () => back.destroy());
});
srv.listen(PORT, BIND, () => console.log(`stress-standin up on ${BIND}:${PORT} upstream=${UP}`));
