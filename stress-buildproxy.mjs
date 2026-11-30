#!/usr/bin/env node
// stress-buildproxy.mjs — per-node loopback HTTP proxy for the build.
// Binds 127.0.0.1:18964 and forwards to the hub static server
// (100.88.154.1:18964). Why it exists: the mp gateway admits WebSocket
// origins only if they are the game's own origin or a LOOPBACK origin
// (gateway.py: origin != GAME_ORIGIN and not 127.0.0.1/localhost ->
// 403 "origin not admitted"). A player booted from
// http://100.88.154.1:18964 has that tailnet origin and its MP socket
// is refused; booted from http://127.0.0.1:18964 (this proxy) the
// origin is loopback and admitted. EE 1642 stress harness (LEG B).
import http from "node:http";
const UP_HOST = "100.88.154.1", UP_PORT = 18964;
const PORT = 18964;
http.createServer((req, res) => {
  const up = http.request({ host: UP_HOST, port: UP_PORT, path: req.url, method: req.method, headers: { ...req.headers, host: `${UP_HOST}:${UP_PORT}` } }, (back) => {
    res.writeHead(back.statusCode || 502, back.headers); back.pipe(res);
  });
  up.on("error", () => { try { res.writeHead(502); res.end("hub static down"); } catch {} });
  req.pipe(up);
}).listen(PORT, "127.0.0.1", () => console.log(`stress-buildproxy 127.0.0.1:${PORT} -> ${UP_HOST}:${UP_PORT}`));
