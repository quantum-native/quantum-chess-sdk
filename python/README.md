# quantum-chess-sdk for Python

Quantum Chess for AI research: positions to play moves on, take back and fork. The games are played under
Quantum Chess Rules 1.0 and recorded in PGN 1.0.

This package is a thin client. It starts the Node Quantum Chess SDK
(`@quantum-native/quantum-chess-sdk` on npm) and talks to it over a pipe.
The quantum engine stays inside the npm package, under that package's
Engine License. Nothing here contains the engine, and nothing here
downloads it unless you ask.

## Install

You need Node.js 22 or later, and the npm package at version 1
(`npm install @quantum-native/quantum-chess-sdk@^1`). This package drives
bridge protocol 1 and refuses another.

```sh
pip install quantum-chess-sdk
python -m quantum_chess_sdk install     # runs npm install into ~/.cache/quantum-chess-sdk
```

The install folder is `$XDG_CACHE_HOME/quantum-chess-sdk` when that variable
is set, and `~/.cache/quantum-chess-sdk` if not.

If you already have the SDK in a Node project, run Python from that project's
folder, or set `QC_SDK_DIR` to the folder holding its `node_modules`. A
`QC_SDK_DIR` with no SDK in it is an error that names the folder. To run
another command, set `QC_SDK_BRIDGE` (for example
`node /path/to/bridge-main.js`) or pass `command=` to `Bridge`, as a list or a
string. Failing those, the client looks for the SDK from the current folder
upward and in the install folder, then for `quantum-chess-sdk-bridge` on `PATH`.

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

A ruleset is named the way a record's `QCRuleset` tag names it: the switches
that are on, in the order `split merge phase share`. `""` is standard moves only. Under the
`phase` and `share` rulesets a move can carry riders that the action index
has no room for, so play those as move strings (`"b1^a3c3.s30"`).

`explorer.observe()` gives 21 planes of 64 float32s (`observe_numpy()` returns
them shaped `(21, 8, 8)` if numpy is installed). `explorer.pairs()` gives the
joint occupancy and relative phase of every pair of superposed squares,
which is what the board's rings draw. `undo()`, `fork()` and
`apply(move, outcome="m1")` are there for search; fixing an outcome is a
simulator facility, which a game on quantum hardware doesn't have.

## Explorer

- `sdk.explorer(ruleset=None, start=None, max_ply=None)` opens one at
  `start`, a position string (a FEN alone is one), or at the standard
  starting position. A new episode is a new explorer.
- `explorer.close()` closes it, and `with sdk.explorer() as explorer:` does it
  for you. Close a fork when you are done with it: it holds memory in the
  SDK until then. An Explorer that is garbage-collected unclosed is closed
  for you.
- `explorer.apply(move, outcome=None, ending_measurement=None)` plays a move and returns
  an `ApplyResult`. `outcome="m1"` or `"m0"` fixes the measurement the move
  makes. The fifty-move and repetition rules end the game by measuring the
  board: `ending_measurement="random"` lets the engine draw that measurement, and a list
  fixes its outcomes, in the form a result returns as `ending_measurement`.
  `ending_measurement={"numbers": [...]}` draws it from your numbers, one in [0, 1)
  for each square it measures, a1 to h8: a square is found occupied when its number
  is below its probability of being occupied given the squares measured before it.
  Numbers past the last square are not used, so a run seeded with its own generator
  passes 64 fresh ones with every move and repeats exactly, its ending included.
  Without `ending_measurement`, such a move ends the game with the ending's `odds` and
  no `result`, which is what a search wants. `"random"` and numbers do nothing on a
  move that reaches no such ending, so an episode passes them on every move.
- `explorer.state()` is a `State`: `ply` (the position's ply from the
  starting FEN, the ply its next move gets; `max_ply` is a ply too), `side_to_move`, `ending`, `truncated` and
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
- `sdk.encode(move)` is the action index of a move string, so
  `sdk.encode("e2-e4")` names the index `decode` reads back.
- `sdk.action_count` is how many action indices there are;
  `sdk.observation_size` and `sdk.observation_planes` give an observation's
  length and planes, and `sdk.observation_labels` the labels of planes 0 to
  11, `P N B R Q K p n b r q k`.

A refused request raises `BridgeError`. Its `code` is one
of the spec's names: `bad_request`, `bad_start`, `game_over`, `illegal_move`,
`no_measurement`, `impossible_outcome`, `size_limit` or `internal`. `code` is
`None` when the failure is the client's own, such as a bridge that couldn't
start or has exited. `size_limit` means the engine can't play a legal move;
the loop above picks another move, and a fork of the explorer, or a new
explorer started from `explorer.state().position`, can play it. After `internal` the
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

The SDK paper specifies the planes, the action index and the bridge in full.

## License

This package is MIT. The engine it drives is not: it is licensed by the npm
package's `LICENSE.md` (the Quantum Native Engine License).
