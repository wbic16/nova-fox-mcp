#!/usr/bin/env node
// nova-fox-mcp — an MCP server that plays Nova Fox ENTIRELY via tool calls.
//
// Will's direction (EE 1635): "make sure inklings and claudes can play the
// game entirely via MCP."
// v0.2.0 (EE 1642): multiplayer identity for concurrent-play stress —
// nf_boot accepts mpName/mpToken (injected as the game's own localStorage
// identity before navigation, the greeter-session pattern) and mpGateway
// (an IP the page's hardcoded https://phext.tech backend is resolver-
// mapped to, so a test gateway can stand in for production), and
// nf_state carries the client's own mpState() roster read.
// v0.3.0 (EE 2865): the leak fix, on Will's three-step design —
// "step 1: single threaded, step 2: don't render while idle, step 3:
// auto terminate." Born from the 2026-12-05 leaks: three Chromium trees
// orphaned for ~10 h / 12 h 40 m / 4 d 20 h (one burning 1444% CPU on
// SwiftShader) because nf_close was the only shutdown path and nothing
// else in this file ever killed the browser.
//  1. SINGLE THREADED: every JSON-RPC request runs through one
//     in-process queue — a tool call runs to completion before the next
//     request begins; CDP command chains never interleave, on either
//     transport.
//  2. DON'T RENDER WHILE IDLE: after IDLE_FREEZE_MS (30 s) with no tool
//     call active, rendering freezes — Page.setWebLifecycleState
//     {state:"frozen"} plus SIGSTOP on the process group (the lifecycle
//     freeze alone left 0.22 cores burning in the EE 2865 verification
//     run, so the stop backs it). The next tool call unfreezes
//     (SIGCONT + lifecycle active) before it executes.
//  3. AUTO TERMINATE: Chromium spawns detached in its own process
//     group and is always killed as a group (kill(-pgid)), never by
//     main pid alone. An idle watchdog exits the server cleanly after
//     IDLE_EXIT_MS (10 min) with no request activity. SIGTERM/SIGINT,
//     a process exit hook, and (stdio) stdin EOF all kill the tree
//     before the server dies. Shutdown never depends on a client
//     remembering to call nf_close.
//
// Design rules (the falsifiable-loop standard):
//  - Every ACTION goes through the game's real input path: CDP
//    Input.dispatchKeyEvent / dispatchMouseEvent / per-character key
//    events — the same route the Claude gamers' shared driver
//    (~/claude-work/beat1-play.mjs) and the F-GAME-98 replays used.
//  - State READS use the game's own exposed surface, window.NOVA_FOX3
//    (state, foxPos(), monstersNear(), bindings(), sandSkill(), ...) —
//    the same handles the existing harness reads. Nothing here writes
//    game state. There is no teleport, no god verb, by construction.
//  - One server process = one player = one Chromium instance, for the
//    life of the client session.
//
// Transports: stdio (default, NDJSON JSON-RPC — the MCP stdio shape)
// or HTTP (`--http PORT`, POST /rpc with the same JSON-RPC messages;
// the bridge foundation for clients that cannot spawn a stdio server).
//
// Zero dependencies: Node >= 20 stdlib only (global WebSocket + fetch),
// matching the estate's harness pattern.
//
// Env: NF_CHROME (chromium binary), NF_GAME_URL (default boot target),
// NF_IDLE_FREEZE_MS (idle ms before the page freezes; default 30000),
// NF_IDLE_EXIT_MS (idle ms before the server auto-terminates; default
// 600000 = 10 min).

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import http from "node:http";
import readline from "node:readline";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Step 2/3 knobs (Will's design, EE 2865): freeze rendering after 30 s
// without a tool call; auto-terminate the server after 10 min idle.
const IDLE_FREEZE_MS = Number(process.env.NF_IDLE_FREEZE_MS || 30000);
const IDLE_EXIT_MS = Number(process.env.NF_IDLE_EXIT_MS || 600000);
const CHROME = process.env.NF_CHROME || "/home/wbic16/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const DEFAULT_URL = process.env.NF_GAME_URL || "https://fox.phext.io/";
const SHOTS_DIR = process.env.NF_SHOTS || join(process.cwd(), "shots");

// ---------------------------------------------------------------- keys
const VK = { Space: 32, Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  ShiftLeft: 16, ShiftRight: 16, Backslash: 220, Slash: 191, Semicolon: 186, Equal: 187, Comma: 188, Minus: 189,
  Period: 190, Quote: 222, BracketLeft: 219, BracketRight: 221, Backquote: 192, F1: 112 };
for (let i = 0; i < 26; i++) VK["Key" + String.fromCharCode(65 + i)] = 65 + i;
for (let i = 0; i <= 9; i++) VK["Digit" + i] = 48 + i;
function keyText(code) {
  if (code.startsWith("Key")) return code.slice(3).toLowerCase();
  if (code.startsWith("Digit")) return code.slice(5);
  return { Space: " ", Enter: "Enter", Escape: "Escape", Tab: "Tab", Backslash: "\\", Slash: "/", Semicolon: ";",
    Equal: "=", Comma: ",", Minus: "-", Period: ".", Quote: "'", BracketLeft: "[", BracketRight: "]", Backquote: "`" }[code] || code;
}
const CHAR_TO_CODE = {};
for (let i = 0; i < 26; i++) { const c = String.fromCharCode(97 + i); CHAR_TO_CODE[c] = { code: "Key" + c.toUpperCase(), shift: false }; CHAR_TO_CODE[c.toUpperCase()] = { code: "Key" + c.toUpperCase(), shift: true }; }
for (let i = 0; i <= 9; i++) CHAR_TO_CODE[String(i)] = { code: "Digit" + i, shift: false };
Object.assign(CHAR_TO_CODE, { " ": { code: "Space" }, "-": { code: "Minus" }, "_": { code: "Minus", shift: true },
  ".": { code: "Period" }, ",": { code: "Comma" }, "'": { code: "Quote" }, "/": { code: "Slash" }, "\\": { code: "Backslash" },
  "=": { code: "Equal" }, ";": { code: "Semicolon" }, ":": { code: "Semicolon", shift: true }, "!": { code: "Digit1", shift: true },
  "@": { code: "Digit2", shift: true }, "#": { code: "Digit3", shift: true }, "+": { code: "Equal", shift: true } });

// ---------------------------------------------------------------- game session
class Game {
  constructor() { this.chrome = null; this.ws = null; this.seq = 0; this.pend = new Map(); this.held = new Set(); this.staticSrv = null; this.booted = null; this.diag = []; this.cursor = { x: 640, y: 400 }; this.lookSign = 1; this.frozen = false; this.profile = null; }
  // Step 3: Chromium runs detached in its own process group; the tree
  // is always killed as a group, never by the main pid alone (a lone
  // kill() leaves the renderer/GPU children behind — that was the leak).
  killTree(sig = "SIGKILL") {
    if (!this.chrome) return;
    const pid = this.chrome.pid;
    try { if (pid) process.kill(-pid, sig); } catch { try { this.chrome.kill(sig); } catch {} }
  }
  // Step 2: freeze/unfreeze rendering. Two layers, because the first
  // alone measured 0.22 cores of residual burn (EE 2865): the page
  // lifecycle freeze stops the renderer cleanly, and SIGSTOP on the
  // process group guarantees the whole tree — GPU and browser
  // processes included — sits at exactly 0 CPU until SIGCONT. CDP
  // stays reachable (commands land when the tree resumes), and
  // SIGKILL still takes a stopped tree out, so no exit path weakens.
  async setFrozen(f) {
    if (!this.chrome || f === this.frozen) return;
    const pid = this.chrome.pid;
    if (f) {
      try { if (this.ws) await this.send("Page.setWebLifecycleState", { state: "frozen" }, 5000); } catch {}
      try { if (pid) process.kill(-pid, "SIGSTOP"); } catch {}
      this.frozen = true;
    } else {
      try { if (pid) process.kill(-pid, "SIGCONT"); } catch {}
      try { if (this.ws) await this.send("Page.setWebLifecycleState", { state: "active" }, 5000); } catch {}
      this.frozen = false;
    }
  }
  async send(method, params = {}, timeoutMs = 60000) {
    if (this.wedged) throw new Error("CDP session wedged (" + this.wedged + ") — nf_close and reboot");
    const i = ++this.seq;
    return new Promise((res, rej) => {
      const tm = setTimeout(() => { this.pend.delete(i); this.wedged = "timeout on " + method; rej(new Error("CDP timeout " + method)); }, timeoutMs);
      this.pend.set(i, (m) => { clearTimeout(tm); m.error ? rej(new Error(m.error.message)) : res(m.result); });
      this.ws.send(JSON.stringify({ id: i, method, params }));
    });
  }
  async ev(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("page exception: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  async key(type, code, extra = {}) {
    await this.send("Input.dispatchKeyEvent", { type, code, key: keyText(code), windowsVirtualKeyCode: VK[code] || 0, ...extra });
  }
  async tap(code, downMs = 60) { await this.key("keyDown", code); await sleep(downMs); await this.key("keyUp", code); }
  async holdSet(want) {
    for (const k of [...this.held]) if (!want.has(k)) { await this.key("keyUp", k); this.held.delete(k); }
    for (const k of want) if (!this.held.has(k)) { await this.key("keyDown", k); this.held.add(k); }
  }
  async releaseAll() { await this.holdSet(new Set()); }
  async click(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sleep(70);
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    await sleep(200);
  }
  async clickSelector(sel) {
    const r = await this.ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width, h: b.height, display: getComputedStyle(el).display }; })()`);
    if (!r) throw new Error("element not found: " + sel);
    await this.click(r.x, r.y);
    return r;
  }
  async typeText(text) {
    for (const ch of text) {
      const m = CHAR_TO_CODE[ch];
      if (!m) throw new Error("cannot type character: " + JSON.stringify(ch));
      if (m.shift) await this.key("keyDown", "ShiftLeft", {});
      await this.key("keyDown", m.code, { text: ch });
      await sleep(30);
      await this.key("keyUp", m.code);
      if (m.shift) await this.key("keyUp", "ShiftLeft", {});
      await sleep(30);
    }
  }
  serveDir(dir) {
    const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".gz": "application/gzip", ".wasm": "application/wasm", ".png": "image/png", ".jpg": "image/jpeg", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".woff2": "font/woff2", ".css": "text/css", ".svg": "image/svg+xml", ".phext": "text/plain" };
    this.staticSrv = http.createServer((req, res) => {
      try {
        let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
        if (p === "/") p = "/index.html";
        const fp = join(dir, p);
        if (!fp.startsWith(dir) || !existsSync(fp) || !statSync(fp).isFile()) { res.writeHead(404); return res.end("nf"); }
        res.writeHead(200, { "content-type": MIME[extname(fp)] || "application/octet-stream", "cache-control": "no-store" });
        res.end(readFileSync(fp));
      } catch (e) { res.writeHead(500); res.end(String(e)); }
    });
    return new Promise((res) => this.staticSrv.listen(0, "127.0.0.1", () => res(this.staticSrv.address().port)));
  }
  async boot(target, form, mp = {}) {
    if (this.chrome) throw new Error("already booted — nf_close first");
    let url = target || DEFAULT_URL;
    if (url.startsWith("/") && existsSync(url) && statSync(url).isDirectory()) {
      const port = await this.serveDir(url);
      url = `http://127.0.0.1:${port}/${form === "lite" ? "lite.html" : "index.html"}`;
    }
    const port = 9300 + Math.floor(Math.random() * 600);
    const profile = mkdtempSync(join(tmpdir(), "nfmcp-"));
    const chromeArgs = ["--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
      "--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--autoplay-policy=no-user-gesture-required",
      "--allow-file-access-from-files", "--window-size=1280,800"];
    if (mp.gateway) {
      // The game's backend base is hardcoded to https://phext.tech;
      // map that name to the test stand-in and let its self-signed
      // cert through (the greeter-session pattern, EE 1635).
      chromeArgs.push(`--host-resolver-rules=MAP phext.tech ${mp.gateway}`, "--ignore-certificate-errors");
    }
    chromeArgs.push(`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank");
    // Step 3: detached — Chromium leads its own process group so the
    // whole tree can be killed with kill(-pgid) on every exit path.
    this.profile = profile;
    this.chrome = spawn(CHROME, chromeArgs, { stdio: ["ignore", "ignore", "ignore"], detached: true });
    let tabs = null;
    for (let i = 0; i < 60; i++) { try { tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); break; } catch { await sleep(250); } }
    if (!tabs) { this.killTree("SIGKILL"); this.chrome = null; throw new Error("chromium debugging endpoint never came up"); }
    this.ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
    await new Promise((r) => (this.ws.onopen = r));
    this.ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && this.pend.has(d.id)) { this.pend.get(d.id)(d); this.pend.delete(d.id); return; }
      if (d.method === "Runtime.exceptionThrown") this.diag.push({ k: "exception", v: (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text || "").slice(0, 200) });
      if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") this.diag.push({ k: "console-error", v: d.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 200) });
      if (this.diag.length > 40) this.diag.shift();
    };
    await this.send("Runtime.enable"); await this.send("Page.enable");
    if (mp.token) {
      // Identity before any page script runs — the game's own
      // localStorage keys, stored the way the game stores them
      // (JSON-quoted), exactly as the greeter proof seeded them.
      const src = `localStorage.setItem("nova-phox-token", ${JSON.stringify(JSON.stringify(mp.token))});` +
        (mp.name ? `localStorage.setItem("nova-phox-name", ${JSON.stringify(JSON.stringify(mp.name))});` : "") +
        `localStorage.setItem("nf.scheme", "wasd");`;
      await this.send("Page.addScriptToEvaluateOnNewDocument", { source: src });
    }
    // Telemetry evidence class (EE 1655): seat sessions are play, so
    // their emitter output carries the seat's class. The inkling
    // driver sets NF_TELEM_CLASS=INKLING-PLAYED; Claude seats use
    // the default. Stored raw — telemetry.js reads it raw.
    const telemClass = process.env.NF_TELEM_CLASS || "CLAUDE-PLAYED";
    await this.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `localStorage.setItem("nova-phox-telemetry-class", ${JSON.stringify(telemClass)});`,
    });
    await this.send("Page.navigate", { url });
    let ok = false;
    for (let i = 0; i < 360; i++) { await sleep(500); try { if (await this.ev("!!(window.NOVA_FOX3 && NOVA_FOX3.foxPos)")) { ok = true; break; } } catch {} }
    if (!ok) throw new Error("game surface NOVA_FOX3 never appeared at " + url);
    this.booted = url;
    return this.state();
  }
  async state() {
    if (!this.chrome) throw new Error("not booted — call nf_boot first");
    const s = await this.ev(`(() => {
      const NF = window.NOVA_FOX3, st = NF.state, pos = NF.foxPos();
      const txt = (id) => { const el = document.getElementById(id); return el ? (el.innerText || el.textContent || "").trim().slice(0, 300) : null; };
      const disp = (id) => { const el = document.getElementById(id); return el ? getComputedStyle(el).display : "absent"; };
      const mons = NF.monstersNear().map((m) => ({ ...m, dist: Math.round(Math.hypot(m.gx - pos.x, m.gy - pos.z) * 10) / 10 })).sort((a, b) => a.dist - b.dist).slice(0, 12);
      let eco = null; try { eco = { tokens: NF.eco.tokens, credits: NF.eco.credits, score: NF.eco.score }; } catch (e) {}
      let sand = null; try { sand = NF.sandSkill(); } catch (e) {}
      let guide = null; try { guide = NF.guideCurrent(); } catch (e) {}
      return {
        stamp: (document.documentElement.outerHTML.match(/NF_SHIP_EE:\\d+/) || [null])[0],
        realm: st.realm, pos, yaw: st.yaw, pitch: st.pitch, hp: st.hp, dead: !!st.dead,
        weapon: st.weapon || null,
        splash: !!st.splash, introOpen: !!st.introOpen, scheme: st.scheme,
        eco, sand, scoreline: txt("scoreline"), questline: txt("questline"), objective: txt("objective"), toast: txt("comms"),
        authprompt: disp("authprompt"), authNote: txt("auth-note"),
        boardOpen: disp("board") !== "none" && disp("board") !== "absent",
        rift: st.rift ? { x: st.rift.x, z: st.rift.z, feetY: st.rift.feetY } : null,
        portal: (() => { try { return NF.portalState(); } catch (e) { return null; } })(),
        guide, monsters: mons,
        mp: (() => { try { const m = NF.mpState(); return { connected: m.connected, id: m.id, realm: m.realm,
          remotes: m.remotes.map((r) => ({ id: r.id, name: r.name, p: r.p })),
          house: m.house.length, pulsesSent: m.pulsesSent, lastHeal: m.lastHeal }; } catch (e) { return null; } })(),
      };
    })()`);
    s.diag = this.diag.slice(-5);
    return s;
  }
  async face(x, z, tol = 0.05) {
    // The game turns at yaw -= movementX * 0.0023 * gravDir (game3.js).
    // Closed loop on the measured yaw; if a move ever grows the error
    // (gravDir flipped), the sign flips with it. Mouse path only.
    const locked = await this.ev("!!document.pointerLockElement");
    if (!locked) { await this.click(this.cursor.x, this.cursor.y); await sleep(300); }
    let err = null, prevAbs = Infinity;
    for (let i = 0; i < 30; i++) {
      const s = await this.ev(`({p:NOVA_FOX3.foxPos(), yaw:NOVA_FOX3.state.yaw})`);
      const dx = x - s.p.x, dz = z - s.p.z;
      const want = Math.atan2(-dx, -dz);
      err = want - s.yaw;
      while (err > Math.PI) err -= 2 * Math.PI;
      while (err < -Math.PI) err += 2 * Math.PI;
      if (Math.abs(err) < tol) return { faced: true, yaw: s.yaw, want, err, pos: s.p };
      if (Math.abs(err) > prevAbs + 0.01) this.lookSign = -this.lookSign;
      prevAbs = Math.abs(err);
      let px = Math.round((-err / 0.0023) * this.lookSign);
      px = Math.max(-500, Math.min(500, px));
      const steps = Math.max(1, Math.ceil(Math.abs(px) / 40));
      for (let k = 0; k < steps; k++) { this.cursor.x += Math.round(px / steps); await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: this.cursor.x, y: this.cursor.y }); await sleep(20); }
      await sleep(120);
    }
    return { faced: Math.abs(err) < tol, err, pos: (await this.state()).pos };
  }
  async moveTo(x, z, { timeoutMs = 90000, radius = 1.2, untilYBelow = null } = {}) {
    // The gamers' steering, verbatim in shape: decompose the target into
    // forward/strafe against yaw, hold the arrow set, jump when stuck.
    const t1 = Date.now(); let last = null, stuckT = 0;
    const read = () => this.ev(`({p:NOVA_FOX3.foxPos(), yaw:NOVA_FOX3.state.yaw, hp:NOVA_FOX3.state.hp, dead:!!NOVA_FOX3.state.dead, splash:!!NOVA_FOX3.state.splash})`);
    let s = await read();
    while (Date.now() - t1 < timeoutMs) {
      s = await read(); const p = s.p;
      const dist = Math.hypot(x - p.x, z - p.z);
      if (untilYBelow !== null && p.y < untilYBelow) break;
      if (untilYBelow === null && dist < radius) break;
      if (s.dead || s.splash) break;
      const dx = x - p.x, dz = z - p.z, sn = Math.sin(s.yaw), cs = Math.cos(s.yaw);
      const fwd = -(dx * sn + dz * cs), str = dx * cs - dz * sn; const want = new Set();
      if (fwd > 0.3) want.add("ArrowUp"); else if (fwd < -0.3) want.add("ArrowDown");
      if (str > 0.3) want.add("ArrowRight"); else if (str < -0.3) want.add("ArrowLeft");
      if (last && Math.hypot(p.x - last.x, p.z - last.z) < 0.05 && want.size) { if (++stuckT % 5 === 0) { await this.tap("Space", 120); } } else stuckT = 0;
      await this.holdSet(want); last = p;
      await sleep(150);
    }
    await this.releaseAll();
    const end = await this.state();
    return { arrived: Math.hypot(x - end.pos.x, z - end.pos.z) < radius + 0.6, distRemaining: Math.round(Math.hypot(x - end.pos.x, z - end.pos.z) * 10) / 10, ms: Date.now() - t1, state: end };
  }
  async close() {
    await this.setFrozen(false); // a frozen page may not process the key releases
    try { await this.releaseAll(); } catch {}
    try { this.ws && this.ws.close(); } catch {}
    if (this.chrome) {
      // Step 3: TERM the whole process group, then KILL whatever is
      // left — never just the main pid.
      this.killTree("SIGTERM");
      await sleep(400);
      this.killTree("SIGKILL");
      this.chrome = null;
    }
    try { this.staticSrv && this.staticSrv.close(); } catch {}
    this.frozen = false; this.booted = null;
    return { closed: true };
  }
}

// ---------------------------------------------------------------- tools
const game = new Game();
const need = () => { if (!game.chrome) throw new Error("not booted — call nf_boot first"); };

// ------------------------------------------------- leak-proofing (EE 2865)
// Will's three steps, enforced at the server level so no client
// behaviour — polite or otherwise — can leave a Chromium tree behind.
let lastActivityAt = Date.now(); // any JSON-RPC request, arrival or start
let lastToolEndAt = Date.now();  // last completed tool call
let toolActive = 0;              // tool calls executing right now (0 or 1, by the queue)
let shuttingDown = false;

// Step 1 — single threaded: one promise chain serializes ALL request
// handling on both transports. A request runs to completion before the
// next begins; CDP command chains can never interleave.
let chain = Promise.resolve();
function enqueue(fn) { const run = chain.then(fn, fn); chain = run.then(() => {}, () => {}); return run; }

// Step 3 — auto terminate: every death of this process takes the
// Chromium tree with it, and idleness is itself a death.
async function shutdown(reason) {
  if (shuttingDown) return; shuttingDown = true;
  console.error(`[nf] shutdown: ${reason}`);
  try { await Promise.race([game.close(), sleep(3000)]); } catch {}
  game.killTree("SIGKILL");
  process.exit(0);
}
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { game.killTree("SIGKILL"); process.exit(1); });
process.on("exit", () => { game.killTree("SIGKILL"); });

// Idle watchdog, 5 s tick. Freeze goes through the same queue as tool
// calls so a freeze can never race a running tool; the exit check only
// fires when nothing is executing.
setInterval(() => {
  const now = Date.now();
  if (game.chrome && !game.frozen && now - lastToolEndAt >= IDLE_FREEZE_MS) {
    enqueue(async () => {
      if (!toolActive && game.chrome && !game.frozen && Date.now() - lastToolEndAt >= IDLE_FREEZE_MS) {
        console.error(`[nf] idle ${Math.round((Date.now() - lastToolEndAt) / 1000)}s — freezing page rendering`);
        await game.setFrozen(true);
      }
    });
  }
  if (!toolActive && Date.now() - lastActivityAt >= IDLE_EXIT_MS) {
    shutdown(`idle ${Math.round((Date.now() - lastActivityAt) / 1000)}s (limit ${Math.round(IDLE_EXIT_MS / 1000)}s)`);
  }
}, 5000);
const TOOLS = [
  { name: "nf_boot", description: "Launch the browser and enter Nova Fox. target: 'live' (default https://fox.phext.io/), an http(s) URL, a file:// URL, or an absolute path to a build directory (served locally; form 'lite' opens lite.html, otherwise index.html). Returns the opening state (build stamp, splash, Arrival position). Multiplayer: pass mpToken (+ mpName) to enter with that identity (seeded as the game's own localStorage identity before navigation), and mpGateway (an IP) to resolver-map the game's hardcoded phext.tech backend to a test stand-in fronting a local gateway.",
    schema: { type: "object", properties: { target: { type: "string" }, form: { type: "string", enum: ["full", "lite"] }, mpName: { type: "string" }, mpToken: { type: "string" }, mpGateway: { type: "string" } } },
    run: async (a) => game.boot(a.target === "live" ? DEFAULT_URL : a.target, a.form, { name: a.mpName, token: a.mpToken, gateway: a.mpGateway }) },
  { name: "nf_state", description: "Read the game state through its own exposed surface (NOVA_FOX3): realm, position, yaw, hp, dead, eco (tokens/credits/score), sand skill, score/quest/objective lines, toast, sign-in card state, board open, standing rift, last portal crossing, guide step, and the nearest monsters (id, kind, hp, grid position, distance).",
    schema: { type: "object", properties: {} }, run: async () => { need(); return game.state(); } },
  { name: "nf_signin", description: "Use the splash sign-in card the way a player does: click the code field (#auth-code), type the key as real key events, click the card's submit button (#btn-auth-code). Returns the card's answer note and state. On builds where the game itself dismisses the card on any click (the F-GAME-98 defect, unfixed in EE 1630), the click will dismiss it — that is the game's behaviour, faithfully reported in the returned state.",
    schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    run: async (a) => { need(); await game.clickSelector("#auth-code"); await game.typeText(a.code); await sleep(150); let btn = null; try { btn = await game.clickSelector("#btn-auth-code"); } catch (e) { btn = String(e); } await sleep(2500); return { clickedSubmit: btn, state: await game.state() }; } },
  { name: "nf_begin", description: "Enter the game from the splash: click the Begin button (#splash-btn) as a player does, press Enter if the splash persists, Escape a covering intro. Returns state.",
    schema: { type: "object", properties: {} },
    run: async () => { need(); const s0 = await game.state(); let dismissedCard = false; if (s0.authprompt === "block") { try { await game.clickSelector("#btn-auth-dismiss"); dismissedCard = true; await sleep(450); } catch {} } const b = await game.clickSelector("#splash-btn"); await sleep(800); let s = await game.state(); if (s.splash) { await game.tap("Enter"); await sleep(800); s = await game.state(); } if (s.introOpen) { await game.tap("Escape"); await sleep(600); s = await game.state(); } return { clicked: b, dismissedCard, state: s }; } },
  { name: "nf_key", description: "Tap one key by KeyboardEvent.code (KeyF, KeyB, Digit1, Backslash, Space, Escape, ...). This is the generic verb surface: every binding in the game (bindings() in nf_bindings) is reachable here.",
    schema: { type: "object", properties: { code: { type: "string" }, downMs: { type: "number" } }, required: ["code"] },
    run: async (a) => { need(); await game.tap(a.code, a.downMs || 60); await sleep(250); return game.state(); } },
  { name: "nf_hold", description: "Hold a set of keys (codes) for ms milliseconds — walking, charging a strike, holding a dial note. Real keyDown/keyUp events.",
    schema: { type: "object", properties: { codes: { type: "array", items: { type: "string" } }, ms: { type: "number" } }, required: ["codes", "ms"] },
    run: async (a) => { need(); await game.holdSet(new Set(a.codes)); await sleep(a.ms); await game.releaseAll(); await sleep(150); return game.state(); } },
  { name: "nf_type", description: "Type text as per-character real key events (for fields: sign-in code, portal-adjacent inputs, any text the game asks for). Focus the field first (nf_click / nf_signin).",
    schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    run: async (a) => { need(); await game.typeText(a.text); await sleep(250); return game.state(); } },
  { name: "nf_click", description: "Real mouse click: at {x,y} viewport coordinates, or at the center of a CSS selector's element. The click a player would make — dialogs, board rows (realm rows open rifts), menu items.",
    schema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, selector: { type: "string" } } },
    run: async (a) => { need(); let r; if (a.selector) r = await game.clickSelector(a.selector); else { await game.click(a.x, a.y); r = { x: a.x, y: a.y }; } await sleep(250); return { clicked: r, state: await game.state() }; } },
  { name: "nf_look", description: "Look/turn by mouse movement through the real mouse path: the cursor position is moved in steps and the browser derives movementX/movementY from the deltas, exactly as a player's mouse does (the game turns at 0.0023 rad/px). Clicks the canvas first if pointer capture is not held. Positive dx turns right, positive dy looks down.",
    schema: { type: "object", properties: { dx: { type: "number" }, dy: { type: "number" } }, required: ["dx"] },
    run: async (a) => { need(); const locked = await game.ev("!!document.pointerLockElement"); if (!locked) { await game.click(game.cursor.x, game.cursor.y); await sleep(300); } const steps = Math.max(1, Math.ceil(Math.max(Math.abs(a.dx), Math.abs(a.dy || 0)) / 40)); for (let i = 0; i < steps; i++) { game.cursor.x += Math.round(a.dx / steps); game.cursor.y += Math.round((a.dy || 0) / steps); await game.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: game.cursor.x, y: game.cursor.y }); await sleep(25); } await sleep(200); return game.state(); } },
  { name: "nf_face", description: "Turn the view to face a world position (x, z): a closed loop over mouse-look — read yaw, move the mouse, re-read — until the view ray points at the target. This is how a player aims, and it matters: strikes only land on what the view ray crosses (strikeTarget in the game), and a monster must be seen to be struck. Returns the final yaw error.",
    schema: { type: "object", properties: { x: { type: "number" }, z: { type: "number" } }, required: ["x", "z"] },
    run: async (a) => { need(); return game.face(a.x, a.z); } },
  { name: "nf_move_to", description: "Walk to a world position (x, z) using the gamers' proven steering: arrow-key holds decomposed against yaw, jump when stuck. Stops on arrival (radius), on death, on the splash returning, or on timeout. untilYBelow: stop when the fox has fallen below this y (the shaft leg of Beat 1).",
    schema: { type: "object", properties: { x: { type: "number" }, z: { type: "number" }, timeoutMs: { type: "number" }, radius: { type: "number" }, untilYBelow: { type: "number" } }, required: ["x", "z"] },
    run: async (a) => { need(); return game.moveTo(a.x, a.z, { timeoutMs: a.timeoutMs || 90000, radius: a.radius || 1.2, untilYBelow: a.untilYBelow ?? null }); } },
  { name: "nf_strike", description: "Strike with the currently bound strike key (read live from bindings(), default KeyF): `times` strikes, each held chargeMs (0 = tap; hold past the gather for a charged strike). Returns combat state and nearby monsters after.",
    schema: { type: "object", properties: { times: { type: "number" }, chargeMs: { type: "number" } } },
    run: async (a) => { need(); const b = await game.ev("NOVA_FOX3.bindings()"); const code = b.strike || "KeyF"; const n = a.times || 1; for (let i = 0; i < n; i++) { if (a.chargeMs) { await game.key("keyDown", code); await sleep(a.chargeMs); await game.key("keyUp", code); } else await game.tap(code, 90); await sleep(650); } const s = await game.state(); let combat = null; try { combat = await game.ev("NOVA_FOX3.combatState()"); } catch {} return { strikeKey: code, state: s, combat }; } },
  { name: "nf_melt", description: "Sand Power melt: tap the bound sandMelt key (default Backslash). Returns sand skill + melt state after.",
    schema: { type: "object", properties: {} },
    run: async () => { need(); const b = await game.ev("NOVA_FOX3.bindings()"); await game.tap(b.sandMelt || "Backslash", 80); await sleep(600); const s = await game.state(); let melt = null; try { melt = await game.ev("({cells: NOVA_FOX3.meltState().cells.length, events: NOVA_FOX3.meltState().events})"); } catch {} return { state: s, melt }; } },
  { name: "nf_board", description: "Open or close the board (bound board key, default KeyB) and read it: the account panel (your name, ID, number, arrival EE, Home), purse, inventory and realm rows as the player sees them.",
    schema: { type: "object", properties: { open: { type: "boolean" } } },
    run: async (a) => { need(); const s0 = await game.state(); const want = a.open !== undefined ? a.open : !s0.boardOpen; if (want !== s0.boardOpen) { const b = await game.ev("NOVA_FOX3.bindings()"); await game.tap(b.board || "KeyB", 80); await sleep(700); } const text = await game.ev(`(() => { const el = document.getElementById("board"); return el ? (el.innerText || "").trim().slice(0, 4000) : null; })()`); return { boardText: text, state: await game.state() }; } },
  { name: "nf_menu", description: "Open the Esc menu and read its items (settings live here — including the Hardcore door once a coordinate is chosen), or close it with open:false.",
    schema: { type: "object", properties: { open: { type: "boolean" } } },
    run: async (a) => { need(); if (a.open !== false) { await game.tap("Escape", 80); await sleep(600); } else { await game.tap("Escape", 80); await sleep(400); } const text = await game.ev(`(() => { const el = document.getElementById("menu"); return el && getComputedStyle(el).display !== "none" ? (el.innerText || "").trim().slice(0, 3000) : null; })()`); return { menuText: text, state: await game.state() }; } },
  { name: "nf_tune", description: "Tune a portal by playing its code on the instrument: each digit of the code is played as a note through the real key path (Digit keys), the way a player's fingers do (the bridge tune is 1-4-9; the Workshop is 168). Returns the standing rift and last-crossing state.",
    schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    run: async (a) => { need(); for (const d of String(a.code)) { if (!/^[0-9]$/.test(d)) throw new Error("portal codes are digits: " + a.code); await game.tap("Digit" + d, 90); await sleep(380); } await sleep(1600); return game.state(); } },
  { name: "nf_cross", description: "Cross through the standing rift: walk into its ring (steered, real keys) and report the realm before and after.",
    schema: { type: "object", properties: { timeoutMs: { type: "number" } } },
    run: async (a) => { need(); const s0 = await game.state(); if (!s0.rift) throw new Error("no rift standing — nf_tune a code first"); const r = await game.moveTo(s0.rift.x, s0.rift.z, { timeoutMs: a.timeoutMs || 45000, radius: 0.5 }); await sleep(1200); const s1 = await game.state(); return { realmBefore: s0.realm, realmAfter: s1.realm, crossed: s0.realm !== s1.realm, state: s1, walk: { arrived: r.arrived, ms: r.ms } }; } },
  { name: "nf_audio_state", description: "Read the game's audio state through its own exposed surface (NOVA_FOX3): sfxStats(), audioState(), musicState(), and battleState(), returned verbatim as returned by the game. A handle that is missing or throws reads as null under its own name — no values are fabricated. Read-only: this tool sends no input and writes no game state.",
    schema: { type: "object", properties: {} },
    run: async () => { need(); return game.ev(`(() => { const NF = window.NOVA_FOX3; const read = (name) => { try { const f = NF && NF[name]; return typeof f === "function" ? f() : null; } catch (e) { return null; } }; return { sfxStats: read("sfxStats"), audioState: read("audioState"), musicState: read("musicState"), battleState: read("battleState") }; })()`); } },
  { name: "nf_bindings", description: "Read the live key bindings (the game's own bindings() surface): every verb and the key currently assigned to it.",
    schema: { type: "object", properties: {} }, run: async () => { need(); return game.ev("NOVA_FOX3.bindings()"); } },
  { name: "nf_screenshot", description: "Capture the current frame as a PNG on the server host; returns its path. Evidence for a human or verifier to look at — the play itself never depends on it.",
    schema: { type: "object", properties: { name: { type: "string" } } },
    run: async (a) => { need(); const name = (a.name || "shot") + "-" + Date.now() + ".png"; const r = await game.send("Page.captureScreenshot", { format: "png" }); const p = join(SHOTS_DIR, name); writeFileSync(p, Buffer.from(r.data, "base64")); return { path: p }; } },
  { name: "nf_close", description: "End the session: release all keys, close the browser.",
    schema: { type: "object", properties: {} }, run: async () => game.close() },
];
const TOOLMAP = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

// ---------------------------------------------------------------- JSON-RPC / MCP
// Step 1: handle() is the only entry point and it enqueues — see the
// leak-proofing block above. handleInner is the original dispatcher.
async function handle(msg) { lastActivityAt = Date.now(); return enqueue(() => handleInner(msg)); }
async function handleInner(msg) {
  lastActivityAt = Date.now();
  const { id, method, params } = msg;
  const isNotif = id === undefined || id === null;
  const reply = (result) => (isNotif ? null : { jsonrpc: "2.0", id, result });
  const fail = (code, message) => (isNotif ? null : { jsonrpc: "2.0", id, error: { code, message } });
  try {
    switch (method) {
      case "initialize": return reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "nova-fox-mcp", version: "0.3.0" } });
      case "ping": return reply({});
      case "tools/list": return reply({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema })) });
      case "tools/call": {
        const t = TOOLMAP[params?.name];
        if (!t) return fail(-32602, "unknown tool: " + params?.name);
        toolActive++;
        console.error(`[nf] tool start ${t.name} ${new Date().toISOString()}`);
        try {
          await game.setFrozen(false); // Step 2: wake the page before any tool runs
          const out = await t.run(params.arguments || {});
          return reply({ content: [{ type: "text", text: JSON.stringify(out) }] });
        } catch (e) {
          return reply({ content: [{ type: "text", text: "ERROR: " + (e.message || String(e)) }], isError: true });
        } finally {
          toolActive--;
          lastActivityAt = Date.now(); lastToolEndAt = Date.now();
          console.error(`[nf] tool end ${t.name} ${new Date().toISOString()}`);
        }
      }
      default: return isNotif ? null : fail(-32601, "method not found: " + method);
    }
  } catch (e) { return fail(-32603, String(e.message || e)); }
}

const httpMode = process.argv.includes("--http");
if (httpMode) {
  const port = Number(process.argv[process.argv.indexOf("--http") + 1]) || 8765;
  http.createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url.startsWith("/rpc")) { res.writeHead(404); return res.end(); }
    let body = ""; for await (const c of req) body += c;
    try { const out = await handle(JSON.parse(body)); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out ?? {})); }
    catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: String(e) })); }
  }).listen(port, "127.0.0.1", () => console.error("nova-fox-mcp http on 127.0.0.1:" + port));
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const out = await handle(msg);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  });
  // Step 3: stdin EOF means the client is gone — the session is over
  // whether or not nf_close was ever called.
  rl.on("close", () => { shutdown("stdin EOF (client gone)"); });
  console.error("nova-fox-mcp ready (stdio)");
}
