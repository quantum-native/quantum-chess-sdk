# quantum-chess-sdk for Python

Quantum Chess environments for AI research. The games are played under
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
    with sdk.env(ruleset="split merge", max_ply=300) as env:
        while True:
            action = random.choice(env.legal_actions())
            try:
                step = env.step(action)    # the engine draws the measurement
            except BridgeError as refusal:
                if refusal.code != "size_limit":
                    raise
                break                      # the engine can't play this legal move
            if step.terminated or step.truncated:
                break
        state = env.state()
        print(state.result, state.reason)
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

## Env

- `env.close()` closes the game, and `with sdk.env() as env:` does it for you.
  Close a clone when you are done with it: it holds memory in the SDK until
  then. An Env that is garbage-collected unclosed is closed for you.
- `env.reset()` starts over from the env's start, or from a position string:
  `env.reset(start)`. It returns the new state.
- `env.step(move, outcome=None, ending=None)` plays a move. `outcome="m1"`
  or `"m0"` fixes the measurement the move makes. `ending=` fixes the
  outcomes of an ending by measurement, in the form a step returns as
  `ending_measurement`. A step returns a `StepResult`; its probability and
  `reward` are floats.
- `env.chance(move)` is the chance the move's measurement passes, or `None`.
- `env.decode(action)` is the move an action index names, as a dict.
  `env.observation_labels` are the labels of observation planes 0 to 11,
  `P N B R Q K p n b r q k`.
- A move is an action index (an `int`, or a numpy integer) or a move string.

A refused request raises `BridgeError`. Its `code` is one of the spec's
names: `bad_request`, `unknown_op`, `unknown_env`, `bad_ruleset`,
`bad_move`, `bad_start`, `game_over`, `illegal_move`, `no_measurement`,
`impossible_outcome`, `size_limit` or `internal`. `code` is `None` when the
failure is the client's own, such as a bridge that couldn't start or has exited.
`size_limit` means the engine can't play a legal move; the loop above stops
there, and a clone of the env, or a new env started from `env.state().position`,
can play it. After `internal` the session may no longer be usable: start a
new `Bridge`.

One `Bridge` answers one request at a time, so parallel self-play uses one
`Bridge` per process. If a call is interrupted (Ctrl-C), the next call goes on
as normal. A call cut off while its request was being sent leaves the Bridge
broken, and every call after it raises `BridgeError`.

## Records

`sdk.check_record(pgn)` returns `None` for a valid PGN record, or why it
isn't one. `sdk.read_record(pgn)` reads a valid record into its `start`,
`ruleset`, `moves` (each with its move string, action index and outcome)
and `ending`. Stepping each move with its outcome, the last with the
ending, replays the game.

The SDK paper specifies the planes, the action index and the bridge in full.

## Licence

This package is MIT. The engine it drives is not: it is licensed by the npm
package's `LICENSE.md` (the Quantum Native Engine License).
