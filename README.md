# Quantum Chess SDK

Build bots and run experiments for [Quantum Chess](https://quantumchess.net). The SDK carries the game's own engine: legal moves, the board's quantum state, and measurements. A bot implements one method, which picks a move.

This release implements **Quantum Chess Rules 1.0** and writes and reads **Quantum Chess PGN 1.0**, both published with DOIs (see [Learn Quantum Chess](#learn-quantum-chess)). The SDK itself is specified in *Quantum Chess SDK, version 1.0*, which this README calls the specification. `SDK_SPEC` names the versions this build implements and the SHA-256 of the engine it ships, so a result can say exactly what it ran on.

- [Install](#install)
- [The game in brief](#the-game-in-brief)
- [A first bot](#a-first-bot)
- [Looking ahead with the explorer](#looking-ahead-with-the-explorer)
- [Playing matches](#playing-matches)
- [Rating a bot against the reference bot](#rating-a-bot-against-the-reference-bot)
- [The environment](#the-environment)
- [Python and the bridge](#python-and-the-bridge)
- [Statistics](#statistics)
- [Records, randomness and conformance](#records-randomness-and-conformance)
- [Driving the engine yourself](#driving-the-engine-yourself)
- [Playing your bot in the game](#playing-your-bot-in-the-game)
- [Reference](#reference)

## Install

```bash
npm install @quantum-native/quantum-chess-sdk
```

The SDK needs Node.js 22 or later. The package and its engine are on the public npm registry. If install fails with a **404 / "not found" from `npm.pkg.github.com`**, your `.npmrc` routes the `@quantum-native` scope to GitHub Packages. Remove that line so the scope resolves to public npm:

```
# delete this if present in ~/.npmrc or ./.npmrc
@quantum-native:registry=https://npm.pkg.github.com
```

The package has three entries:

| Entry | What it holds |
|---|---|
| `@quantum-native/quantum-chess-sdk` | players, the explorer, matches, the environment, encodings, records, statistics. Safe for browser bundles. |
| `@quantum-native/quantum-chess-sdk/node` | Node only: the reference bot, matches across worker threads, the bridge, the test-vector check. |
| `@quantum-native/quantum-chess-sdk/reference/*` | the rules' reference games and the specification's test vectors, as JSON. |

For Python, see [Python and the bridge](#python-and-the-bridge).

## The game in brief

Each square holds a piece label (`P`, `n`, `Q` and so on, or `.` for none) and a probability from 0 to 1, the chance a measurement finds it occupied. A knight at 0.5 is in superposition: it may or may not be there.

There are three kinds of move:

1. **Standard**: the moves of chess, castling, en passant and promotion included.
2. **Split**: a piece goes to two squares at once, in superposition.
3. **Merge**: a piece on two squares comes back to one.

A move **measures** when it could otherwise put two different pieces on one square. A capture is the common case: it measures whether the capturing piece is on its square and, for a slide, whether its path is clear. The measurement **passes**, or the move **fails**: it doesn't happen, and the turn passes. The chance it passes is the move's **pass probability**, and the engine draws the outcome with it. A record writes the outcome on the move, `.m1` for a pass and `.m0` for a fail.

There is no check and no checkmate. A side with no king on the board has lost. The fifty-move and repetition rules end the game by measuring every square in superposition, and the kings that remain decide the result.

Squares are numbered a1 = 0, b1 = 1, ..., h1 = 7, a2 = 8, ..., h8 = 63.

A **ruleset** says which kinds of move a game allows. It is named as a record's `QCRuleset` tag names it: the words `split`, `merge`, `phase` and `share` that apply, in that order. `"split merge"` is standard play, and `""` is standard moves alone.

## A first bot

```typescript
import type { QCPlayer } from "@quantum-native/quantum-chess-sdk";

const myBot: QCPlayer = {
  name: "my-first-bot",
  control: "ai",

  async chooseMove(view, explorer, clock) {
    // Pick a random legal move.
    const moves = view.legalMoves.choices;
    return moves[Math.floor(Math.random() * moves.length)];
  },
};

export default myBot;
```

That is a complete bot. A **player** is an object with a `name`, a `control` and `chooseMove`. A bot is a player whose `control` is `"ai"`.

`chooseMove` receives:

- **`view`**, the position as a player sees it:
  - `view.gameData.board`: 64 `pieces`, 64 `probabilities`, `ply`, `castleFlags`, `enPassantSquare` and `fiftyCount`;
  - `view.gameData.position`: the game itself, `{ startingFen, setupMoves?, history }`;
  - `view.legalMoves`: the legal moves as three lists of entries (`standard`, `splits`, `merges`), their `count`, and `choices`;
  - `view.sideToMove` (`"white"` or `"black"`), `view.moveHistory`, `view.ruleset`, and `view.pairs`, the square pairs (see [Reference](#reference)).
- **`explorer`**, a copy of the game for looking ahead (see [the next section](#looking-ahead-with-the-explorer)). A match gives one to a bot and passes `null` to any other player.
- **`clock`**: `{ remainingMs, incrementMs, opponentRemainingMs }`, or `null` in a match without a time control.

### The move a bot returns

`view.legalMoves.choices` holds every legal move as a move object, ready to return. A promotion is listed once for each piece the pawn can become, so `choices` has more entries than `count` when a pawn can promote. Pick from it.

A move object is one of:

```typescript
{ type: "standard", from: 12, to: 28 }                 // e2-e4
{ type: "standard", from: 52, to: 60, promotion: "q" } // e7-e8, promoting to a queen
{ type: "split", from: 1, targetA: 16, targetB: 18 }   // the b1 knight to a3 and c3
{ type: "merge", sourceA: 16, sourceB: 18, to: 1 }     // its two parts back to b1
```

A move the view's legal moves don't hold is an **illegal move**, and the bot loses the match. A promotion without its piece is one. If you build a move from a `legalMoves.standard` entry yourself, give a promotion one of the entry's `promotionChoices`, or use `toMoveChoice(entry, piece)`, which throws when a promotion has no piece.

Two optional **riders** exist for rulesets that allow them. The engine refuses a rider the ruleset forbids, and a rider that isn't a whole number. Nothing is rounded.

- **`phaseDegrees`**: a phase rotation of the moving piece, in whole degrees, taken modulo 360. Written `.p<degrees>` in a record, so `phaseDegrees: 90` is `.p90`. Needs `phase` in the ruleset.
- **`sharePercent`**: on a split or merge, the share of the piece sent to the first target, a whole percent from 1 to 99. Written `.s<percent>`, so `sharePercent: 25` is `.s25`. Needs `share` in the ruleset unless it is 50, the standard split. A merge at a share undoes the split at that share.

`choices` holds no riders. A move with a rider is one you build.

## Looking ahead with the explorer

The explorer is a copy of the game. `apply` plays a move on it and `undo` takes the move back, so a search tries each move in turn:

```typescript
import type { QCPlayer } from "@quantum-native/quantum-chess-sdk";

export const greedy: QCPlayer = {
  name: "greedy",
  control: "ai",

  async chooseMove(view, explorer) {
    const moves = view.legalMoves.choices;
    if (!explorer) return moves[0];
    const sign = view.sideToMove === "white" ? 1 : -1;   // evaluate() scores from White's side

    let best = moves[0];
    let bestScore = -Infinity;
    for (const move of moves) {
      if (!explorer.apply(move).success) continue;   // refused: nothing changed, nothing to undo
      const score = sign * explorer.evaluate().score;
      explorer.undo();                               // one undo for every successful apply
      if (score > bestScore) {
        bestScore = score;
        best = move;
      }
    }
    return best;
  },
};
```

To search deeper, take the next moves from `explorer.view.legalMoves.choices`, the legal moves at the explorer's position.

- **`apply(move, { outcome? })`** plays a move and returns `{ success, refusal?, wasMeasurement, measurementPassed?, measurementPassProbability?, ending? }`. A refused move changes nothing, and `refusal` says why: `game_over`, `illegal_move`, `no_measurement`, `impossible_outcome` or `size_limit`.
- **`chance(move)`** gives `{ pass }`, the move's pass probability at the explorer's position, or `null` when the move doesn't measure. It changes nothing.
- **`undo()`** takes back the last applied move and returns `true`, or returns `false` at the position the explorer was made at. The position comes back exactly, quantum state included.
- **`evaluate()`** returns `{ score, materialBalance, ending }`. `score` is material weighted by probability, from White's side. At an ending it is 10000 times White's chance of winning less Black's.
- **`ending`** is `null` while the game goes on. Once a move has ended it, `ending` gives the reason and `odds: { white_win, black_win, draw }`, and `apply` refuses every move. For a fifty-move or repetition ending the odds cover every result its measurement can give.
- **`view`** is the position at this node, and **`depth`** counts the moves applied and not undone.
- **`fork(count = 2)`** returns that many independent explorers at this node, for a parallel search. Call `dispose()` on each one you fork. The match disposes the explorer it hands you.
- **`sample(count)`** measures every square in superposition on `count` copies, following the joint distribution, and returns the boards, each with `weight` 1/count. The explorer doesn't change.

### Measurements in a search

Without `outcome`, `apply` draws a measuring move's outcome at random. A search that treats the measurement as a chance node plays both outcomes and weighs them by the pass probability:

```typescript
import type { QCExplorer, QCMoveChoice } from "@quantum-native/quantum-chess-sdk";

/** The move's score averaged over its outcomes, or null when the explorer refuses it. */
export function expectedScore(explorer: QCExplorer, move: QCMoveChoice): number | null {
  const chance = explorer.chance(move);   // null when the move doesn't measure
  const branches = chance === null
    ? [{ outcome: undefined, weight: 1 }]
    : [{ outcome: "m1" as const, weight: chance.pass }, { outcome: "m0" as const, weight: 1 - chance.pass }];
  let score = 0;
  for (const { outcome, weight } of branches) {
    if (weight === 0) continue;   // an outcome this position can't give
    if (!explorer.apply(move, { outcome }).success) return null;
    score += weight * explorer.evaluate().score;
    explorer.undo();
  }
  return score;
}
```

Fixing an outcome exists only in the explorer and the environment. In a match the engine draws every outcome, and nothing a player returns can change that.

## Playing matches

A **match** is one game between two players. `createGameRunner` loads the engine once, and its `playMatch(white, black, options)` plays a match:

```typescript
import { createGameRunner, RandomPlayer } from "@quantum-native/quantum-chess-sdk";
import { myBot } from "./my-bot.js";

const runner = await createGameRunner();
const result = await runner.playMatch(myBot, new RandomPlayer("random"), {
  maxPly: 300,
  record: { headers: { Event: "My experiment", Round: "1" } },
});
console.log(result.result, result.reason, result.totalPly);
console.log(result.pgn);
runner.dispose();
```

Every option is optional:

| Option | Meaning |
|---|---|
| `ruleset` | the ruleset by name. Default `"split merge"`. A name that isn't one throws. |
| `start` | a position string (a FEN alone is one) or a `QChessPosition`, with setup moves and a history to replay. Default the usual start. |
| `maxPly` | plies the match plays before it stops with the reason `max_ply`. Default 500. The start's history doesn't count. |
| `timeControl` | `{ initialSeconds, incrementSeconds }`. Without it the clock is `null`. |
| `onEvent` | called for each move, measurement, clock update and the end. |
| `record` | `{ headers?, release? }`: tags for the record, such as `Event` and `Round`. |
| `forcedOutcome` | `(move, ply) => "m1" \| "m0" \| null`, which fixes measurement outcomes, as when replaying a known line. The players never see it. |
| `signal` | an `AbortSignal` that stops the match with the reason `abort`. |

A start that doesn't read, or whose moves don't replay, is refused with a `QCRefusalError` whose code is `bad_start`.

`playMatch` resolves to the match's result:

- `result`: `"white_win"`, `"black_win"`, `"draw"`, or `null` for a match that stopped with no result;
- `reason`: why it ended (below);
- `totalPly`: the board's ply at the end, counted from the starting FEN;
- `moveHistory`: one record per move, the start's history first, with each measuring move's pass probability for the moves the match played;
- `endingMeasurement`: for an ending by measurement, the outcome of each square it measured;
- `pgn`: the game as a PGN 1.0 record;
- `moveMeta`: what each player said about its moves (a move object's optional `meta`), one entry per move the match played.

| `reason` | When | `result` |
|---|---|---|
| `king_capture`, `measurement`, `annihilation`, `no_legal_move`, `fifty_move`, `repetition` | the rules ended the game (see [The environment](#the-environment)) | by the rules |
| `illegal_move` | a player returned a move that isn't legal | the other side wins |
| `player_exception` | a player threw while choosing | the other side wins |
| `timeout` | a player ran out of time | the other side wins |
| `max_ply` | the match reached its ply limit | `null`, and the record's result is `*` |
| `abort` | the caller stopped the match, or the engine failed or refused moves until the match gave up | `null`, and the record's result is `*` |

An experiment counts an aborted match as a failed game. The engine can refuse a legal move whose quantum state would be too large to simulate (the specification's move size limit). The same player then chooses again, and after a bot's third refused move in a row the match stops with `abort`.

### Opponents

- `RandomPlayer(name)` plays a random legal move.
- `PureSDKAdapter(name, { maxDepth, maxTimeMs })` is a simple search bot written in TypeScript: alpha-beta over the explorer, averaging measuring moves over their outcomes. It stops at a time limit, so its moves depend on the machine.
- The **reference bot**, below, is the opponent a published result is compared against.

### The reference bot

```typescript
import { createReferenceBot, REFERENCE_BOT_BUILD } from "@quantum-native/quantum-chess-sdk/node";

const bot = createReferenceBot({ depth: 2, seed: 1 });
// ... play it ...
bot.dispose();   // it runs its engine in a worker thread; the process stays up until you dispose it
```

The reference bot is one pinned build of aqaqaq, the engine behind the game's own bots, at full strength with a fixed search depth (1 to 20) and a search seed (default 1). It takes a certain king capture without searching. Otherwise it plays the engine's move, unless a one-move king guard finds that the move loses the king with odds above 99%, and then it plays a safe alternative. It doesn't read the clock or think between moves. Every search runs to its depth, and a search that hits the thirty-minute safety cap is the bot's error. Given the same game, it plays the same moves on any machine, so a result against it can be reproduced from the game's record. The seed breaks the engine's ties and has no say in the measurements.

`REFERENCE_BOT_BUILD` names the build and the SHA-256 of its two files, and the bot refuses to start on any other files. The engine ships in `ai/`. `REFERENCE_BOT_POLICY` states the settings, and the specification defines the guard. `REFERENCE_BOT_STRENGTH` holds the measured strength at depths 1 to 4 (`REFERENCE_BOT_DEPTHS`): Elo 0, -5, 43 and 73 from 600 games, with intervals wide enough that depths 1 to 3 overlap. The games, and the scripts behind every measurement the specification reports, are in [`research/`](research/README.md) in this repository. The npm package doesn't ship that folder.

### Many matches at once

```typescript
import { playMatchesInParallel } from "@quantum-native/quantum-chess-sdk/node";

const jobs = Array.from({ length: 100 }, (_, i) => ({
  white: i % 2 ? "mine" : "reference",
  black: i % 2 ? "reference" : "mine",
  options: { maxPly: 300 },
}));
const results = await playMatchesInParallel(jobs, {
  players: new URL("./players.js", import.meta.url),
  workers: 4,
});
```

A player object can't pass between threads, so each worker thread builds its players from a module you name. The module exports `createPlayer(spec, color, job)`, which turns a job's `white` or `black` string into a player:

```javascript
// players.js
import { createReferenceBot } from "@quantum-native/quantum-chess-sdk/node";
import { myBot } from "./my-bot.js";

export function createPlayer(spec) {
  return spec === "mine" ? myBot : createReferenceBot({ depth: 1 });
}
```

Node loads that module in the worker without your TypeScript loader, so give it JavaScript, such as your build's output. Each worker loads the engine once and plays its jobs in turn. Each result has `played`, the match's result with its `pgn`, or `error` when the worker couldn't play it. A job's options are those of `playMatch` without the functions, and fixed outcomes go in `forcedOutcomes`, by ply.

## Rating a bot against the reference bot

This section takes a bot to a rating against the reference bot that another researcher can reproduce. The specification's sections "The reference bot" and "Reporting a result" set the method:

1. **Openings.** Play from the 50 openings of the reference bot's strength run, `research/reference-bot/openings.json` in this repository. Each is 8 plies from the usual start, none of them a measuring move. The reference bot is deterministic, so two games from the same position repeat until a measurement differs. The openings make the games differ.
2. **Seats.** Play each opening twice, once from each side. The two games are a **seat-swapped pair**, the unit `eloFromMatches` rates.
3. **Seeds and limit.** Give the reference bot a new search seed in each game. Stop each game 300 plies after its opening. `eloFromMatches` counts a game the limit stopped as a draw.
4. **Report** the SDK's versions (`SDK_SPEC`), the reference bot's build, depth and seeds, the openings, the ply limit and how a stopped game counts, and the paired Elo with its interval. Publish the games' records, so anyone can replay them.

The program below does this at depth 1 from 10 openings, 20 games. [`examples/rate-an-agent.ts`](examples/rate-an-agent.ts) is the same program, ready to run from a clone of this repository with `npx tsx examples/rate-an-agent.ts`. From an npm install, fetch the openings first:

```bash
curl -O https://raw.githubusercontent.com/quantum-native/quantum-chess-sdk/main/research/reference-bot/openings.json
```

```typescript
import { readFileSync, writeFileSync } from "node:fs";
import { SDK_SPEC, createGameRunner, eloFromMatches, type PlayedMatch } from "@quantum-native/quantum-chess-sdk";
import { REFERENCE_BOT_BUILD, createReferenceBot } from "@quantum-native/quantum-chess-sdk/node";
import { myBot } from "./my-bot.js";

const DEPTH = 1;
const OPENINGS = 10;   // the strength run used all 50
const PLY_LIMIT = 300;
const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const { openings } = JSON.parse(readFileSync("openings.json", "utf8")) as { openings: { moves: string[] }[] };

const runner = await createGameRunner();
const matches: PlayedMatch[] = [];
let seed = 0;
let aborted = 0;
for (const opening of openings.slice(0, OPENINGS)) {
  for (const myBotIsWhite of [true, false]) {
    const reference = createReferenceBot({ depth: DEPTH, seed: ++seed });
    try {
      const match = await runner.playMatch(myBotIsWhite ? myBot : reference, myBotIsWhite ? reference : myBot, {
        start: `position fen ${START} moves ${opening.moves.join(" ")}`,
        maxPly: PLY_LIMIT,
      });
      if (match.reason === "abort") aborted++;   // a failed game, which eloFromMatches refuses
      else matches.push(match);
    } finally {
      reference.dispose();
    }
  }
}
runner.dispose();

const { counts, paired } = eloFromMatches(matches, myBot.name);
writeFileSync("games.pgn", matches.map((m) => m.pgn.trim()).join("\n\n") + "\n");
console.log({
  spec: SDK_SPEC,
  opponent: `reference bot ${REFERENCE_BOT_BUILD.build}, depth ${DEPTH}, search seeds 1 to ${seed}, one per game`,
  openings: `the first ${OPENINGS} of openings.json, each from both sides`,
  plyLimit: `${PLY_LIMIT} plies after the opening; a game it stopped counts as a draw`,
  ...counts,
  aborted,
  score: paired!.score,
  elo: `${paired!.elo.toFixed(0)} (95%: ${paired!.eloLow.toFixed(0)} to ${paired!.eloHigh.toFixed(0)}), over ${paired!.games / 2} seat-swapped pairs`,
});
```

With the greedy bot of [Looking ahead](#looking-ahead-with-the-explorer) as `myBot`, it takes about eight seconds and prints `SDK_SPEC` and the settings, then:

```
  wins: 0,
  draws: 0,
  losses: 20,
  aborted: 0,
  score: 0,
  elo: '-Infinity (95%: -Infinity to -130), over 10 seat-swapped pairs'
```

A score of 0 has an Elo of minus infinity, and the interval's upper end is what the games show. More openings narrow the interval. Against more than one depth, rate each match on its own, as the specification's table of the strength run does, and use `bradleyTerry` to fit one rating per player to the pool.

`eloFromMatches` also gives `plain`, the Elo from the games one by one, and, given a `luckWeight` fitted on other games, `luckAdjusted` (see [Statistics](#statistics)). For hundreds of games, use `playMatchesInParallel` with a player spec that carries the seed, as `research/reference-bot/measure.ts` does, and pass each result's `played` to `eloFromMatches`.

### The same from Python

The bridge's `bot.move` gives the reference bot's move in an environment. A game that asks it on each of the reference bot's turns gets the moves the bot plays in a match. This program plays a random bot against depth 1 and writes the games and the pair scores:

```python
import json
import random
from quantum_chess_sdk import Bridge

START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
DEPTH, OPENINGS, PLY_LIMIT = 1, 10, 300
openings = json.load(open("openings.json"))["openings"][:OPENINGS]
rng = random.Random(1)

pairs, records, seed = [], [], 0
with Bridge() as sdk:
    for opening in openings:
        pair = 0.0
        for my_bot_is_white in (True, False):
            seed += 1
            env = sdk.env(start=f"position fen {START} moves {' '.join(opening['moves'])}", max_ply=PLY_LIMIT)
            while not env.state().done:
                if (env.state().side_to_move == "white") != my_bot_is_white:
                    env.step(env.bot_move(DEPTH, seed))          # the reference bot
                else:
                    env.step(rng.choice(env.legal_actions()))    # your bot
            white_score = {"white_win": 1.0, "black_win": 0.0}.get(env.state().result, 0.5)  # stopped: a draw
            pair += white_score if my_bot_is_white else 1 - white_score
            names = ("my-bot", "reference") if my_bot_is_white else ("reference", "my-bot")
            records.append(env.record(white=names[0], black=names[1]))
            env.close()
        pairs.append(pair)

open("games.pgn", "w").write("\n\n".join(r.strip() for r in records) + "\n")
json.dump(pairs, open("pairs.json", "w"))
```

The statistics are in the npm package, so rate the pairs there, from a folder where it is installed:

```bash
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { eloFromPairs, pairCounts } from "@quantum-native/quantum-chess-sdk";
console.log(eloFromPairs(pairCounts(JSON.parse(readFileSync("pairs.json", "utf8")))));'
```

## The environment

`QCEnv` is a game stepped one move at a time, for reinforcement learning and search. A move is an action index or a move object.

```typescript
import { QCEnv } from "@quantum-native/quantum-chess-sdk";

const env = await QCEnv.create({ ruleset: "split merge", maxPly: 300 });
while (!env.done) {
  const legal = env.legalActions();                  // Int32Array of action indices, ascending
  const action = legal[Math.floor(Math.random() * legal.length)];
  const odds = env.chance(action);                   // null, or { pass } for a measuring move
  const step = env.step(action);                     // the engine draws the measurement
}
console.log(env.result, env.reason, env.pliesPlayed);
console.log(env.record({ white: "random", black: "random" }));
env.dispose();
```

- `QCEnv.create({ ruleset?, start?, maxPly? })` starts from the usual start or from `start`, a position string or a `QChessPosition`.
- `step(move, { outcome?, ending? })` plays a move. `outcome` (`"m1"` or `"m0"`) fixes its measurement. `ending` fixes the outcomes of an ending by measurement the step reaches, in the form the step returns as `endingMeasurement`. The result has the move's record (`move`), `terminated` (the rules ended the game), `truncated` (the ply limit cut it off), `result`, `reason`, `reward` (+1 to the side that moved when it won, -1 when it lost, 0 otherwise) and `endingMeasurement`.
- `chance(move)` gives the pass probability. `undo()` takes back the last move played in the environment, an ending by measurement included. `clone()` copies it for search, and `reset(start?)` starts over.
- `view` is the view a player gets, `observe()` the observation planes, `position()` the game so far, and `record({ white?, black? })` its PGN record. `pliesPlayed`, `sideToMove`, `done`, `result` and `reason` give the game's state.
- `QCEnv.fromRecord(pgn)` reads a record and resolves to `{ env, moves, ending }`: an environment at the record's start under its ruleset, each move with its `choice`, `action` and `outcome`, and the outcomes of its ending by measurement. Stepping the moves with their outcomes, the last with `ending`, replays the record.

A game ends by **termination**, an ending the rules call, or by **truncation** at `maxPly`:

| `reason` | When | Result |
|---|---|---|
| `king_capture` | the last move took a king | the side with a king wins |
| `measurement` | a measurement left one side with no king | the side with a king wins |
| `annihilation` | neither side has a king | draw |
| `fifty_move`, `repetition` | the fifty-move counter reached 100, or a position occurred three times, and the game ended by measurement | by the kings that remain |
| `no_legal_move` | the side to move has no legal move | draw |
| `max_ply` | the ply limit was reached | none, and the record's result is `*` |

A refused call throws a `QCRefusalError` and leaves the game as it was. Its `code` is `game_over`, `illegal_move`, `no_measurement` (an outcome for a move that doesn't measure), `impossible_outcome` (an outcome whose probability is 0), `size_limit` (the engine can't simulate this legal move), or `bad_start` (a start that doesn't read or replay).

**Observations.** `observe()` returns 21 planes of 64 float32s (`OBSERVATION_PLANES`, `OBSERVATION_SIZE`, `OBSERVATION_LABELS`), and `encodeObservation(gameData)` makes them from any view's `gameData`. The planes hold the labels and each square's own probability. The correlations are in `view.pairs`: for each pair of squares in superposition, the joint occupancy (`p00`, `p01`, `p10`, `p11`) and the relative phase. That is what the board's rings draw.

**Actions.** The action index covers every standard move, promotion, split and merge in `ACTION_COUNT` slots. `encodeAction` and `decodeAction` convert, and `legalActionIndices(view.legalMoves)` lists a view's legal moves. A promotion has one index for each piece. A split to two empty squares is one move in either order, and the list holds it once, lower-numbered target first. The index holds no riders. Both encodings carry a version (`OBSERVATION_VERSION`, `ACTION_VERSION`), so a trained model can say what it was trained on. The specification defines them in full.

## Python and the bridge

The bridge is the command `quantum-chess-sdk-bridge`, which drives the environment over a pipe: one JSON request per line in, one reply per line out. It speaks protocol version 1, which the specification's section "The bridge" defines, so any language can drive it. The `quantum-chess-sdk` Python package is its client, and contains no engine.

```bash
pip install quantum-chess-sdk
python -m quantum_chess_sdk install   # runs npm install into ~/.cache/quantum-chess-sdk
```

If you already have the npm package in a Node project, run Python from that project's folder, or set `QC_SDK_DIR` to the folder that holds its `node_modules`.

```python
import random
from quantum_chess_sdk import Bridge

with Bridge() as sdk:
    print(sdk.spec)                          # the versions to cite
    env = sdk.env(ruleset="split merge", max_ply=300)
    while not env.state().done:
        action = random.choice(env.legal_actions())
        odds = env.chance(action)            # None, or the chance its measurement passes
        step = env.step(action)              # the engine draws the measurement
    print(env.state().result, env.state().reason)
    print(env.record(white="random", black="random"))
```

A move in Python is an action index or a move string such as `"b1^a3c3"`. `legal_actions()` lists a promotion once for each piece, so a move picked from it is always complete. Under the `phase` and `share` rulesets a move can carry riders the action index has no room for, so play those as move strings (`"b1^a3c3.s30"`).

`Env` has the environment's operations under Python names: `step(move, outcome=None, ending=None)`, `chance`, `undo`, `clone`, `reset`, `state`, `observe` (and `observe_numpy`, shaped `(21, 8, 8)`), `pairs` and `record`. `env.bot_move(depth, seed=None)` returns the reference bot's move as a move string and doesn't change the environment. `sdk.check_record(pgn)` returns `None` for a valid record, or why it isn't one, and `sdk.read_record(pgn)` reads one into its start, ruleset, moves and ending. A refused request raises `BridgeError`, whose `code` is the bridge's error code: one of the environment's refusal codes, or `bad_request`, `unknown_op`, `unknown_env`, `bad_ruleset`, `bad_move` or `internal`.

Matches, the reference bot as a player, and the statistics are in the npm package only. In Node, `serveBridge()` serves the protocol on the process's standard streams, and a `BridgeSession` answers one line at a time (`await session.reply(line)`).

## Statistics

Measurement luck doesn't bias a comparison of players, since the engine draws every outcome with its probability whoever moved. It does widen the intervals. These functions turn results into Elo differences with intervals. A game scores 1 for a win, 0.5 for a draw and 0 for a loss, and the confidence level is 0.95 unless you give another.

- **`eloFromMatches(matches, player, { confidence?, luckWeight? })`** rates a player over the `PlayedMatch`es it played, named as the records' `White` and `Black` tags name it. It returns `counts` (wins, draws, losses), `plain`, `paired`, and `luckAdjusted`. Two matches are a pair when they start from the same position against the same opponent with the seats swapped. A match the ply limit stopped counts as a draw, and an aborted match is refused.
- **`eloFromGames({ wins, draws, losses })`** rates independent games, and **`eloFromPairs(counts)`** rates seat-swapped pairs from their five counts (`pairCounts(totals)` makes them from each pair's total of 0, 0.5, 1, 1.5 or 2). Both return `{ games, score, scoreError, elo, eloLow, eloHigh, confidence }`, with an adjusted Wald interval that keeps its width at a perfect or zero score. Games from one opening aren't independent, so when openings repeat, rate the pairs.
- **`sprt(counts, { elo0, elo1, alpha?, beta? })`** is Wald's sequential test on game or pair counts. Its `decision` is `"H0"`, `"H1"` or `"continue"`, so a comparison can stop once the games decide it.
- **`bradleyTerry(games, { anchor?, priorDraws? })`** fits ratings to games among several players. It refuses games no finite rating fits unless you give it `priorDraws`.
- **Luck.** `measurementLuck(moves)` sums each measuring move's outcome less its pass probability, from White's side. Its mean is zero whoever plays, so it is a control variate. `luckAdjustedElo(samples, weight)` takes the luck out of the scores with a weight fixed beforehand, from `fitLuckWeight` on other games. A weight fitted on the same games makes the interval too narrow. The adjusted interval is narrower only when the weight lies between 0 and twice the best weight.

`scoreFromElo`, `eloFromScore` and `normalQuantile` are the conversions they use. Each function throws for input it can't use. The specification's section "Comparing players" gives every formula and refusal.

## Records, randomness and conformance

### Where randomness lives

The SDK takes no seed. The engine draws each measurement, and the record keeps its outcome on the move (`.m1` passed, `.m0` failed). Replaying a record forces every recorded outcome, so a game replays to the same position every time. A game is reproducible from its record, not from a generator, which is also how it works when the measurements come from quantum hardware. A program that needs runs it can repeat from a seed draws each outcome itself: it asks `chance` for the pass probability, draws from its own generator, and gives `step` the outcome.

### Reading and checking a record

Every match gives its record as `pgn`, and the environment's `record()` writes one. A record carries the `QCFormat`, `QCRules` and `QCRuleset` tags, every move with its measurement outcome, the outcomes of an ending by measurement (`QCEnding`), and `FEN` and `QCSetup` when the game didn't start from the usual position. A match that stopped (`max_ply`, `abort`) has the result `*`.

```typescript
import { QuantumChessQuantumAdapterWasm, checkGameRecord, loadQCGameModule, parsePgn, pgnPosition } from "@quantum-native/quantum-chess-sdk";

const game = parsePgn(pgn)!;                 // null for text that isn't a record
console.log(pgnPosition(game));              // its start and moves, as a QChessPosition
const mod = await loadQCGameModule();
checkGameRecord(game, new QuantumChessQuantumAdapterWasm(mod));   // throws RecordRefusedError if it doesn't replay
```

`checkGameRecord` replays the record and throws `RecordRefusedError` if a move is illegal, an outcome impossible, or the result wrong. To step through a record, use `QCEnv.fromRecord`.

### Checking this build against the rules

```typescript
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { SDK_SPEC, QuantumChessQuantumAdapterWasm, checkReferenceGames, loadQCGameModule } from "@quantum-native/quantum-chess-sdk";
import { checkTestVectors } from "@quantum-native/quantum-chess-sdk/node";

const reference = (name: string) =>
  JSON.parse(readFileSync(createRequire(import.meta.url).resolve(`@quantum-native/quantum-chess-sdk/reference/${name}`), "utf8"));
const mod = await loadQCGameModule();
const newQuantum = () => new QuantumChessQuantumAdapterWasm(mod);

const games = checkReferenceGames(reference(`qc-rules-${SDK_SPEC.rulesVersion}-reference-games.json`), newQuantum);
const vectors = await checkTestVectors(reference("qc-sdk-1.0-test-vectors.json"), newQuantum);
console.log(SDK_SPEC, games.length === 0 && vectors.length === 0 ? "conforms" : { games, vectors });
```

The reference games are published with the rules. `checkReferenceGames` replays each one with its recorded outcomes and compares every position: pieces, probabilities (within `REFERENCE_PROBABILITY_TOLERANCE`, 1e-9), counters, castling, every legal move, and measured endings. It returns the first difference in each game, or an empty list.

The test vectors check what the specification adds to the rules: the action index, the observation planes, the legal moves and square pairs of a set of positions, whole bridge sessions line by line, and the statistics. Their expected values were written from the specification, the rules and the PGN paper, without reference to the SDK's code, except some bridge lines. Those were copied from the SDK's own bridge and then checked by hand against the same texts. `reference/qc-sdk-test-vectors.md` describes the file's layout and lists those lines. `checkTestVectors` resolves to every case that differs, or an empty list. Another implementation can check itself against both files.

### What a result cites

`SDK_SPEC` holds the SDK release, the rules version, the PGN version, the engine's SHA-256, and the versions of the observation planes, the action index and the bridge protocol. A published result names the first four, the others it used, and, when it played the reference bot, the bot's build (`REFERENCE_BOT_BUILD.build`). Publish the games' records too.

## Driving the engine yourself

Most bots implement `chooseMove` and let the match own the engine. For an analysis tool or a test harness, the helpers build one from a position string, the same one the app shows (FEN, setup moves and history):

```typescript
import { createPositionExplorer } from "@quantum-native/quantum-chess-sdk";

const explorer = await createPositionExplorer(
  "position fen 2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1 setup g8^f8h8 d8^d7g8",
);
const moves = explorer.view.legalMoves.choices;   // the legal moves of the side to move
explorer.apply(moves[0]);                          // try a move; undo() takes it back
console.log(explorer.evaluate().score);
explorer.dispose();
```

`createAnalysisEngine(position)` returns a bare `QCEngine` the same way. Both take a position string or a `QChessPosition`, and an optional `{ ruleset }`, a ruleset's name. An unknown name throws, and without one the rules are standard play.

Setup moves build quantum state before the game starts. They are not game moves, and the FEN's active color decides whose turn it is.

`parsePositionString(text)` reads a position string and `gameDataToPositionString(gameData)` writes one. `moveStringToChoice(text)` reads a move string into a move object. `toMoveChoice(entry, promotion?)` turns one `legalMoves` entry into a move object, and `legalChoices(legalMoves)` does so for every entry, each promotion as a queen.

<details><summary>Building the engine and explorer by hand</summary>

```typescript
import {
  QCEngine, QuantumChessQuantumAdapterWasm, loadQCGameModule,
  createStackExplorer, rulesForRuleset, parsePositionString,
} from "@quantum-native/quantum-chess-sdk";

const mod = await loadQCGameModule();               // load the engine once
const engine = new QCEngine(new QuantumChessQuantumAdapterWasm(mod), rulesForRuleset("split")!);
engine.initializeFromPosition(parsePositionString("position fen 2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1")!);
const explorer = createStackExplorer(engine, () => new QuantumChessQuantumAdapterWasm(mod));
```
</details>

## Playing your bot in the game

### Upload a file

Write a JavaScript module whose default export is your bot:

```javascript
// my-bot.js
export default {
  name: "My First Bot",
  control: "ai",
  async chooseMove(view) {
    const moves = view.legalMoves.choices;
    return moves[Math.floor(Math.random() * moves.length)];
  },
};
```

In the game's setup for a game against the computer, pick **Your engine** as the opponent (a Premium feature), then **Upload File**, and choose your `.js` file. Your bot plays as the opponent. Edit the file and upload it again to iterate. **URL** takes a module URL, an HTTP endpoint or a WebSocket address instead.

### Other hosts

`loadCustomAI(source)` builds a player from each of these, in the game or in your own program.

**A JavaScript module by URL.** `await loadCustomAI({ type: "module", url: "/my-bot.js" })`. In a browser the module runs in a Web Worker, so its search doesn't block the page.

**An HTTP server, in any language.** The server receives a `POST` of `{ view, clock }` as JSON and returns a move object. The view arrives whole, `legalMoves.choices` included, so the server picks from that:

```python
from flask import Flask, request, jsonify
import random

app = Flask(__name__)

@app.route("/move", methods=["POST"])
def choose_move():
    moves = request.json["view"]["legalMoves"]["choices"]
    return jsonify(random.choice(moves))

app.run(port=8080)
```

```typescript
const bot = await loadCustomAI({ type: "http", url: "http://localhost:8080/move", name: "my-python-bot" });
```

**A Web Worker.** `await loadCustomAI({ type: "worker", url: "/worker.js", name: "my-worker-bot" })`. The worker receives `{ type: "chooseMove", view, clock }` and answers with a move object:

```javascript
// worker.js
self.onmessage = (e) => {
  if (e.data.type !== "chooseMove") return;
  const moves = e.data.view.legalMoves.choices;
  self.postMessage(moves[Math.floor(Math.random() * moves.length)]);
};
```

**A WebSocket server.** `await loadCustomAI({ type: "websocket", url: "ws://localhost:8081", name: "my-ws-bot" })`. The connection stays open, so the server can think during the opponent's turn. The client sends `{ type: "chooseMove", requestId, view, clock }`, and the server answers `{ requestId, choice }`, with the move object as `choice`. The client also sends `{ type: "opponentMove", move, view }` and `{ type: "gameOver", result }`.

## Reference

The specification's Appendix A lists every name the two entries export, with their signatures, and only those names are covered by the semver promise. This section gives the fields a bot reads most.

**`QCPlayer`**: `name`, `control` (`"ai"` for a bot), `chooseMove(view, explorer, clock)`, and the optional `author`, `description`, `quantumEnabled` (whether it may split and merge; default true), `initialize()`, `onOpponentMove(move, view)`, `onGameOver(result)` and `dispose()`.

**`view.legalMoves`** entries:

| List | Fields |
|---|---|
| `standard` | `from`, `to`, `piece`, `measures` (the move makes a measurement), `outcomeUncertain` (that measurement can go either way here), `promotionChoices?` (lower case), `type`, `variant`, `notation` |
| `splits` | `from`, `targetA`, `targetB`, `piece`, `type`, `notation` |
| `merges` | `sourceA`, `sourceB`, `to`, `piece`, `type`, `notation` |
| `choices` | every legal move as a move object |

A split's targets and a merge's sources are ordered, and the share goes to the first. When a target already holds part of a piece, the two orders are different moves and both are listed.

`type` is a `MoveType`: `Jump` (2), `Slide` (3), `SplitJump` (4), `SplitSlide` (5), `MergeJump` (6), `MergeSlide` (7), `PawnCapture` (10), `PawnEnPassant` (11), `KingSideCastle` (12) or `QueenSideCastle` (13). `variant` is a `MoveVariant`: `Basic` (1), `Excluded` (2, the target holds another of the mover's pieces, or a pawn moves forward onto a piece) or `Capture` (3).

**A move's record** (`view.moveHistory`, a match's `moveHistory`, a step's `move`): `moveString`, the canonical move string with its outcome mark; `ply`, counted from the starting FEN, even for White's moves; `wasMeasurement`; `measurementPassed`, false for a failed move; and `measurementPassProbability`.

**`view.gameData.board`**: `pieces` (64 labels, upper case for White, `.` for none), `probabilities` (64), `ply`, `castleFlags` (1 White kingside, 2 White queenside, 4 Black kingside, 8 Black queenside), `enPassantSquare` (-1 for none) and `fiftyCount`. The board is read from the quantum state after each move. The position (`gameData.position`) alone determines the state.

**`view.pairs`**: each pair of squares in superposition, `{ a, b, p00, p01, p10, p11, phase }`, with `a < b`, `p10` the chance that only `a` is occupied, and `phase` `{ radians, magnitude }` or `null`. P(a occupied) is `p10 + p11`. The view reads the pairs when first asked, one query per pair, and only while its position is the current one. After a move or an undo, take a new view.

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
