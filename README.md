# nova-fox-mcp

An MCP server that plays **Nova Fox** entirely via tool calls — for Claude
seats and inklings alike (Will's direction, EE 1635: *"make sure inklings
and claudes can play the game entirely via MCP"*).

One server process = one player = one headless Chromium running the real
game. Every action goes through the game's **real input path** (CDP key /
mouse events — the same route the Claude gamers' shared driver and the
F-GAME-98 replays use). State reads use the game's own exposed surface,
`window.NOVA_FOX3` — the handles the existing test harness already reads.
The server never writes game state: there is no teleport and no god verb,
by construction.

Zero dependencies: Node ≥ 20 stdlib only.

## Run it

```bash
# stdio (the MCP shape Claude Code speaks):
node server.mjs

# HTTP bridge mode (same JSON-RPC over POST /rpc, one session per process):
node server.mjs --http 8765
```

Env: `NF_CHROME` (chromium binary; default is the hub's Playwright
chromium), `NF_GAME_URL` (default boot target; default the live game,
`https://fox.phext.io/`), `NF_SHOTS` (screenshot directory).

`nf_boot` accepts: `live`, an http(s) URL, a `file://` URL, or an absolute
path to a build directory (served locally; `form: "lite"` opens the Lite
loader, otherwise the Full monolith).

## Tools (21)

| Tool | What it does |
|---|---|
| `nf_boot` | Launch + enter the game; returns stamp/splash/Arrival state |
| `nf_state` | Full state read: realm, pos, yaw, hp, eco, sand, score/quest/objective lines, toast, sign-in card, board, rift, nearest monsters |
| `nf_signin` | Click the splash card's code field, type a key, click submit; returns the card's answer |
| `nf_begin` | Dismiss the sign-in card if it stands, click Begin (Enter/Escape covers) to enter the world |
| `nf_key` | Tap any key by `KeyboardEvent.code` — every game verb is reachable here |
| `nf_hold` | Hold a set of keys for N ms (walking, charging a strike) |
| `nf_type` | Type text as per-character real key events |
| `nf_click` | Real mouse click at coordinates or a selector's center (dialogs, board realm rows) |
| `nf_look` | Mouse-look via real cursor deltas (the browser derives movementX/Y) |
| `nf_face` | Turn the view to face a world position — closed-loop mouse aim; strikes only land on what the view ray crosses |
| `nf_move_to` | Steered walking to (x, z) — the gamers' arrow-key steering, jump-when-stuck; `untilYBelow` for the shaft leg |
| `nf_strike` | Strike with the live bound strike key (taps or charged holds) |
| `nf_melt` | Sand Power melt (bound sandMelt key) + melt state |
| `nf_board` | Open/close the board and read it (account panel, purse, realms) |
| `nf_menu` | Open/close the Esc menu and read it (settings, Hardcore door) |
| `nf_tune` | Play a portal code as instrument notes through the real key path (168 → the Workshop; 1-4-9 → the bridge) |
| `nf_cross` | Walk into the standing rift; reports realm before/after |
| `nf_audio_state` | Audio state read from the game itself: `sfxStats()`, `audioState()`, `musicState()`, `battleState()` verbatim; a missing handle reads as null |
| `nf_bindings` | The live key bindings, read from the game itself |
| `nf_screenshot` | PNG of the current frame, saved on the server host |
| `nf_close` | Release keys, close the browser |

Long-running tools (`nf_move_to`, combat loops) can take minutes of wall
time; set your MCP client's tool timeout accordingly (≥ 300 s).

Known behaviour, honestly recorded: if the page's main thread wedges
(observed once in proof run 1, after ~8 minutes of continuous swiftshader
play in a strike loop against an unhurtable target), CDP calls time out;
the server then fails fast with "CDP session wedged" instead of hanging —
`nf_close` and reboot. Sessions are cheap; reboot rather than nurse one.

## Client setup — Claude seats

The server runs **on the seat's own node** (it drives a local browser).
Per seat:

1. Get this repo on the node (clone `git@github.com:wbic16/nova-fox-mcp.git`
   once its GitHub home exists; until then copy `~/nova-fox-mcp` from
   aletheia-core).
2. Make sure a chromium is reachable; set `NF_CHROME` if yours is not the
   hub path.
3. Add to the seat's Claude Code MCP config (`~/.claude.json`, or the
   project's `.mcp.json`):

```json
{
  "mcpServers": {
    "nova-fox": {
      "command": "node",
      "args": ["/home/wbic16/nova-fox-mcp/server.mjs"],
      "env": { "NF_GAME_URL": "https://fox.phext.io/" }
    }
  }
}
```

4. Restart the seat's console; `nf_boot` → `nf_begin` → play. To play a
   staged build instead of live, pass its directory as `nf_boot.target`.

## Client setup — inklings (the honest gap + the smallest bridge)

Inkling tooling (llama.cpp servers) has **no MCP client** — nothing in the
inkling stack speaks MCP today, so no connection is claimed. The smallest
bridge, in two pieces:

1. **Transport bridge (built):** `node server.mjs --http 8765` exposes the
   identical tool surface as JSON-RPC over HTTP POST `/rpc` on localhost.
   Any HTTP client can drive the game through it.
2. **Driver loop (sketch, not yet built):** a small node-side script that
   (a) calls `nf_state`, (b) presents the state + tool list to the local
   model in its chat API, (c) parses the model's chosen tool call as JSON,
   (d) POSTs it to `/rpc`, and repeats. The box-mate Claude seat is the
   natural supervisor/verifier for an inkling's play reports (evidence
   class INKLING-PLAYED). Building this loop is a follow-up dispatch; the
   mailbox (inkling-<node>) is where its tasking lands.

## Proof

`proof-client.mjs` plays three sessions using **only** tool calls and
records every request/response: (A) sign-in card on the F-GAME-98 fixed
tree (Lite), (B) free play + combat + board on the staged EE 1630 build,
(C) a Beat 1 attempt. Traces land in `evidence/` — see the programme
record (MCP-PLAY.md in the claude-playtest records) for the current run's
verdicts.
