#!/usr/bin/env node
// proof-client.mjs — plays Nova Fox ENTIRELY via MCP tool calls.
// Spawns server.mjs over stdio, speaks NDJSON JSON-RPC, and records
// every request/response into a trace file. No other input path is
// touched: if it isn't a tool call, it doesn't happen.
//
// Usage: node proof-client.mjs <traceOut.json>
// Sessions:
//   A signin  — demo140 (F-GAME-98 fixed tree), Lite form: boot, use the
//               sign-in card with a bogus test key (the card must answer),
//               Begin, Arrival state.
//   B play    — demo141 (staged EE 1630), Full form: Begin, walk, find a
//               monster, close and strike until it is hurt or falls,
//               open the board and read the account panel.
//   C beat1   — demo141: the Beat 1 legs (surface -> shaft -> Deep Stone).
//               A death en route is a game result, recorded as such.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import readline from "node:readline";

const TRACE_OUT = process.argv[2] || "evidence/proof-trace.json";
const DEMO140 = "/home/wbic16/nf-wt-fgame98/builds/demo140";
const DEMO141 = "/home/wbic16/nf-ship-ee1630/builds/demo141";
const T0 = Date.now();
const trace = { startedAt: new Date().toISOString(), sessions: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Mcp {
  constructor(sessionName) {
    this.name = sessionName;
    this.calls = [];
    this.seq = 0; this.pend = new Map();
    this.proc = spawn("node", ["server.mjs"], { stdio: ["pipe", "pipe", "inherit"] });
    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id && this.pend.has(m.id)) { this.pend.get(m.id)(m); this.pend.delete(m.id); }
    });
    this.session = { name: sessionName, calls: this.calls };
    trace.sessions.push(this.session);
  }
  send(method, params) {
    const id = ++this.seq;
    const t = Date.now() - T0;
    return new Promise((res, rej) => {
      const tm = setTimeout(() => rej(new Error("client timeout " + method)), 300000);
      this.pend.set(id, (m) => {
        clearTimeout(tm);
        const rec = { t, method, params, ms: Date.now() - T0 - t, result: m.result ?? null, error: m.error ?? null };
        this.calls.push(rec);
        console.log(`[${this.name}] ${method} ${params?.name || ""} -> ${m.error ? "ERR " + m.error.message : (m.result?.isError ? "TOOL-ERROR" : "ok")} (${rec.ms}ms)`);
        res(m);
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async init() {
    await this.send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "nf-proof-client", version: "0.1.0" } });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return this.send("tools/list", {});
  }
  async call(name, args = {}) {
    const m = await this.send("tools/call", { name, arguments: args });
    if (m.result?.isError) return { error: m.result.content?.[0]?.text || "tool error" };
    try { return JSON.parse(m.result.content[0].text); } catch { return { raw: m.result?.content?.[0]?.text }; }
  }
  note(k, v) { this.calls.push({ t: Date.now() - T0, method: "NOTE", params: { k }, result: v }); console.log(`[${this.name}] NOTE ${k}: ${JSON.stringify(v)?.slice(0, 220)}`); }
  async end() { try { await this.call("nf_close"); } catch {} this.proc.kill(); }
}

async function sessionA() {
  const c = new Mcp("A-signin-demo140-lite");
  await c.init();
  const boot = await c.call("nf_boot", { target: DEMO140, form: "lite" });
  c.note("boot", { stamp: boot.stamp, splash: boot.splash, authprompt: boot.authprompt, pos: boot.pos });
  const si = await c.call("nf_signin", { code: "NFG-MCP-PROOF-0000" });
  c.note("signin-answer", { authNote: si.state?.authNote, authprompt: si.state?.authprompt, splash: si.state?.splash });
  const beg = await c.call("nf_begin");
  c.note("after-begin", { splash: beg.state?.splash, realm: beg.state?.realm, pos: beg.state?.pos, hp: beg.state?.hp });
  await c.call("nf_screenshot", { name: "A-arrival" });
  await c.end();
  return { authNote: si.state?.authNote, arrived: !beg.state?.splash && beg.state?.realm === "nova" };
}

async function sessionB() {
  const c = new Mcp("B-play-demo141-full");
  await c.init();
  const boot = await c.call("nf_boot", { target: DEMO141, form: "full" });
  c.note("boot", { stamp: boot.stamp, splash: boot.splash, pos: boot.pos });
  const beg = await c.call("nf_begin");
  c.note("after-begin", { splash: beg.state?.splash, realm: beg.state?.realm, pos: beg.state?.pos });
  // Walk forward through Nova for a few seconds on raw key holds.
  const walked = await c.call("nf_hold", { codes: ["ArrowUp"], ms: 3000 });
  c.note("walked", { pos: walked.pos, distMoved: boot.pos ? Math.round(Math.hypot(walked.pos.x - boot.pos.x, walked.pos.z - boot.pos.z) * 10) / 10 : null });
  // Find the nearest monster and go fight it.
  let st = await c.call("nf_state");
  const before = { flux: st.sand?.flux, score: st.eco?.score, hp: st.hp };
  // Fightable targets: surface monsters are the realm's minor monsters.
  // The wisp at spawn is the Training Wisp — a character, not a monster:
  // proof run 1 struck it ~20 times at point blank, hurtSeq never moved.
  // The guardian (hp 30) is the boss, not a first-fight target.
  const fightable = (st.monsters || []).filter((m) => m.kind !== "wisp" && m.kind !== "guardian");
  let target = fightable.find((m) => m.kind === "surface") || fightable[0] || null;
  let combat = { engaged: false, hurt: false, killed: false };
  if (target) {
    c.note("target", target);
    const t0 = Date.now();
    let lastHp = target.hp, lastHurt = target.hurtSeq || 0;
    while (Date.now() - t0 < 120000) {
      st = await c.call("nf_state");
      if (st.dead) { combat.died = true; break; }
      const m = (st.monsters || []).find((x) => x.id === target.id);
      if (!m) { combat.killed = true; break; }
      if (m.hp < lastHp || (m.hurtSeq || 0) > lastHurt) combat.hurt = true;
      lastHp = m.hp; lastHurt = m.hurtSeq || 0;
      if (m.dist > 2.3) { await c.call("nf_move_to", { x: m.gx, z: m.gy, timeoutMs: 30000, radius: 1.6 }); combat.engaged = true; }
      else { combat.engaged = true; const f = await c.call("nf_face", { x: m.gx + 0.5, z: m.gy + 0.5 }); if (!combat.faced) combat.faced = f.faced; await sleep(450); await c.call("nf_strike", { times: 2 }); }
      if (combat.hurt && m.hp <= 0) { combat.killed = true; break; }
    }
    st = await c.call("nf_state");
    combat.targetHpEnd = (st.monsters || []).find((x) => x.id === target.id)?.hp ?? null;
    combat.fluxDelta = (st.sand?.flux ?? 0) - (before.flux ?? 0);
    combat.foxHp = st.hp;
  } else c.note("no-monsters", st.monsters);
  c.note("combat", combat);
  const board = await c.call("nf_board", { open: true });
  const bt = board.boardText || "";
  c.note("board", { hasAccount: /Your account/i.test(bt), excerpt: bt.slice(0, 240) });
  await c.call("nf_board", { open: false });
  await c.call("nf_screenshot", { name: "B-after-board" });
  await c.end();
  return { combat, boardHasAccount: /Your account/i.test(bt) };
}

async function sessionC() {
  const c = new Mcp("C-beat1-demo141");
  await c.init();
  await c.call("nf_boot", { target: DEMO141, form: "full" });
  const beg = await c.call("nf_begin");
  c.note("after-begin", { pos: beg.state?.pos, hp: beg.state?.hp });
  const leg1 = await c.call("nf_move_to", { x: 45, z: 31, timeoutMs: 180000, untilYBelow: 9 });
  c.note("leg1-surface-to-shaft", { arrived: leg1.arrived, dead: leg1.state?.dead, pos: leg1.state?.pos, hp: leg1.state?.hp });
  let leg2 = null;
  if (!leg1.state?.dead) {
    leg2 = await c.call("nf_move_to", { x: 60.5, z: 35.5, timeoutMs: 180000, radius: 1.6 });
    c.note("leg2-hall-to-deepstone", { arrived: leg2.arrived, dead: leg2.state?.dead, pos: leg2.state?.pos, hp: leg2.state?.hp });
  }
  const st = await c.call("nf_state");
  c.note("final", { realm: st.realm, pos: st.pos, hp: st.hp, dead: st.dead, questline: st.questline });
  await c.call("nf_screenshot", { name: "C-beat1-end" });
  await c.end();
  return { leg1Dead: !!leg1.state?.dead, leg1Pos: leg1.state?.pos, reachedDeepStone: !!leg2?.arrived };
}

const ONLY = (process.argv[3] || "ABC").toUpperCase();
const results = {};
if (ONLY.includes("A")) results.A = await sessionA().catch((e) => ({ fatal: String(e) }));
if (ONLY.includes("B")) results.B = await sessionB().catch((e) => ({ fatal: String(e) }));
if (ONLY.includes("C")) results.C = await sessionC().catch((e) => ({ fatal: String(e) }));
trace.results = results;
trace.finishedAt = new Date().toISOString();
writeFileSync(TRACE_OUT, JSON.stringify(trace, null, 1));
console.log("TRACE-WRITTEN", TRACE_OUT, JSON.stringify(results).slice(0, 400));
