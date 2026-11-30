#!/usr/bin/env node
// stress-relay.mjs — dumb TCP relay: 100.88.154.1:18963 -> 127.0.0.1:18962
// The mp1 gateway binds loopback only and must not be rebound; this relay
// exposes it to the fleet's stand-ins without touching the gateway.
// EE 1642 stress harness (LEG B). Zero deps.
import net from "node:net";
const LISTEN_HOST = process.argv[2] || "100.88.154.1";
const LISTEN_PORT = Number(process.argv[3] || 18963);
const UP_HOST = "127.0.0.1", UP_PORT = 18962;
let conns = 0;
const srv = net.createServer((client) => {
  conns++;
  const up = net.connect(UP_PORT, UP_HOST, () => { client.pipe(up); up.pipe(client); });
  const die = () => { client.destroy(); up.destroy(); };
  client.on("error", die); up.on("error", die);
  client.on("close", () => { conns--; up.destroy(); });
});
srv.on("error", (e) => { console.error("relay error", e.message); process.exit(1); });
srv.listen(LISTEN_PORT, LISTEN_HOST, () => console.log(`stress-relay ${LISTEN_HOST}:${LISTEN_PORT} -> ${UP_HOST}:${UP_PORT}`));
setInterval(() => console.log(`relay conns=${conns}`), 60000).unref();
