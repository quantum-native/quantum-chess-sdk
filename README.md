# Quantum Chess SDK

Build AI players and run experiments for [Quantum Chess](https://quantumchess.net). The SDK carries the game's own engine (legal moves, quantum state simulation, measurements), so a player only has to implement one method: pick a move.

This release implements **Quantum Chess Rules 1.0** and writes and reads **Quantum Chess PGN 1.0**, both published with DOIs (see [Learn Quantum Chess](#learn-quantum-chess)). `SDK_SPEC` names the rules version, the record format and the SHA-256 of the engine build it ships, so a result can say exactly what it ran on, and `checkReferenceGames` checks this build against the reference games published with the rules.

## Install

```bash
npm install @quantum-native/quantum-chess-sdk
```

No registry configuration is needed: the package and its engine are on the
public npm registry. If install fails with a **404 / "not found" from
`npm.pkg.github.com`**, your `.npmrc` is routing the `@quantum-native` scope to
GitHub Packages. Remove that line so the scope resolves to public npm:

```
# delete this if present in ~/.npmrc or ./.npmrc
@quantum-native:registry=https://npm.pkg.github.com
```

## Quick Start

```typescript
import type { QCPlayer, QCMoveChoice } from "@quantum-native/quantum-chess-sdk";

const myAI: QCPlayer = {
  name: "MyFirstAI",
  control: "ai",

  async chooseMove(view, explorer, clock) {
    // Pick the first legal move
    const move = view.legalMoves.standard[0];
    return { type: "standard", from: move.from, to: move.to };
  }
};

export default myAI;
```

That's a complete AI. The engine handles everything else: quantum physics, move validation, board state, measurements.

## What You Get

When your `chooseMove` is called, you receive:

- **`view.gameData`** -- current board: 64 pieces, 64 probabilities, ply count, castle flags, en passant
- **`view.legalMoves`** -- every legal move pre-computed, split into `standard`, `splits`, and `merges`
- **`view.sideToMove`** -- `"white"` or `"black"`
- **`explorer`** -- a sandboxed engine clone for lookahead (see below)
- **`clock`** -- time remaining in milliseconds (null if untimed)

You return one of:

```typescript
{ type: "standard", from: 12, to: 28 }              // e2-e4
{ type: "split", from: 1, targetA: 16, targetB: 18 } // knight splits
{ type: "merge", sourceA: 16, sourceB: 18, to: 1 }   // knight merges
```

Two optional riders exist for rulesets that allow them; the engine refuses a rider the active rules forbid:

- **`phaseDegrees`** -- a phase rotation of the moving piece, in whole degrees, taken modulo 360. Written `.p<degrees>` in a record, so `phaseDegrees: 90` is `.p90`. Needs `phase` in the ruleset.
- **`sharePercent`** -- on a split or merge, the share of the piece sent to the first target, a whole percent from 1 to 99. Written `.s<percent>`, so `sharePercent: 25` is `.s25`. Needs `share` in the ruleset unless it is 50, the standard split. A merge at a share undoes the split at that share.

A rider that isn't a whole number is an illegal move; nothing is rounded.

## Explorer (Lookahead)

The `explorer` lets you try moves without affecting the real game. Apply a move, evaluate, then undo to try the next one:

```typescript
async chooseMove(view, explorer, clock) {
  if (!explorer) return { type: "standard", from: view.legalMoves.standard[0].from, to: view.legalMoves.standard[0].to };

  let bestMove = view.legalMoves.standard[0];
  let bestScore = -Infinity;

  for (const move of view.legalMoves.standard) {
    const choice = { type: "standard" as const, from: move.from, to: move.to };
    const result = explorer.apply(choice);
    if (!result.success) continue;   // refused: nothing changed, nothing to undo

    const score = explorer.evaluate().score;
    if (score > bestScore) {
      bestScore = score;
      bestMove = move;
    }
    explorer.undo();                 // one undo for every successful apply
  }

  return { type: "standard", from: bestMove.from, to: bestMove.to };
}
```

### Explorer Methods

- **`apply(choice, opts?)`** -- try a move, returns `{ success, wasMeasurement, measurementPassed, measurementPassProbability }`. Every `success: true` result is paired with exactly one `undo()`; a `success: false` result changed nothing and must not be undone.
- **`undo()`** -- undo the last apply. The position comes back exactly, quantum state included, even after a measurement.
- **`fork(count?)`** -- independent explorers at the current position, for parallel search. Dispose each one you fork.
- **`sample(count)`** -- measure the whole board `count` times on copies, without touching this explorer.
- **`evaluate()`** -- material + probability score (positive = white advantage).
- **`view`** -- current game state at this node (pieces, probabilities, legal moves).

### Handling Measurements

Some moves measure, and the outcome is random. `measurementPassProbability` is read before the move runs, so a search can play each branch with `forceMeasurement` and weight them:

```typescript
const pass = explorer.apply(choice, { forceMeasurement: "m1" });
if (pass.success) {
  const passScore = explorer.evaluate().score;
  explorer.undo();

  const p = pass.measurementPassProbability ?? 1;
  if (pass.wasMeasurement && p < 1) {  // a certain pass has no fail branch
    explorer.apply(choice, { forceMeasurement: "m0" });
    const failScore = explorer.evaluate().score;
    explorer.undo();
    const expected = p * passScore + (1 - p) * failScore;
  }
}
```

`forceMeasurement` exists only inside the explorer. In a real game the engine draws every outcome with its Born probability, and nothing a player returns can change that.

## Standalone Engine (analysis / tools)

Most AIs only implement `chooseMove` and let the match runner own the engine.
To drive the engine yourself (a position explorer, analysis tool, or test
harness), use the one-call helpers. Paste the same `position` string the app
shows (FEN, setup moves, and history all supported):

```typescript
import { createPositionExplorer, toMoveChoice } from "@quantum-native/quantum-chess-sdk";

const explorer = await createPositionExplorer(
  "position fen 2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1 setup g8^f8h8 d8^d7g8",
);

const moves = explorer.view.legalMoves;                  // legal moves for the side to move
const result = explorer.apply(toMoveChoice(moves.standard[0])); // try a move; undo() to revert
const score = explorer.evaluate().score;
```

`view.legalMoves` entries carry engine metadata; `toMoveChoice()` turns one
into the `{ type, from, to }` shape `apply()` expects (it also handles split
and merge moves).

`createAnalysisEngine(position)` returns a bare `QCEngine` (for
`getView()` / `executeMove()`) the same way. Both accept a `position`/FEN
string or a `QChessPosition` object, and an optional `{ rules }` override
(defaults to `DEFAULT_RULES`).

> **`setup` moves** build quantum state (superposition/entanglement) *before*
> the game starts. They are not game moves. The FEN's active color decides
> whose turn it is, regardless of how many setup moves there are.

<details><summary>Manual construction (if you need full control)</summary>

```typescript
import {
  QCEngine, QuantumChessQuantumAdapterWasm, loadQCGameModule,
  createStackExplorer, DEFAULT_RULES, parsePositionString,
} from "@quantum-native/quantum-chess-sdk";

const mod = await loadQCGameModule();               // load the engine once
const engine = new QCEngine(new QuantumChessQuantumAdapterWasm(mod), {
  ...DEFAULT_RULES, allowMerge: false,              // override any rule field
});
engine.initializeFromPosition(
  parsePositionString("position fen 2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1")!,
);
const explorer = createStackExplorer(
  engine, engine.getGameData(), () => new QuantumChessQuantumAdapterWasm(mod),
);
```
</details>

## Records, Reproducibility and Conformance

### Where randomness lives

The SDK has no dice. The engine draws each measurement, and the record keeps the outcome on the move (`.m1` passed, `.m0` failed). The match also keeps the odds each measurement had (`measurementPassProbability`), which is what you need to tell skill from luck (see [Research](#research)). Replaying a record forces every recorded outcome, so a game replays to the same position every time. There is no seed to set: a game is reproducible from its record, not from a generator, which is also how it works when the measurements come from quantum hardware.

The code that builds a match can fix outcomes with `QCMatchConfig.forcedOutcome` (or `playMatch`'s `forcedOutcome` option), for example to replay a known line. Players never see it.

### Writing a game record

```typescript
import { createGameRunner, matchRecordPgn, DEFAULT_RULES, PureSDKAdapter, RandomPlayer } from "@quantum-native/quantum-chess-sdk";

const white = new PureSDKAdapter("SDK AI", { maxDepth: 2 });
const black = new RandomPlayer("Random");
const runner = await createGameRunner();
const result = await runner.playMatch(white, black, { maxPly: 200 });

const pgn = matchRecordPgn({ white, black, rules: DEFAULT_RULES }, result, {
  headers: { Event: "My experiment", Round: "1" },
});
```

The record is PGN 1.0: it carries `QCFormat`, `QCRules` and `QCRuleset` tags, every move with its measurement outcome, the measured ending when the game ended on one, and `FEN`/`QCSetup` when the game didn't start from the standard position. Pass the same rules and starting position the match ran with. A match the harness stopped (`max_ply`, `abort`) is recorded with result `*`.

`parsePgn` reads a record back and `checkGameRecord(game, adapter)` replays it, throwing `RecordRefusedError` if any move is illegal, any outcome impossible, or the result wrong.

### Checking this build against the rules

```typescript
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  SDK_SPEC, checkReferenceGames, loadQCGameModule, QuantumChessQuantumAdapterWasm,
} from "@quantum-native/quantum-chess-sdk";

const file = JSON.parse(readFileSync(createRequire(import.meta.url).resolve(
  `@quantum-native/quantum-chess-sdk/reference/qc-rules-${SDK_SPEC.rulesVersion}-reference-games.json`,
), "utf8"));

const mod = await loadQCGameModule();
const mismatches = checkReferenceGames(file, () => new QuantumChessQuantumAdapterWasm(mod));
console.log(SDK_SPEC, mismatches.length === 0 ? "conforms" : mismatches);
```

The reference games ship in the package. `checkReferenceGames` replays each one with its recorded outcomes and compares every position: pieces, probabilities (within `REFERENCE_PROBABILITY_TOLERANCE`, 1e-9), counters, castling, every legal move, and measured endings. It returns the first difference per game, or an empty list. The same file lets an independent engine check itself against the rules.

The package also ships the test vectors of the SDK specification, `reference/qc-sdk-1.0-test-vectors.json`, with a note on their layout beside them (`reference/qc-sdk-test-vectors.md`). They cover the action index, the observation planes, the legal moves and pairs of a set of positions, whole bridge sessions line by line, and the statistics. A reader who never saw this code wrote them from the specification, so they check the SDK against the text and let another implementation check itself the same way. `checkTestVectors(file, newQuantum)`, from the `/node` entry, runs them and returns every mismatch, or an empty list.

When you publish results, cite `SDK_SPEC` (the SDK release, rules version, PGN format, encoding and protocol versions, and engine SHA-256).

## Research

Everything in this section is for experiments: training, search, rating
and comparing players. The Node-only parts come from the `./node` entry,
so the main entry stays safe for browser bundles.

### A step-at-a-time environment

```typescript
import { QCEnv, encodeObservation, OBSERVATION_SIZE } from "@quantum-native/quantum-chess-sdk";

const env = await QCEnv.create({ maxPly: 300 });
while (true) {
  const legal = env.legalActions();                 // Int32Array of action indices
  const action = legal[Math.floor(Math.random() * legal.length)];
  const odds = env.chance(action);                  // null, or the exact chance it passes
  const step = env.step(action);                    // the engine draws the measurement
  if (step.terminated || step.truncated) break;
}
console.log(env.record({ white: "random", black: "random" }));
env.dispose();
```

`observe()` returns 21 planes of 64 float32s (`OBSERVATION_PLANES`,
`OBSERVATION_LABELS`); the action index covers every standard move, split,
merge and promotion in `ACTION_COUNT` slots, with `encodeAction` and
`decodeAction` to convert. A split to two empty squares is one move in
either order, and `legalActions()` lists it once, lower-numbered target
first. Both carry a version number
(`OBSERVATION_VERSION`, `ACTION_VERSION`), so a trained model can say what
it was trained on. `undo()` takes back any move, a measured ending
included, and `clone()` copies the environment for search. `reset()` and
`clone()` build the new game first and leave the old one untouched if that
fails.
`step(action, { outcome: "m1" })` fixes a measurement's outcome; that is a
simulator facility, which a game on quantum hardware doesn't have.

A player sees the same information through `view.pairs`: for each pair of
superposed squares, the joint occupancy (`p00`, `p01`, `p10`, `p11`) and
the relative phase. That is what the board's rings draw.

### The odds of every measurement

Each measured move in a match's history carries
`measurementPassProbability`, the exact chance its measurement had before
it was drawn. `measurementLuck(moves)` sums outcome less odds from White's
side. Its mean is zero whoever is playing, so it is a control variate:
`luckAdjustedElo(games, weight)` takes the measurement luck out of a score
with a weight you fixed beforehand (from `fitLuckWeight` on calibration
games). The adjusted mean score keeps the plain one's expectation. Its
interval is narrower only when the weight lies between 0 and twice the
best weight (Cov(S, L) / Var(L)); a weight far off can widen it.
`eloFromGames` and `eloFromPairs` give adjusted Wald intervals that keep
their width at a perfect or zero score, `sprt` is the generalized SPRT
over the outcomes' distribution, and `bradleyTerry` refuses a set of games
no finite rating fits unless you give it `priorDraws`.

### Many matches at once

```typescript
import { playMatchesInParallel } from "@quantum-native/quantum-chess-sdk/node";

const jobs = Array.from({ length: 100 }, (_, i) => ({
  white: i % 2 ? "mine" : "baseline",
  black: i % 2 ? "baseline" : "mine",
  options: { maxPly: 300 },
}));
const results = await playMatchesInParallel(jobs, {
  players: new URL("./players.js", import.meta.url),  // exports createPlayer(spec, color, job)
  workers: 4,
});
```

Each worker thread loads the engine once and plays its jobs in turn. Every
result carries the game's PGN 1.0 record (`played.pgn`).

### The reference bot

```typescript
import { createReferenceBot, REFERENCE_BOT_BUILD } from "@quantum-native/quantum-chess-sdk/node";

const bot = createReferenceBot({ depth: 4, seed: 1 });
// ... play it ...
bot.dispose();   // it runs its engine in a worker thread; dispose it or the process stays up
```

The reference bot is one pinned build of aqaqaq, the engine behind the
app's bots, at full strength with a fixed search depth and a fixed engine
seed. It takes a certain king capture without searching, and otherwise
plays the engine's move unless a one-ply king guard finds that move loses
the king with more than 99% odds, in which case it plays a safe
alternative. Nothing it does reads a clock: no pondering, every search runs
to its depth, and a search the thirty-minute safety cap cuts short is an
error. `REFERENCE_BOT_POLICY` states these settings, and the SDK paper
defines the guard. Given the same game it plays the same moves on any
machine, so a result against it can be reproduced from the game's record. `REFERENCE_BOT_BUILD` names the
build and the SHA-256 of its files, and the bot refuses to start on any
other build. The engine binary ships in `ai/`.

Its measured strength at depths 1 to 4 is in `REFERENCE_BOT_STRENGTH`. The 600 games behind those
ratings, and the scripts for every measurement the SDK paper reports, are in
[`research/`](research/README.md) in this repository. The npm package doesn't ship that folder.

### From Python

The `quantum-chess-sdk` Python package drives this package over a pipe
(`npx quantum-chess-sdk-bridge`, a JSON-lines protocol). It contains no
engine. See `python/README.md`.

## Playing Against Your AI

The easiest way to test your AI: write a `.js` file and upload it in the game.

### 1. Write your AI file

Create `my-ai.js`:

```javascript
export default {
  name: "My First AI",
  control: "ai",

  async chooseMove(view, explorer, clock) {
    // Pick a random legal move
    const moves = view.legalMoves.standard;
    const pick = moves[Math.floor(Math.random() * moves.length)];
    return { type: "standard", from: pick.from, to: pick.to };
  }
};
```

### 2. Load it in the game

1. Go to **VS AI** in Quantum Chess
2. Select **Custom AI** as the engine
3. Click **Upload File** and choose your `.js` file
4. Click **Start Game**

Your AI plays as the opponent. Edit the file and re-upload to iterate.

## Other Hosting Options

### JavaScript Module (URL)

Host your AI file and load it by URL:

```typescript
import { loadCustomAI } from "@quantum-native/quantum-chess-sdk";
const ai = await loadCustomAI({ type: "module", url: "/my-ai.js" });
```

### HTTP Server (any language)

Your server receives `POST /move` with `{ view, clock }` and returns a `QCMoveChoice`.

```python
from flask import Flask, request, jsonify
import random

app = Flask(__name__)

@app.route("/move", methods=["POST"])
def choose_move():
    data = request.json
    moves = data["view"]["legalMoves"]["standard"]
    pick = random.choice(moves)
    return jsonify({"type": "standard", "from": pick["from"], "to": pick["to"]})

app.run(port=8080)
```

Load in the game:

```typescript
import { loadCustomAI } from "@quantum-native/quantum-chess-sdk";
const ai = await loadCustomAI({ type: "http", url: "http://localhost:8080/move", name: "MyPythonAI" });
```

### Web Worker

For heavy computation without blocking the UI:

```typescript
// worker.js
self.onmessage = (e) => {
  const { type, view, clock } = e.data;
  if (type === "chooseMove") {
    const move = view.legalMoves.standard[0];
    self.postMessage({ type: "standard", from: move.from, to: move.to });
  }
};
```

**Message format:**

- Main thread sends: `{ type: "chooseMove", view: QCEngineView, clock: QCClock | null }`
- Worker responds with: `QCMoveChoice` via `postMessage` (e.g. `{ type: "standard", from, to }`)

### WebSocket

For persistent connections and pondering:

```typescript
const ai = await loadCustomAI({ type: "websocket", url: "ws://localhost:8081", name: "MyWSAI" });
```

**Message format:**

- Client sends: `{ type: "chooseMove", requestId: number, view: QCEngineView, clock: QCClock | null }`
- Server responds: `{ requestId: number, ...QCMoveChoice }`

The `requestId` ties the response to the request. Include the full `QCMoveChoice` fields in the response object alongside `requestId`.

## Learn Quantum Chess

New to Quantum Chess? Learn the rules and strategy at [chess.quantumnative.io](https://chess.quantumnative.io). Join the community on [Discord](https://quantumnative.io/discord).

The full rules are published as a technical note, [Quantum Chess rules](https://doi.org/10.5281/zenodo.24017571), with reference games you can check an engine against. The format for recording a game is published as [Quantum Chess PGN](https://doi.org/10.5281/zenodo.24019397).

## License

Three licenses cover this package. [LICENSE.md](LICENSE.md) has the full text.

| What | License |
|---|---|
| The engines, every `.wasm` file | Quantum Native Engine License 2.0 |
| Reference games and test vectors, in `reference/` | CC BY 4.0 |
| SDK code and everything else | MIT |

The engines are built from closed source. You may use them, copy them and share them unmodified, free of charge, for any purpose, within three limits:

1. **No competing products.** Nothing you offer to others may use the engines to let people play Quantum Chess or any other game, or to stand in for a Quantum Native product, Quantum Forge included.
2. **No reverse engineering.** Running the engines and studying what goes in and what comes out is fine.
3. **No changes** to the engine files.

Building, training, running and sharing AI players, bots and analysis tools is what the SDK is for. What you make and learn with it is yours to publish. For anything the limits rule out, write to licensing@quantumnative.io.

The engines include open-source code, listed with its licenses in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Trademarks

QUANTUM CHESS® is a registered trademark of Christopher Cantwell (U.S. Reg. No. 5,242,360), used under license by Quantum Realm Games LLC. Quantum Native and Quantum Forge are trademarks of Quantum Realm Games LLC, doing business as Quantum Native. The licenses in this package grant no right to these names or logos, to the official app and its services (ranked play, tournaments, puzzles, multiplayer), or to official content. You may use the names to say accurately what your work uses or is about. Branding a product, service, event or tournament with them requires a license from licensing@quantumnative.io.
