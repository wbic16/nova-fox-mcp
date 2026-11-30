#!/usr/bin/env node
// stress-player.mjs — runs ON a player node. One player: spawns the node's
// ~/nova-fox-mcp/server.mjs over stdio, ensures the phext.tech stand-in is
// up, boots the build under test with its stress identity, rallies to
// (20,20), then plays cycles (face / strike x2 / GG-S1 dance / pulse /
// nf_state sample) until durationSec elapses. Writes the outFile JSON
// (never contains the token). Params arrive as a JSON file (--params)
// which this process deletes immediately after reading.
// EE 1642 stress harness (LEG B). Zero deps.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pIdx = process.argv.indexOf("--params");
if (pIdx < 0) { console.error("--params <file> required"); process.exit(2); }
const paramsFile = process.argv[pIdx + 1];
const P = JSON.parse(readFileSync(paramsFile, "utf8"));
try { unlinkSync(paramsFile); } catch {}
const { index, name, token, buildUrl, durationSec, outFile } = P;
const serverDir = P.serverDir || join(homedir(), "nova-fox-mcp");
const startedAt = Date.now();

const result = { player: name, index, node: null, joinOk: false, joinMs: null, bootMs: null, samples: 0, stateLatenciesMs: [], toolCalls: 0, maxRemotesSeen: 0, rosterNamesSeen: [], errors: [], wedges: 0, died: false, endPos: null, rally: null, samplesFull: [], bindings: null };
try { result.node = (await import("node:os")).hostname(); } catch {}

function findChrome() {
  const base = join(homedir(), ".cache", "ms-playwright");
  try {
    const dirs = readdirSync(base).filter((d) => d.startsWith("chromium-")).sort();
    for (const d of dirs.reverse()) { const p = join(base, d, "chrome-linux64", "chrome"); if (existsSync(p)) return p; }
  } catch {}
  return undefined;
}

// ---------- stand-in ----------
function tcpUp(host, port) {
  return new Promise((res) => { const s = netConnect({ host, port }, () => { s.destroy(); res(true); }); s.on("error", () => res(false)); s.setTimeout(1500, () => { s.destroy(); res(false); }); });
}
async function ensureStandin() {
  if (await tcpUp("127.0.0.23", 443)) return "already-up";
  const child = spawn("sudo", ["-n", "nohup", "node", join(serverDir, "stress-standin.mjs"), "--bind", "127.0.0.23", "--port", "443", "--upstream", "100.88.154.1:18963"], { detached: true, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 30; i++) { if (await tcpUp("127.0.0.23", 443)) return "started"; await sleep(500); }
  throw new Error("stand-in never came up on 127.0.0.23:443");
}
async function ensureBuildProxy() {
  if (await tcpUp("127.0.0.1", 18964)) return "already-up";
  const child = spawn("node", [join(serverDir, "stress-buildproxy.mjs")], { detached: true, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 20; i++) { if (await tcpUp("127.0.0.1", 18964)) return "started"; await sleep(500); }
  throw new Error("build proxy never came up on 127.0.0.1:18964");
}

// ---------- MCP stdio client ----------
const chrome = findChrome();
const env = { ...process.env };
// Ranch nodes carry Squid proxy env vars (TOOLS.md: the ranch Squid proxy
// breaks uncached fetches); Chromium inherits them and the build fetch
// dies at the proxy with a 403. Strip them for the server + its Chromium.
for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) delete env[k];
env.NO_PROXY = "localhost,127.0.0.1,127.0.0.23,100.88.154.1,phext.tech";
env.no_proxy = env.NO_PROXY;
if (chrome) env.NF_CHROME = chrome;
const srv = spawn("node", [join(serverDir, "server.mjs")], { stdio: ["pipe", "pipe", "pipe"], env });
srv.stderr.on("data", () => {});
let buf = "";
const pending = new Map();
let nextId = 1;
srv.stdout.on("data", (d) => {
  buf += d.toString();
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); p(msg); }
  }
});
function rpc(method, params, timeoutMs = 75000) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const tm = setTimeout(() => { pending.delete(id); reject(new Error("RPC timeout " + method)); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(tm); resolve(m); });
    srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
async function call(tool, args = {}, timeoutMs) {
  result.toolCalls++;
  const t0 = Date.now();
  let msg;
  try { msg = await rpc("tools/call", { name: tool, arguments: args }, timeoutMs); }
  catch (e) { result.errors.push(`${tool}: ${e.message}`); if (/timeout|wedged/i.test(e.message)) result.wedges++; throw e; }
  const dt = Date.now() - t0;
  const content = msg?.result?.content?.[0]?.text;
  if (msg?.result?.isError || (typeof content === "string" && content.startsWith("ERROR:"))) {
    const text = String(content || msg?.error?.message || "unknown tool error");
    result.errors.push(`${tool}: ${text.slice(0, 240)}`);
    if (/wedged|timeout/i.test(text)) result.wedges++;
    throw new Error(text);
  }
  let out; try { out = JSON.parse(content); } catch { out = content; }
  if (tool === "nf_state") result.stateLatenciesMs.push(dt);
  return out;
}
function noteState(s, t = Date.now()) {
  if (!s || typeof s !== "object") return;
  result.samples++;
  if (s.dead) result.died = true;
  if (s.diag) result.lastDiag = s.diag;
  if (s.pos) result.endPos = s.pos;
  const mp = s.mp;
  const remotes = mp && Array.isArray(mp.remotes) ? mp.remotes : [];
  if (remotes.length > result.maxRemotesSeen) result.maxRemotesSeen = remotes.length;
  for (const r of remotes) if (r.name && !result.rosterNamesSeen.includes(r.name)) result.rosterNamesSeen.push(r.name);
  result.samplesFull.push({ t, pos: s.pos || null, dead: !!s.dead, hp: s.hp ?? null, mpConnected: !!(mp && mp.connected), remotes: remotes.map((r) => ({ id: r.id, name: r.name, p: r.p })) });
  if (result.samplesFull.length > 400) result.samplesFull.splice(0, result.samplesFull.length - 400);
}

async function main() {
  result.standin = await ensureStandin();
  result.buildProxy = await ensureBuildProxy();
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "stress-player", version: "1.0" } });
  const bootT0 = Date.now();
  const bootState = await call("nf_boot", { target: buildUrl, mpName: name, mpToken: token, mpGateway: "127.0.0.23" }, 240000);
  result.bootMs = Date.now() - bootT0;
  noteState(bootState);
  if (!bootState.mp) result.errors.push("boot: nf_state has no mp field — server.mjs on this node is pre-v0.2.0");
  const begin = await call("nf_begin", {}, 120000).catch((e) => null);
  if (begin && begin.state) noteState(begin.state);
  try { result.bindings = await call("nf_bindings", {}, 30000); } catch {}
  const strikeCode = result.bindings?.strike || "KeyF";
  const pulseCode = result.bindings?.pulse || "Equal";
  // join: poll nf_state until mp.connected (90 s timeout = join failure)
  const joinDeadline = Date.now() + 90000;
  let lastState = null;
  while (Date.now() < joinDeadline) {
    try { lastState = await call("nf_state", {}, 30000); noteState(lastState); if (lastState.mp && lastState.mp.connected) { result.joinOk = true; result.joinMs = Date.now() - bootT0; break; } } catch (e) { /* recorded */ }
    await sleep(1000);
  }
  if (!result.joinOk) { result.errors.push("join: mp never connected within 90s"); return; }
  // rally to (20,20)
  try { result.rally = await call("nf_move_to", { x: 20, z: 20, timeoutMs: 60000 }, 120000); if (result.rally.state) noteState(result.rally.state); }
  catch (e) { result.errors.push("rally: " + e.message.slice(0, 200)); }
  // play loop
  const loopEnd = Date.now() + durationSec * 1000;
  let cycle = 0;
  while (Date.now() < loopEnd) {
    cycle++;
    try {
      const st = await call("nf_state", {}, 30000); noteState(st);
      if (st.dead) result.died = true;
      const remote = st.mp && st.mp.remotes && st.mp.remotes[0];
      const fx = remote && remote.p ? remote.p[0] : 20, fz = remote && remote.p ? remote.p[2] : 20;
      await call("nf_face", { x: fx, z: fz }, 60000).catch(() => {});
      await call("nf_key", { code: strikeCode }, 30000).catch(() => {});
      await call("nf_key", { code: strikeCode }, 30000).catch(() => {});
      await call("nf_key", { code: "Space" }, 30000).catch(() => {});
      await call("nf_key", { code: "Space" }, 30000).catch(() => {});
      for (const code of ["KeyW", "KeyD", "KeyS", "KeyA"]) await call("nf_hold", { codes: [code], ms: 620 }, 30000).catch(() => {});
      await call("nf_key", { code: pulseCode }, 30000).catch(() => {});
      const st2 = await call("nf_state", {}, 30000).catch(() => null);
      if (st2) noteState(st2);
    } catch (e) { /* errors already recorded; keep sampling */ await sleep(1000); }
  }
  result.cycles = cycle;
}
try { await main(); }
catch (e) { result.errors.push("fatal: " + String(e.message || e).slice(0, 300)); }
result.durationMs = Date.now() - startedAt;
try { await call("nf_close", {}, 15000); } catch {}
try { srv.kill("SIGKILL"); } catch {}
writeFileSync(outFile, JSON.stringify(result, null, 1));
console.log(JSON.stringify({ player: name, joinOk: result.joinOk, joinMs: result.joinMs, maxRemotesSeen: result.maxRemotesSeen, samples: result.samples, errors: result.errors.length, wedges: result.wedges, died: result.died }));
