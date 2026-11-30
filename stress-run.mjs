#!/usr/bin/env node
// stress-run.mjs — coordinator, runs ON THE HUB (aletheia-core).
// Usage: node stress-run.mjs --k 4 --buildDir ~/nf-ship-ee1630/builds/demo141 [--duration 180]
// Mints stress tokens (gateway scheme, hub-side secret; manifest with
// tokens stays on the hub under stress-runs/, mode 600), starts relay +
// static if needed, pushes harness files to nodes that lack them,
// launches players staggered 2 s, waits, harvests, aggregates a rung
// summary JSON and prints it. EE 1642 stress harness (LEG B). Zero deps.
import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function arg(name, dflt) { const i = process.argv.indexOf("--" + name); return i >= 0 ? process.argv[i + 1] : dflt; }
const K = Number(arg("k", "4"));
const buildDir = (arg("buildDir", "") || "").replace(/^~/, homedir());
const durationSec = Number(arg("duration", "180"));
if (!buildDir || !existsSync(join(buildDir, "index.html"))) { console.error("buildDir with index.html required"); process.exit(2); }
const EE = Math.floor((Date.now() / 1000 - 1795327200) / 420) + 1;
const MCP_DIR = join(homedir(), "nova-fox-mcp");
const RUN_ID = `ee${EE}-k${K}`;
const RUN_DIR = join(MCP_DIR, "stress-runs", RUN_ID);
mkdirSync(RUN_DIR, { recursive: true });
const BUILD_URL = "http://127.0.0.1:18964/index.html"; // loopback origin (gateway-admitted); served via per-node build proxy from the hub static server on 100.88.154.1:18964
const GW_LOG = join(homedir(), "mp1-gw-greeter.log");

// alphabetical awake-node order (EE 1642 ground facts)
const NODES = [
  ["aletheia-core", "100.88.154.1"], ["ashfall-haven", "100.102.119.123"], ["best-willow", "100.107.167.84"],
  ["elven-path", "100.120.211.72"], ["halycon-vector", "100.127.194.115"], ["jacked-kite", "100.82.52.27"],
  ["kaleidoscope-one", "100.90.192.78"], ["lighthouse-omen", "100.112.181.52"], ["logos-prime", "100.107.204.62"],
  ["moon-beam", "100.115.80.55"], ["ni-knight", "100.93.140.59"], ["orchid-flow", "100.65.205.17"],
  ["plain-view", "100.71.109.124"], ["quacked-hill", "100.109.77.116"], ["scroll-central", "100.69.30.79"],
  ["uncanny-valley", "100.103.106.5"], ["west-lincoln", "100.80.198.30"], ["yeet-max", "100.98.16.99"],
];
const HUB = "aletheia-core";
// hosting plan: K<=18 -> first K nodes x1. K=27 -> all 18 nodes x1 (=18)
// + one extra player on the hub (=19) + a 2nd player on the next 8 nodes
// alphabetically (=27): i.e. the first 9 nodes alphabetically carry 2.
function hostingPlan(k) {
  const plan = [];
  if (k <= NODES.length) { for (let i = 0; i < k; i++) plan.push(NODES[i]); return plan; }
  for (const n of NODES) plan.push(n);
  let extra = k - NODES.length;
  for (const n of NODES) { if (extra <= 0) break; plan.push(n); extra--; }
  return plan;
}
const plan = hostingPlan(K);

// ---------- tokens (gateway.py scheme; secret never leaves the hub) ----------
const secret = readFileSync(join(homedir(), "mp1-gw", "token-secret.txt"), "utf8").trim();
const b64u = (b) => Buffer.from(b).toString("base64url").replace(/=+$/, "");
function mint(i) {
  const name = `STRESSFOX-${i}`;
  const payload = { sub: `stress-fox-${i}`, name, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 24 * 3600 };
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(createHmac("sha256", secret).update("npt1." + body).digest());
  return { name, token: `npt1.${body}.${sig}` };
}

// ---------- shell helpers ----------
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout || 60000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ rc: err ? (err.code ?? 1) : 0, out: String(stdout), err: String(stderr || (err ? err.message : "")) });
    });
  });
}
const sshArgs = (ip) => ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=accept-new", `wbic16@${ip}`];
async function ssh(ip, remoteCmd, timeout) {
  if (ip === "100.88.154.1") return run("bash", ["-c", remoteCmd], { timeout });
  return run("ssh", [...sshArgs(ip), remoteCmd], { timeout });
}
function tcpUp(host, port) {
  return new Promise((res) => { const s = netConnect({ host, port }, () => { s.destroy(); res(true); }); s.on("error", () => res(false)); s.setTimeout(2000, () => { s.destroy(); res(false); }); });
}
async function loadOf(ip) {
  const r = await ssh(ip, "cat /proc/loadavg; nproc", 20000);
  const parts = r.out.trim().split("\n");
  const la = (parts[0] || "").split(/\s+/).map(Number);
  return { load1: la[0] ?? null, load5: la[1] ?? null, cores: Number(parts[1]) || null };
}

// ---------- infra: relay + static ----------
function spawnDetached(args, logName) {
  const child = spawn("node", args, { cwd: MCP_DIR, detached: true, stdio: "ignore" });
  child.unref();
  return logName;
}
async function ensureInfra() {
  const notes = [];
  if (!(await tcpUp("100.88.154.1", 18963))) {
    spawnDetached([join(MCP_DIR, "stress-relay.mjs")], "relay");
    await sleep(1000); notes.push("relay started");
  } else notes.push("relay already up");
  if (!(await tcpUp("100.88.154.1", 18964))) {
    spawnDetached([join(MCP_DIR, "stress-static.mjs"), buildDir], "static");
    await sleep(1000); notes.push("static started");
  } else {
    // static may be serving a different build: restart it onto this buildDir
    await run("bash", ["-c", `pkill -f "stress-static.mjs" || true`]);
    await sleep(1000);
    spawnDetached([join(MCP_DIR, "stress-static.mjs"), buildDir], "static");
    await sleep(1000); notes.push("static restarted onto buildDir");
  }
  return notes;
}

// ---------- main ----------
const tRun0 = Date.now();
const infra = await ensureInfra();
const gwLogStart = existsSync(GW_LOG) ? statSync(GW_LOG).size : 0;
const hubLoadStart = await loadOf("100.88.154.1");

const players = plan.map(([node, ip], i) => {
  const { name, token } = mint(i + 1);
  return { index: i + 1, name, token, node, ip, remoteDir: `~/nova-fox-mcp/stress-runs/${RUN_ID}`, outFile: null };
});
for (const p of players) p.outFile = `${p.remoteDir}/player-${p.index}.json`;
writeFileSync(join(RUN_DIR, "manifest.json"), JSON.stringify({ run: RUN_ID, ee: EE, k: K, buildDir, buildUrl: BUILD_URL, durationSec, startedAt: new Date().toISOString(), players: players.map((p) => ({ index: p.index, name: p.name, node: p.node, ip: p.ip, token: p.token })) }, null, 1), { mode: 0o600 });
console.log(`run ${RUN_ID}: k=${K} build=${buildDir} infra=[${infra.join(", ")}] hubLoadStart=${hubLoadStart.load1}/${hubLoadStart.cores}c`);

// push files to nodes that lack them (node pulls from hub — kickstart pattern)
for (const p of [...new Map(players.map((p) => [p.node, p])).values()]) {
  if (p.ip === "100.88.154.1") continue;
  const chk = await ssh(p.ip, "grep -q mpGateway ~/nova-fox-mcp/server.mjs 2>/dev/null && test -f ~/nova-fox-mcp/stress-player.mjs && test -f ~/nova-fox-mcp/stress-standin.mjs && test -f ~/nova-fox-mcp/stress-buildproxy.mjs && echo HAVE || echo LACK", 30000);
  if (chk.out.includes("LACK")) {
    const pull = await ssh(p.ip, "mkdir -p ~/nova-fox-mcp && scp -o BatchMode=yes -o ConnectTimeout=15 wbic16@100.88.154.1:~/nova-fox-mcp/server.mjs wbic16@100.88.154.1:~/nova-fox-mcp/stress-player.mjs wbic16@100.88.154.1:~/nova-fox-mcp/stress-standin.mjs wbic16@100.88.154.1:~/nova-fox-mcp/stress-buildproxy.mjs ~/nova-fox-mcp/ && echo PULLED", 120000);
    console.log(`push ${p.node}: ${pull.out.trim().split("\n").pop()} ${pull.err.slice(0, 120)}`);
  } else console.log(`push ${p.node}: already present`);
}

// launch, staggered 2 s
for (const p of players) {
  const params = { index: p.index, name: p.name, token: p.token, buildUrl: BUILD_URL, durationSec, outFile: p.outFile.replace(/^~\//, homedir() + "/") };
  // hub player: outFile path must be hub-absolute; remote players: their own home (same /home/wbic16)
  const b64 = Buffer.from(JSON.stringify(params)).toString("base64");
  const cmd = `mkdir -p ${p.remoteDir} && echo ${b64} | base64 -d > ${p.remoteDir}/params-${p.index}.json && (nohup node ~/nova-fox-mcp/stress-player.mjs --params ${p.remoteDir}/params-${p.index}.json > ${p.remoteDir}/player-${p.index}.log 2>&1 < /dev/null &) && echo LAUNCHED`;
  const r = await ssh(p.ip, cmd, 30000);
  console.log(`launch ${p.name} on ${p.node}: ${r.out.trim().split("\n").pop() || r.err.slice(0, 120)}`);
  await sleep(2000);
}

// wait for outFiles
const deadline = Date.now() + (durationSec + 420) * 1000;
let done = new Set();
while (Date.now() < deadline && done.size < players.length) {
  for (const p of players) {
    if (done.has(p.index)) continue;
    const chk = await ssh(p.ip, `test -f ${p.outFile} && echo YES || echo NO`, 20000);
    if (chk.out.includes("YES")) done.add(p.index);
  }
  if (done.size < players.length) await sleep(15000);
}
console.log(`outFiles: ${done.size}/${players.length}`);

// harvest
const results = [];
for (const p of players) {
  const local = join(RUN_DIR, `player-${p.index}.json`);
  if (p.ip === "100.88.154.1") { if (existsSync(local.replace(RUN_DIR, join(homedir(), "nova-fox-mcp", "stress-runs", RUN_ID)))) {} }
  if (p.ip !== "100.88.154.1") await run("scp", [...sshArgs(p.ip).slice(0, -1), `wbic16@${p.ip}:${p.outFile}`, local], { timeout: 60000 });
  else await run("bash", ["-c", `cp ${p.outFile} ${local} 2>/dev/null || true`]);
  if (existsSync(local)) { try { results.push(JSON.parse(readFileSync(local, "utf8"))); continue; } catch {} }
  results.push({ player: p.name, index: p.index, node: p.node, joinOk: false, joinMs: null, bootMs: null, samples: 0, stateLatenciesMs: [], toolCalls: 0, maxRemotesSeen: 0, rosterNamesSeen: [], errors: ["outFile missing at harvest"], wedges: 0, died: false, endPos: null, samplesFull: [] });
}

// loads at rung end
const nodeLoads = {};
{ const uniq = {}; for (const p of players) uniq[p.node] = p.ip; for (const [node, ip] of Object.entries(uniq)) nodeLoads[node] = await loadOf(ip); }

// gateway log window
let gwTail = "", gwErrorLines = 0, gwNonSqErrorLines = 0;
if (existsSync(GW_LOG)) {
  const buf = readFileSync(GW_LOG);
  gwTail = buf.subarray(gwLogStart).toString("utf8");
  const lines = gwTail.split("\n").filter(Boolean);
  gwErrorLines = lines.filter((l) => /error/i.test(l)).length;
  gwNonSqErrorLines = lines.filter((l) => /error/i.test(l) && !/SQ upstream error/.test(l)).length;
  writeFileSync(join(RUN_DIR, "gateway-window.log"), gwTail);
}

// ---------- aggregation ----------
const pct = (arr, q) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const median = (arr) => pct(arr, 0.5);
const allLat = results.flatMap((r) => r.stateLatenciesMs || []);
const totalCalls = results.reduce((a, r) => a + (r.toolCalls || 0), 0);
const totalWedges = results.reduce((a, r) => a + (r.wedges || 0), 0);
const totalErrors = results.reduce((a, r) => a + (r.errors || []).length, 0);
const joined = results.filter((r) => r.joinOk);
// settle: max first-connected sample time + 30 s; window 10 s
let settle = null;
if (joined.length) {
  const firstConn = joined.map((r) => { const s = (r.samplesFull || []).find((x) => x.mpConnected); return s ? s.t : null; }).filter((x) => x != null);
  if (firstConn.length) {
    const settleT = Math.max(...firstConn) + 30000;
    const picks = joined.map((r) => {
      const inWin = (r.samplesFull || []).filter((x) => x.t >= settleT && x.t <= settleT + 10000);
      const pick = inWin.length ? inWin[inWin.length - 1] : (r.samplesFull || []).reduce((best, x) => (!best || Math.abs(x.t - settleT) < Math.abs(best.t - settleT) ? x : best), null);
      return { r, pick };
    });
    const vis = picks.map(({ pick }) => pick ? pick.remotes.length : 0);
    const pairs = [];
    for (const a of picks) for (const b of picks) {
      if (!a.pick || !b.pick || a.r.player === b.r.player) continue;
      const remote = a.pick.remotes.find((x) => x.name === b.r.player);
      if (remote && remote.p && b.pick.pos) pairs.push(Math.hypot(remote.p[0] - b.pick.pos.x, remote.p[2] - b.pick.pos.z));
    }
    settle = { settleT, visibility: vis, visMin: Math.min(...vis), visMedian: median(vis), pairwiseDisagreementMedianCells: pairs.length ? Math.round(median(pairs) * 100) / 100 : null, pairsCounted: pairs.length };
  }
}
const summary = {
  run: RUN_ID, ee: EE, k: K, buildDir, durationSec, finishedAt: new Date().toISOString(), wallMs: Date.now() - tRun0,
  hosting: players.map((p) => ({ player: p.name, node: p.node })),
  joinSuccess: `${joined.length}/${K}`,
  perPlayer: results.map((r) => ({ player: r.player, node: r.node, joinOk: r.joinOk, joinMs: r.joinMs, bootMs: r.bootMs, samples: r.samples, maxRemotesSeen: r.maxRemotesSeen, errors: (r.errors || []).length, errorTexts: (r.errors || []).slice(0, 4), wedges: r.wedges, died: r.died, endPos: r.endPos })),
  visibilityAtSettle: settle,
  stateLatencyMs: { n: allLat.length, p50: pct(allLat, 0.5), p95: pct(allLat, 0.95), max: allLat.length ? Math.max(...allLat) : null },
  totalErrors, totalWedges, toolCalls: totalCalls, wedgeRate: totalCalls ? Math.round((totalWedges / totalCalls) * 1000) / 1000 : null,
  deaths: results.filter((r) => r.died).length,
  gateway: { errorLinesInWindow: gwErrorLines, nonSqErrorLinesInWindow: gwNonSqErrorLines, logFile: GW_LOG },
  hubLoadStart, nodeLoadsAtEnd: nodeLoads,
};
// BREAK criteria (defined EE 1642, before the ladder ran — see RUN-EE1630.md)
const breaks = [];
if (joined.length < K) breaks.push(`join success ${joined.length}/${K} < 100%`);
if (settle && settle.visMin < K - 1) breaks.push(`visibility at settle min ${settle.visMin} < K-1 (${K - 1})`);
if (summary.stateLatencyMs.p95 != null && summary.stateLatencyMs.p95 > 5000) breaks.push(`nf_state p95 ${summary.stateLatencyMs.p95}ms > 5000ms`);
if (summary.wedgeRate != null && summary.wedgeRate > 0.10) breaks.push(`wedge rate ${summary.wedgeRate} > 10%`);
if (gwNonSqErrorLines > 0) breaks.push(`gateway non-SQ error lines in window: ${gwNonSqErrorLines}`);
for (const [node, l] of Object.entries(nodeLoads)) if (l.load1 != null && l.cores && l.load1 > 2 * l.cores) breaks.push(`load on ${node}: ${l.load1} > 2x cores (${l.cores})`);
summary.breaks = breaks;
summary.verdict = breaks.length ? "BROKE" : "HELD";
writeFileSync(join(RUN_DIR, "summary.json"), JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary, null, 1));
