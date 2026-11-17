# quantum-chess-sdk for Python

Quantum Chess environments for AI research. The games are played under
Quantum Chess Rules 1.0 and recorded in PGN 1.0.

This package is a thin client. It starts the Node Quantum Chess SDK
(`@quantum-native/quantum-chess-sdk` on npm) and talks to it over a pipe.
The quantum engine stays inside the npm package, under that package's
Engine License. Nothing here contains the engine, and nothing here
downloads it unless you ask.

## Install

You need Node.js 22 or later.

```sh
pip install quantum-chess-sdk
python -m quantum_chess_sdk install     # runs npm install into ~/.cache/quantum-chess-sdk
```

If you already have the SDK in a Node project, run Python from that project's
folder, or set `QC_SDK_DIR` to the folder holding its `node_modules`.

## Play

```python
import random
from quantum_chess_sdk import Bridge

with Bridge() as sdk:
    print(sdk.spec)          # rules version, PGN version, engine SHA-256: cite these
    env = sdk.env(ruleset="split merge", max_ply=300)
    while not env.state().done:
        action = random.choice(env.legal_actions())
        odds = env.chance(action)          # None, or the chance its measurement passes
        result = env.step(action)          # the engine draws the measurement
    print(env.state().result, env.state().reason)
    print(env.record(white="random", black="random"))
```

`legal_actions()` lists a promotion once for each piece, so a move picked
from it is always complete. A move is an action index or a move string such
as `"b1^a3c3"`.

A ruleset is named the way a record's `QCRuleset` tag names it: the switches
that are on, in the order `split merge phase share`. `""` is standard moves only. Under the
`phase` and `share` rulesets a move can carry riders that the action index
has no room for, so play those as move strings (`"b1^a3c3.s30"`).

`env.observe()` gives 21 planes of 64 float32s (`observe_numpy()` returns
them shaped `(21, 8, 8)` if numpy is installed). `env.pairs()` gives the
joint occupancy and relative phase of every pair of superposed squares,
which is what the board's rings draw. `undo()`, `clone()` and
`step(move, outcome="m1")` are there for search; fixing an outcome is a
simulator facility, which a game on quantum hardware doesn't have.

## The reference bot and records

`env.bot_move(depth, seed=None)` returns the reference bot's move in the
current position, at a search depth from 1 to 20, as a move string. It
doesn't change the environment. Asking it on each of the bot's turns, and
stepping the move it gives, plays the moves the bot plays in a match, so a
Python program can rate a bot against it. The npm package's README walks
through that.

`sdk.check_record(pgn)` returns `None` for a valid PGN record, or why it
isn't one. `sdk.read_record(pgn)` reads a valid record into its `start`,
`ruleset`, `moves` (each with its move string, action index and outcome)
and `ending`. Stepping each move with its outcome, the last with the
ending, replays the game.

A refused request raises `BridgeError`, whose `code` says why.

The SDK paper specifies the planes, the action index and the bridge in full.

## Licence

This package is MIT. The engine it drives is not: it is licensed by the npm
package's `LICENSE.md` (the Quantum Native Engine License).
