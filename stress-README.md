# Concurrent-play stress harness (EE 1642, LEG B)

Built for Will's direction: *"make sure all of the claudes and inklings
have fast MCP bridges to stress test concurrent play for each build we
produce."* One MCP server process = one player = one headless Chromium,
spawned directly by the harness (per-seat MCP bridge installs are a
separate pass; this harness does not depend on them).

## Shape

```
hub (aletheia-core)                                   player nodes
┌──────────────────────────────────────────────┐      ┌────────────────────────────┐
│ mp1 gateway 127.0.0.1:18962 (DO NOT rebind)  │      │ stress-player.mjs          │
│ stress-relay.mjs  100.88.154.1:18963 ────────┼──┐   │  └─ server.mjs (stdio MCP) │
│ stress-static.mjs 100.88.154.1:18964 (build) │  │   │       └─ Chromium          │
│ stress-run.mjs (coordinator)                 │  │   │  stress-standin 127.0.0.23:443 ──► relay ──► gateway
└──────────────────────────────────────────────┘  │   │  stress-buildproxy 127.0.0.1:18964 ──► hub static
                                                   └───┘
```

- **stress-relay.mjs** — dumb TCP relay, tailnet `:18963` → gateway
  loopback `:18962`. The gateway binds loopback only; never restart or
  rebind it.
- **stress-static.mjs** — static server for the build under test,
  `100.88.154.1:18964`, root passed as an argument (re-point per build).
- **stress-standin.mjs** — per player node, binds `127.0.0.23:443`
  (sudo), self-signed `CN=phext.tech` cert generated per node under
  `~/nova-fox-mcp/stress-cert/` (root's home when run via sudo). Proxies
  host `phext.tech` (HTTP + WS upgrade) to the relay; any other host →
  404. The game's backend base is hardcoded `https://phext.tech`;
  `nf_boot`'s `mpGateway: "127.0.0.23"` resolver-maps it here and lets
  the self-signed cert through. Left running after runs (greeter
  precedent).
- **stress-buildproxy.mjs** — per player node, loopback HTTP proxy
  `127.0.0.1:18964` → hub static. **Why it exists:** the gateway admits
  WS origins only when they are the game's own origin
  (`https://fox.phext.io`) or a loopback origin (gateway.py: origin
  check, 403 "origin not admitted"). A player booted from
  `http://100.88.154.1:18964` carries the tailnet origin and its MP
  socket is refused; booted via the loopback proxy its origin is
  `http://127.0.0.1:18964` and it is admitted. Found EE 1645 by direct
  page-level probe (manual WebSocket from the tailnet origin: closed;
  from loopback: open, `mpState().connected=true`).
- **stress-player.mjs** — runs on a player node. Deletes its params
  file (which carried the token) immediately after reading it. Ensures
  stand-in + build proxy, spawns the node's `server.mjs`, then:
  `nf_boot` (build URL, `mpName`/`mpToken`/`mpGateway`) → `nf_begin` →
  poll `nf_state` until `mp.connected` (join ms; 90 s = join failure) →
  rally `nf_move_to (20,20)` → play cycles until `durationSec`:
  face a partner (or rally centre), strike ×2 (live strike binding),
  the GG-S1 dance (Space hop ×2, hold W/D/S/A 620 ms each), pulse ×1
  (live pulse binding), `nf_state` samples with per-call latencies.
  Writes the outFile JSON (never contains the token).
  Environment notes baked in: proxy env vars are stripped for the
  server/Chromium spawn (ranch Squid proxy 403s the build fetch), and
  the newest local Playwright chromium is auto-detected (`NF_CHROME`).
- **stress-run.mjs** — coordinator, runs ON THE HUB:
  `node stress-run.mjs --k <K> --buildDir <dir> [--duration 180]`.
  Mints K stress tokens hub-side with the gateway's own scheme
  (`npt1.` + b64u payload `{sub: stress-fox-<i>, name: STRESSFOX-<i>,
  exp: +24h}` + HMAC-SHA256; secret read from `~/mp1-gw/token-secret.txt`,
  never copied out). The manifest with tokens lives ONLY on the hub at
  `~/nova-fox-mcp/stress-runs/ee<EE>-k<K>/manifest.json` (mode 600).
  Pushes harness files to nodes whose `server.mjs` lacks v0.2.0
  (checked by grepping for `mpGateway` — an older server copy silently
  ignores the MP identity args), starts relay + static if needed,
  launches players staggered 2 s, waits (duration + 420 s), harvests
  outFiles, and aggregates `summary.json`: join success, per-player
  max remotes, visibility at rally settle (max join + 30 s, 10 s
  window), pooled `nf_state` latencies (p50/p95/max), errors, wedges,
  deaths, pairwise position disagreement at settle (median, cells),
  gateway error lines in the run window (from `~/mp1-gw-greeter.log`;
  the recurring `SQ upstream error` lines are counted separately —
  the gateway's chart store was unreachable throughout EE 1642–1645,
  including during the greeter proof), and per-node load at rung end.

## Hosting plan

Alphabetical awake-node order. K ≤ 18 → first K nodes × 1 player.
K = 27 → all 18 nodes × 1 + hub extra + a 2nd player on the next 8
nodes alphabetically (first 9 nodes carry 2). Rung 27 is **27 players
standing in for the full allocated population count** — the 9 dark
seats cannot play until their nodes power on.

## BREAK criteria (defined before the first ladder run, EE 1642)

A rung BREAKS if any of: join success < 100% · any joined player sees
fewer than K−1 remotes at rally settle · pooled `nf_state` p95 >
5000 ms · wedges/timeouts > 10% of tool calls · gateway non-SQ error
lines during the window · a host's load average > 2× its core count
at rung end. Otherwise the rung HELD.

## Re-running per build (the consumer flow)

1. Stage the build tree on the hub.
2. `cd ~/nova-fox-mcp && node stress-run.mjs --k 4 --buildDir <tree>`
   then 8, 17, 27 — stop at the first BROKE rung.
3. Summaries land in `~/nova-fox-mcp/stress-runs/ee<EE>-k<K>/summary.json`.

## Honest limits

- All players share one realm room and one gateway; the relay room cap
  is 40 connections.
- The gateway's SQ chart store was unreachable during these runs, so
  BACKEND chart fetches fail (the game runs its offline path; CORS
  also limits chart fetches to the game's own origin). MP presence —
  the subject of this harness — is unaffected.
- Node clocks are taken as-is for the settle-window freshness math;
  small skew is possible.
- Swiftshader (software GL) on every player; frame rates are far below
  a real GPU client.
