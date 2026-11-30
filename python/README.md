# quantum-chess-sdk for Python

Quantum Chess for AI research: positions to play moves on, take back and fork. The games are played under
Quantum Chess Rules 1.0 and recorded in PGN 1.0.

This package is a thin client. It starts the Node Quantum Chess SDK
(`@quantum-native/quantum-chess-sdk` on npm) and talks to it over a pipe.
The quantum engine stays inside the npm package, under that package's
Engine License. Nothing here contains the engine, and nothing here
downloads it unless you ask. The SDK's specification, [*Quantum Chess SDK,
version 1.0*](https://doi.org/10.5281/zenodo.24696327) (the SDK paper), defines the bridge, the action index and the
observation planes in full.

## Install

You need Node.js 22 or later. The client drives the npm package at version 1,
`@quantum-native/quantum-chess-sdk@^1`, over bridge protocol 1, and refuses any
other protocol. The second command below installs that package for you.

```sh
pip install quantum-chess-sdk
python -m quantum_chess_sdk install     # runs npm install into ~/.cache/quantum-chess-sdk
```

The install folder is `$XDG_CACHE_HOME/quantum-chess-sdk` when that variable
is set, and `~/.cache/quantum-chess-sdk` if not.

If you already have the SDK in a Node project, run Python from that project's
folder, or set `QC_SDK_DIR` to the folder holding its `node_modules`. The
client looks for the bridge in this order, and uses the first it finds:

1. `command=` passed to `Bridge`, as a list or a string, or else
   `QC_SDK_BRIDGE` (for example `node /path/to/bridge-main.js`);
2. `sdk_dir=` passed to `Bridge`, or else `QC_SDK_DIR`. A folder there with no
   SDK in it is an error that names the folder;
3. the SDK in the current folder or a folder above it, then in the install folder;
4. `quantum-chess-sdk-bridge` on `PATH`.

## Play

```python
import random
from quantum_chess_sdk import Bridge, BridgeError

with Bridge() as sdk:
    print(sdk.spec)          # rules version, PGN version, engine SHA-256: cite these
    with sdk.explorer(ruleset="split merge", max_ply=300) as explorer:
        while True:
            action = random.choice(explorer.legal_actions())
            try:
                # The engine draws the move's measurement, and the
                # measurement of an ending by measurement the move reaches.
                played = explorer.apply(action, ending_measurement="random")
            except BridgeError as refusal:
                if refusal.code != "size_limit":
                    raise
                continue                   # the engine can't play this legal move; pick another
            if played.ending or played.truncated:
                break
        state = explorer.state()
        print(state.ending, state.truncated)
        print(explorer.record(white="random", black="random"))
```

`legal_actions()` lists a promotion once for each piece, so a move picked
from it is always complete. A move is an action index or a move string such
as `"b1^a3c3"`.

A ruleset is named by the kinds of move it allows, in the order
`split merge phase share`, the way a record's `QCRuleset` tag names it.
`"split merge"` is standard play, and `""` is standard moves only. The `phase`
and `share` rulesets let a move carry a **rider**: a phase rotation in degrees
(`.p90`) or the percent of a split sent to its first target (`.s30`). The action
index has no room for riders, so play those moves as move strings
(`"b1^a3c3.s30"`).

`explorer.observe()` gives 21 planes of 64 float32s (`observe_numpy()` returns
them shaped `(21, 8, 8)` if numpy is installed). `explorer.pairs()` gives the
joint occupancy and relative phase of every pair of superposed squares,
which is what the board's rings draw. `undo()`, `fork()` and
`apply(move, outcome="m1")` are there for search; fixing an outcome is a
simulator facility, which a game on quantum hardware doesn't have.

## Explorer

- `sdk.explorer(ruleset=None, start=None, max_ply=None)` opens an explorer at
  `start`, a position string such as `"position fen <FEN> moves b1^a3c3"` (a
  FEN alone is one too), or at the standard starting position when `start` is
  `None`. A new episode is a new explorer.
- `explorer.close()` closes it, and `with sdk.explorer() as explorer:` does it
  for you. Close a fork when you are done with it: it holds memory in the
  SDK until then. An Explorer that is garbage-collected unclosed is closed
  for you.
- `explorer.apply(move, outcome=None, ending_measurement=None)` plays a move and returns
  an `ApplyResult`. `outcome="m1"` or `"m0"` fixes the measurement the move
  makes.
- The fifty-move and repetition rules end the game by measuring the board.
  `ending_measurement` says how a move that reaches such an ending draws that
  measurement:
  - `"random"`: the engine draws it.
  - a list, in the form an `ApplyResult` gives as `ending_measurement`: fixes its
    outcomes.
  - `{"numbers": [...]}`: draws it from your numbers, one in [0, 1) for each square
    it measures, a1 to h8. A square is found occupied when its number is below its
    probability of being occupied, given the squares measured before it. Numbers
    past the last square are not used, so a run seeded with its own generator
    passes 64 fresh numbers with every move, and it repeats exactly, its ending
    included.

  Without `ending_measurement`, such a move ends the game with the ending's `odds` and
  no `result`, which is what a search wants. `"random"` and numbers do nothing on a
  move that reaches no such ending, so an episode passes them on every move.
- `explorer.state()` is a `State`. Its `ply` is the position's ply counted from the
  starting FEN, which is also the ply its next move gets, and `max_ply` counts on
  the same scale. It also has `side_to_move`, `ending`, `truncated` and
  `position`. `ending` is `None` while the game goes on, else an `Ending`
  with its `reason`, its `odds` (`white_win`, `black_win`, `draw`) and its
  `result`, `None` until an ending by measurement is drawn. `truncated` is
  true when the ply limit cut the game off; `apply` then refuses with
  `game_over`, and `undo()` takes the explorer back under the limit.
- `explorer.undo()` takes back the last move, with its measurement and any
  measured ending. `explorer.fork()` is an independent explorer at this
  position: it can't undo past where it was made, and it has its parent's
  ply limit.
- `explorer.chance(move)` is the chance the move's measurement passes, or
  `None` if it doesn't measure. Probabilities and odds are floats.
- A move is an action index (an `int`, or a numpy integer) or a move string.

The action index and the observation planes are the same for every
explorer, so they are the bridge's:

- `sdk.decode(action)` is the move an action index names, as a dict.
- `sdk.encode(move)` is a move string's action index, so
  `sdk.decode(sdk.encode("e2-e4"))` gives back the move e2-e4.
- `sdk.action_count` is how many action indices there are;
  `sdk.observation_size` and `sdk.observation_planes` give an observation's
  length and planes, and `sdk.observation_labels` the labels of planes 0 to
  11, `P N B R Q K p n b r q k`.

A refused request raises `BridgeError`. Its `code` is one
of the SDK paper's names: `bad_request`, `bad_start`, `game_over`, `illegal_move`,
`no_measurement`, `impossible_outcome`, `size_limit` or `internal`. `code` is
`None` when the failure is the client's own, such as a bridge that couldn't
start or has exited. `size_limit` means the engine can't play this legal move in this
explorer. The loop above picks another move instead. A fork of the explorer, or a
new explorer started from `explorer.state().position`, can play it. After `internal` the
session may no longer be usable: start a new `Bridge`.

One `Bridge` answers one request at a time, so parallel self-play uses one
`Bridge` per process. If a call is interrupted (Ctrl-C), the next call goes on
as normal. A second Ctrl-C while the request is still being written stops the
send and leaves the Bridge broken, and every call after it raises
`BridgeError`.

## Records

`sdk.read_record(pgn)` reads a valid PGN record into its `start`,
`ruleset`, `moves` (each with its move string, action index and outcome)
and `ending_measurement`, and raises `bad_start` for a record that isn't
valid, with the reason. Applying each move with its outcome, the last
with the ending measurement, replays the game.

## Rating a bot

A Python bot is rated by serving it over the bot protocol, which the SDK paper's
bot protocol section gives, and pointing the npm package's rating run at it. The
run plays your bot against the reference bot, a pinned build of the engine
behind the game's own bots, at the standard depth, 2. It plays both seats of 50
openings and reports your bot's Elo difference from the reference bot, with an
interval, as the strength paper ([*Measuring Quantum Chess bot strength, version 1.0*](https://doi.org/10.5281/zenodo.24696617))
defines it.

Make a folder for the run and install the npm package in it, so both halves
find it there:

```sh
npm install @quantum-native/quantum-chess-sdk@^1
```

The bot is a server that answers each turn with a move string. Each turn
request carries the game's `position` and `ruleset`, `legalMoves` (the legal
moves as move strings), and `refusedMoves` (the moves refused on this turn,
filled in when the match asks again). The answer must come within the request's `timeoutMs`, and on a clock within its `clock.remainingMs` when that is less. This one, `bot_server.py`, plays a random move that
doesn't measure when there is one:

```python
import json, random
from http.server import BaseHTTPRequestHandler, HTTPServer
from quantum_chess_sdk import Bridge

sdk = Bridge()

def choose(turn):
    # Your policy goes here. The turn's position and ruleset open an explorer at the game's position.
    with sdk.explorer(ruleset=turn["ruleset"], start=turn["position"]) as explorer:
        refused = turn["refusedMoves"]                            # refused on this turn: pick another
        moves = [m for m in turn["legalMoves"] if m not in refused] or turn["legalMoves"]
        sure = [m for m in moves if explorer.chance(m) is None]   # the moves that don't measure
        return random.choice(sure or moves)

class Turn(BaseHTTPRequestHandler):
    def do_POST(self):
        turn = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        body = json.dumps({"move": choose(turn)}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass

HTTPServer(("127.0.0.1", 8765), Turn).serve_forever()
```

The rating run, `rate.mjs`, writes the games' records to `games.pgn` and prints
the result with the report a published result names:

```js
import { writeFileSync } from "node:fs";
import { HttpPlayerAdapter } from "@quantum-native/quantum-chess-sdk";
import { rateAgainstReferenceBot } from "@quantum-native/quantum-chess-sdk/node";

const myBot = new HttpPlayerAdapter({ url: "http://127.0.0.1:8765", name: "my-python-bot" });
const openings = Number(process.argv[2] ?? 50);
const rating = await rateAgainstReferenceBot(myBot, {
  openings,
  onMatch: (m, played, total) => console.log(`${played}/${total}: ${m.playerColor} ${m.result} ${m.reason}`),
});
writeFileSync("games.pgn", rating.matches.map((m) => m.pgn.trim()).join("\n\n") + "\n");
const p = rating.paired;
console.log(rating.counts, p && `Elo ${p.elo.toFixed(0)} (95%: ${p.eloLow.toFixed(0)} to ${p.eloHigh.toFixed(0)})`, rating.report);
```

Start the server in one terminal and the run in another, both in the folder:

```sh
python bot_server.py
node rate.mjs 5        # a 10-game trial from 5 openings; with no number, all 50
```

Only a run on all 50 openings is a rating to publish, and its report says
`standard: true`. The npm package's README says what the report holds.

## License

This package is MIT. The engine it drives is not: it is licensed by the npm
package's `LICENSE.md` (the Quantum Native Engine License).
