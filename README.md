# Quantum Chess SDK

Build bots and run experiments for [Quantum Chess](https://chess.quantumnative.io). The SDK carries the game's own engine: legal moves, the board's quantum state, and measurements. A bot implements one method, which picks a move.

This release implements **Quantum Chess Rules 1.0** and writes and reads **Quantum Chess PGN 1.0**, both published with DOIs (see [Learn Quantum Chess](#learn-quantum-chess)). The SDK itself is specified in [*Quantum Chess SDK, version 1.0*](https://doi.org/10.5281/zenodo.24696327), which this README calls the specification. The SDK's statistics and its reference bot, the fixed opponent a published result is measured against, are specified in a separate paper, [*Measuring Quantum Chess bot strength, version 1.0*](https://doi.org/10.5281/zenodo.24696617), which this README calls the strength paper. So a new build of the reference bot, or a new measurement of its strength, leaves the specification unchanged. `SDK_SPEC` names the versions this build implements and the SHA-256 of the engine it ships, so a result can say exactly what it ran on.

- [Install](#install)
- [The game in brief](#the-game-in-brief)
- [A first bot](#a-first-bot)
- [Looking ahead with the explorer](#looking-ahead-with-the-explorer)
- [Playing matches](#playing-matches)
- [Rating a bot against the reference bot](#rating-a-bot-against-the-reference-bot)
- [Whole games on the explorer](#whole-games-on-the-explorer)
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

The package is ESM only, and the programs below use top-level `await`. In a fresh `npm init -y` project, set that up first:

```bash
npm pkg set type=module
npm install -D tsx
```

Save a program as `play.ts` and run it with `npx tsx play.ts`.

The SDK needs Node.js 22 or later. The package and its engine are on the public npm registry. If install fails with a **404 / "not found" from `npm.pkg.github.com`**, your `.npmrc` routes the `@quantum-native` scope to GitHub Packages. Remove that line so the scope resolves to public npm:

```
# delete this if present in ~/.npmrc or ./.npmrc
@quantum-native:registry=https://npm.pkg.github.com
```

The package has three entries:

| Entry | What it holds |
|---|---|
| `@quantum-native/quantum-chess-sdk` | players, the explorer, matches, the bot protocol's players, encodings, records, statistics. For a browser, see below. |
| `@quantum-native/quantum-chess-sdk/node` | Node only: the reference bot and the rating against it, matches across worker threads, the bridge, the test-vector check. |
| `@quantum-native/quantum-chess-sdk/reference/*` | the rules' reference games and the specification's test vectors, as JSON. |

The main entry's own code avoids Node-only modules, but it hasn't been tested in a browser, and its engine loader, `dist/wasm/qc-game.js`, imports `node:module` and finds `qc-game.wasm` through `import.meta.url`, so a default esbuild browser bundle fails. A bundle needs the `node:` built-ins marked external and `qc-game.wasm` copied next to the loader.

For Python, see [Python and the bridge](#python-and-the-bridge).

## The game in brief

Each square holds a piece label (`P`, `n`, `Q` and so on, or `.` for none) and a probability from 0 to 1, the chance a measurement finds it occupied. A knight at 0.5 is in superposition: it may or may not be there.

There are three kinds of move:

1. **Standard**: the moves of chess, castling, en passant and promotion included.
2. **Split**: a piece goes to two squares at once, in superposition.
3. **Merge**: a piece on two squares comes back to one.

A move **measures** when it could otherwise put two different pieces on one square. A capture is the common case: it measures whether the capturing piece is on its square and, for a slide, whether its path is clear. Either the measurement **passes** and the move is played, or the move **fails**: it doesn't happen, and the turn goes to the other side. The chance that the measurement passes is the move's **pass probability**, and the engine draws the outcome at random with that probability. A record writes the outcome on the move, `.m1` for a pass and `.m0` for a fail.

Here is a split and a measuring capture, played on an explorer, the SDK's copy of a game ([Looking ahead](#looking-ahead-with-the-explorer)). The White knight on b1 splits to a3 and c3, Black plays d7-d5, and the knight captures on d5 from c3. The capture measures whether the knight is on c3. The program plays both outcomes, taking the first back with `undo`:

```typescript
import { createPositionExplorer } from "@quantum-native/quantum-chess-sdk";

const explorer = await createPositionExplorer();
const at = (square: string) => {                   // the square's probability, to two places
  const i = (square.charCodeAt(0) - 97) + 8 * (Number(square[1]) - 1);
  return explorer.view.gameData.board.probabilities[i]!.toFixed(2);
};

explorer.apply("b1^a3c3");                          // the split
console.log("a3", at("a3"), "c3", at("c3"));        // a3 0.50 c3 0.50
explorer.apply("d7-d5");
console.log("pass probability", explorer.chance("c3-d5")!.toFixed(2));   // 0.50

const passed = explorer.apply("c3-d5", { outcome: "m1" });
console.log(passed.moveString, "a3", at("a3"), "d5", at("d5"));
// c3-d5.m1 a3 0.00 d5 1.00: the knight was on c3, and took the pawn
explorer.undo();
const failed = explorer.apply("c3-d5", { outcome: "m0" });
console.log(failed.moveString, "a3", at("a3"), "c3", at("c3"), "d5", at("d5"));
// c3-d5.m0 a3 1.00 c3 0.00 d5 1.00: the knight was on a3, and the pawn stays
explorer.dispose();
```

Without `outcome`, `apply` draws the outcome with the pass probability, as a match does.

There is no check and no checkmate. A side with no king on the board has lost. The fifty-move and repetition rules end the game by measuring every square in superposition, and the kings that remain decide the result.

Squares are numbered a1 = 0, b1 = 1, ..., h1 = 7, a2 = 8, ..., h8 = 63.

A **ruleset** says which kinds of move a game allows. Its name lists the words that apply, in this order: `split`, `merge`, `phase` and `share`. The last two allow the riders described under [The move a bot returns](#the-move-a-bot-returns). `"split merge"` is standard play, and `""` is standard moves alone. A record's `QCRuleset` tag writes the same name.

A **position string** writes a game: `position fen <FEN>`, then any `setup` moves, which build quantum state before the game starts, then `moves` and the game's moves, as in `position fen rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1 moves b1^a3c3`. A FEN alone is one too.

## A first bot

```typescript
import type { QCPlayer } from "@quantum-native/quantum-chess-sdk";

const myBot: QCPlayer = {
  name: "my-first-bot",

  async chooseMove(view, explorer, clock) {
    // Pick a random legal move.
    const moves = view.legalMoves;
    return moves[Math.floor(Math.random() * moves.length)];
  },
};

export default myBot;
```

That is a complete bot. A **player** is an object with a `name` and a method `chooseMove`, which returns a move. Save this one as `my-bot.ts`, since the programs below import it from there. The game's upload ([Playing your bot in the game](#playing-your-bot-in-the-game)) also takes a module whose default export is a bot.

`chooseMove` receives:

- **`view`**, the position as a player sees it:
  - `view.gameData.board`: 64 `pieces`, 64 `probabilities`, `ply`, `castleFlags`, `enPassantSquare` and `fiftyCount`;
  - `view.gameData.position`: the game itself, `{ startingFen, setupMoves?, history }`;
  - `view.legalMoves`: every legal move, as a list of move objects;
  - `view.refusedMoves`: the legal moves the engine refused or failed on this turn, empty on the turn's first ask ([Playing matches](#playing-matches) says why the engine refuses one). After a refusal the match asks the same bot again, so pick a move not in this list;
  - `view.sideToMove` (`"white"` or `"black"`), `view.moveHistory` and `view.ruleset`.
- **`explorer`**, a copy of the game for looking ahead (see [the next section](#looking-ahead-with-the-explorer)). A match gives one to every player each turn.
- **`clock`**: `{ remainingMs, incrementMs, opponentRemainingMs }`, or `null` in a match without a time control.
- **`signal`**, an `AbortSignal` the match aborts when it gives the turn up: when the bot's time runs out or the match is stopped. A bot that searches for long can stop when it fires.

### The move a bot returns

`view.legalMoves` holds every legal move as a move object, ready to return. A promotion is listed once for each piece the pawn can become: queen, rook, bishop, then knight. Pick from it.

A move object is one of:

```typescript
{ type: "standard", from: 12, to: 28 }                 // e2-e4
{ type: "standard", from: 52, to: 60, promotion: "q" } // e7-e8, promoting to a queen
{ type: "split", from: 1, targetA: 16, targetB: 18 }   // the b1 knight to a3 and c3
{ type: "merge", sourceA: 16, sourceB: 18, to: 1 }     // its two parts back to b1
```

Each legal move also carries four fields that say what it is: `piece`, the mover's label; `notation`, its move string, such as `"e2-e4"` or `"b1^a3c3"`; `measures`, whether the move makes a measurement, which a split or a merge never does; and `measuresSuperposition`, whether that measurement reads a square in superposition. A move that measures only squares that aren't in superposition has one outcome.

A move the legal moves don't hold is an **illegal move**, and the bot loses the match. The specification's section "Legal moves" gives the exact rule, riders included.

A **rider** is an optional field you add to a move object to change how the move is played. The legal moves hold none, so a move with a rider is one you build. There are two, each for the rulesets that allow it. The engine refuses a rider the ruleset forbids, and a rider that isn't a whole number. Nothing is rounded.

- **`phaseDegrees`**: a phase rotation of the moving piece, in whole degrees, taken modulo 360. Written `.p<degrees>` in a record, so `phaseDegrees: 90` is `.p90`. Needs `phase` in the ruleset unless it is a multiple of 360.
- **`sharePercent`**: on a split or merge, the share of the piece sent to the first target, a whole percent from 1 to 99. Written `.s<percent>`, so `sharePercent: 25` is `.s25`. Needs `share` in the ruleset unless it is 50, the standard split. A merge at a share undoes the split at that share.

## Looking ahead with the explorer

The explorer is a copy of the game. `apply` plays a move on it and `undo` takes the move back, so a search tries each move in turn:

```typescript
import type { QCPlayer } from "@quantum-native/quantum-chess-sdk";

export const greedy: QCPlayer = {
  name: "greedy",

  async chooseMove(view, explorer) {
    const moves = view.legalMoves;
    const sign = view.sideToMove === "white" ? 1 : -1;   // evaluate() scores from White's side

    let best = moves[0];
    let bestScore = -Infinity;
    for (const move of moves) {
      if (!explorer.apply(move).success) continue;   // refused: nothing changed, nothing to undo
      const score = sign * explorer.evaluate();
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

To search deeper, take the next moves from `explorer.view.legalMoves`, the legal moves at the explorer's position. A two-ply bot scores each of its moves by the opponent's best reply.

A two-ply search grows fast: it tries each of its moves and each reply to each one. Quantum moves multiply both counts, since every split adds legal moves for both sides, and a list can pass 300. So the bot below searches only standard moves, for its own moves and for the replies alike, whenever a list has more than 100 moves. That keeps the search for one move to about 10,000 tries:

```typescript
import type { QCEngineView, QCLegalMove, QCPlayer } from "@quantum-native/quantum-chess-sdk";

const searched = (view: QCEngineView): readonly QCLegalMove[] => {
  if (view.legalMoves.length <= 100) return view.legalMoves;
  // A long list: standard moves only, when there are any.
  const standard = view.legalMoves.filter((m) => m.type === "standard");
  return standard.length > 0 ? standard : view.legalMoves;
};

export const twoPly: QCPlayer = {
  name: "two-ply",

  async chooseMove(view, explorer) {
    const moves = searched(view);
    const sign = view.sideToMove === "white" ? 1 : -1;

    let best = moves[0];
    let bestScore = -Infinity;
    for (const move of moves) {
      if (!explorer.apply(move).success) continue;
      let score = Infinity;
      for (const reply of searched(explorer.view)) {
        if (!explorer.apply(reply).success) continue;
        score = Math.min(score, sign * explorer.evaluate());
        explorer.undo();
      }
      if (score === Infinity) score = sign * explorer.evaluate();   // the move ended the game
      explorer.undo();
      if (score > bestScore) {
        bestScore = score;
        best = move;
      }
    }
    return best;
  },
};
```

- **`apply(move, { outcome?, endingMeasurement? })`** plays a move and returns `{ success, refusal?, moveString?, wasMeasurement, measurementPassed?, measurementPassProbability?, ending? }`. A refused move changes nothing, and `refusal` says why: `game_over`, `illegal_move`, `no_measurement`, `impossible_outcome` or `size_limit`. `moveString` is the move as the history records it, with its outcome mark. `endingMeasurement` draws the measurement of a fifty-move or repetition ending, and a search leaves it out ([Whole games on the explorer](#whole-games-on-the-explorer)).
- **`chance(move)`** gives the move's pass probability at the explorer's position, a number, or `undefined` when the move doesn't measure. It changes nothing. For a move `apply` would refuse with `game_over` or `illegal_move`, it throws a `QCRefusalError` with that code.
- **`undo()`** takes back the last applied move and returns `true`, or returns `false` at the position the explorer was made at. The position comes back exactly, quantum state included.
- **`evaluate()`** returns the position's score, a number: material weighted by probability, from White's side. At an ending with a result it is 10000 for a White win, -10000 for a Black win and 0 for a draw, and at an ending whose measurement wasn't drawn it is 10000 times White's chance of winning minus Black's.
- **`ending`** is `null` while the game goes on. Once a move has ended it, `ending` gives the reason, `odds: { white_win, black_win, draw }` and the `result`, and `apply` refuses every move. For a fifty-move or repetition ending the odds cover every result its measurement can give, and `result` is absent until the explorer draws that measurement ([Whole games on the explorer](#whole-games-on-the-explorer)).
- **`view`** is the position at this node, and **`ply`** is its ply, counted from the starting FEN: 0 at the usual start, and one more for each move applied and not undone.
- **`fork()`** returns an independent explorer at this node, with its history, ruleset and ply limit, for a parallel search. Call `dispose()` on each one you fork. The match disposes the explorer it hands you.
- **`pairs()`** gives each pair of squares in superposition, with their joint occupancy and relative phase (see [Reference](#reference)).

A move given to an explorer is a move object, an action index or a move string such as `"e2-e4"`. A move string is read against the current board, as a record's move is, so one whose piece letter the board contradicts, such as `"Qg1-f3"` at the start, where g1 holds a knight, is an illegal move. A string that doesn't read as a move, or that ends in an outcome mark, throws a `RangeError`. The action index, `legalActions()`, `observe()`, `truncated` and `record()` serve whole games and learning ([Whole games on the explorer](#whole-games-on-the-explorer)).

### Measurements in a search

Without `outcome`, `apply` draws a measuring move's outcome at random. A search that treats the measurement as a chance node plays both outcomes and weighs them by the pass probability:

```typescript
import type { QCExplorer, QCMoveChoice } from "@quantum-native/quantum-chess-sdk";

/** A legal move's score averaged over its outcomes, or null when the explorer refuses it. */
export function expectedScore(explorer: QCExplorer, move: QCMoveChoice): number | null {
  const pass = explorer.chance(move);   // undefined when the move doesn't measure
  const branches = pass === undefined
    ? [{ outcome: undefined, weight: 1 }]
    : [{ outcome: "m1" as const, weight: pass }, { outcome: "m0" as const, weight: 1 - pass }];
  let score = 0;
  for (const { outcome, weight } of branches) {
    if (weight === 0) continue;   // an outcome this position can't give
    if (!explorer.apply(move, { outcome }).success) return null;
    score += weight * explorer.evaluate();
    explorer.undo();
  }
  return score;
}
```

Fixing an outcome exists only in the explorer and in the code that sets up a match (`forcedOutcomes`, below). Nothing a player returns can change an outcome in a match.

## Playing matches

A **match** is one game between two players. `playMatch(white, black, options?)` plays one. The first call loads the engine, later calls share it, and each match releases its own simulations when it ends:

```typescript
import { playMatch, RandomPlayer } from "@quantum-native/quantum-chess-sdk";
import myBot from "./my-bot.js";

const result = await playMatch(myBot, new RandomPlayer("random"), {
  maxPly: 300,
  record: { headers: { Event: "My experiment", Round: "1" } },
});
console.log(result.result, result.reason, result.totalPly);
console.log(result.pgn);
```

Every option is optional:

| Option | Meaning |
|---|---|
| `ruleset` | the ruleset by name. Default `"split merge"`. A name that isn't one throws a `RangeError`. |
| `start` | a position string (a FEN alone is one) or a `QChessPosition`, with setup moves and a history to replay. Default the usual start. |
| `maxPly` | the ply at which the match stops with the reason `max_ply`, counted from the starting FEN as the explorer's `ply` is. Default the start's ply plus 500. To play N plies from a start, give `positionPly(start) + N`. |
| `timeControl` | `{ initialSeconds, incrementSeconds }`, both required: a starting time above 0 seconds and an increment of 0 or more. Anything else is a `RangeError`. Without it the clock is `null`. The specification's section "Matches and players" says what the clock charges. |
| `onEvent` | called with each event: `move`, `clock` (a clock update), `error` (a player's failure, such as an illegal move) and `game_over`. |
| `record` | `{ headers? }`: tags for the record, such as `Event` and `Round`. |
| `forcedOutcomes` | fixes measurement outcomes by ply, as when replaying a known line: `{ [ply]: "m1" \| "m0" }`, with plies counted from the starting FEN. At a ply the table doesn't list, the engine draws the outcome. The players never see the table. |
| `signal` | an `AbortSignal` that stops the match with the reason `abort`. |

A start that doesn't read, or whose moves don't replay, is refused with a `QCRefusalError` whose code is `bad_start`.

`playMatch` resolves to the match's result:

- `result`: `"white_win"`, `"black_win"`, `"draw"`, or `null` for a match that stopped with no result;
- `reason`: why it ended (below);
- `totalPly`: the board's ply at the end, counted from the starting FEN, and `startPly`, its ply at the start, so the match played `totalPly - startPly` moves;
- `moveHistory`: one record per move, the start's history first. A measuring move's record has its pass probability, and a move the match played carries the notes its player attached to the move object, in its optional `meta` field ([Reference](#reference));
- `endingMeasurement`: for an ending by measurement, the outcome of each square it measured;
- `pgn`: the game as a PGN 1.0 record.

| `reason` | When | `result` |
|---|---|---|
| `king_capture`, `measurement`, `annihilation`, `no_legal_move`, `fifty_move`, `repetition` | the rules ended the game (see [Whole games on the explorer](#whole-games-on-the-explorer)) | by the rules |
| `illegal_move` | a player returned a move that isn't legal | the other side wins |
| `player_exception` | a player threw an error | the other side wins |
| `timeout` | a player ran out of time | the other side wins |
| `max_ply` | the match reached its ply limit | `null`, and the record's result is `*` |
| `abort` | the caller stopped the match, or the engine couldn't go on | `null`, and the record's result is `*` |

The specification's section "Matches and players" gives each reason's exact conditions, and which one wins when two could apply.

The engine can refuse a legal move whose quantum state would be too large to simulate (the specification's move size limit). The same player then chooses again, and after a bot's third refused move in a row the match stops with `abort`. An experiment counts an aborted match as a failed game.

### Opponents

- `RandomPlayer(name)` plays a random legal move.
- The **reference bot**, below, is the opponent a published result is compared against.

### The reference bot

```typescript
import { createReferenceBot, REFERENCE_BOT_BUILD } from "@quantum-native/quantum-chess-sdk/node";

const bot = createReferenceBot({ depth: 2 });
// ... play it ...
bot.dispose();   // it runs its engine in a worker thread; the process stays up until you dispose it
```

The reference bot is one pinned build of aqaqaq, the engine behind the game's own bots, at full strength with a fixed search depth (1 to 20, default 2). It takes a certain king capture without searching. Otherwise it plays the engine's move, unless a one-move king guard finds that the move loses the king with odds above 99%, and then it plays a safe alternative. When more than 12 squares are in superposition and it has a standard move, it considers no split or merge for either side, so its searches stay short. It doesn't read the clock or think between moves. Every search runs to its depth, and a search that hits the thirty-minute safety cap is the bot's error.

The reference bot plays the same moves on any machine when it plays a game from the game's start, so a result against it can be reproduced by replaying the game's record from the start. Its engine keeps what its earlier searches in the game found, so a new reference bot handed a position from the middle of a game may choose a different move there. The match, not the bot, draws the measurements.

`REFERENCE_BOT_BUILD` names the build and the SHA-256 of its two files, and the bot refuses to start on any other files. The engine ships in `ai/`. The strength paper states its settings, defines the guard, and gives its measured strength at depths 1 to 4 (`REFERENCE_BOT_DEPTHS`): the match between each pair of depths, 600 games in all. Depths 3 and 4 both beat depth 2 with intervals clear of 0. A published result is measured against depth 2 alone, the strength paper's **standard depth**, so that any two results are differences from the same opponent. The games, and the scripts behind every measurement the specification reports, are in [`research/`](research/README.md) in this repository. The npm package doesn't ship that folder.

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

A player object can't pass between threads, so each worker thread builds its players from a module you name. The module exports `createPlayer(spec, color, job)`, which turns a job's `white` or `black` string into a player. Worker threads load the module as plain JavaScript, without your TypeScript loader. So write the module in JavaScript, and first compile `my-bot.ts` to `my-bot.js` in the same folder. Use your own build, or run `npm install -D typescript` and then `npx tsc --module nodenext --target es2022 my-bot.ts`:

```javascript
// players.js
import { createReferenceBot } from "@quantum-native/quantum-chess-sdk/node";
import myBot from "./my-bot.js";

export function createPlayer(spec) {
  return spec === "mine" ? myBot : createReferenceBot({ depth: 2 });
}
```

Each worker loads the engine once and plays its jobs in turn. Each result has `played`, the match's result with its `pgn`, or `error` when the worker couldn't play it. A job's options are those of `playMatch` without `onEvent` and `signal`.

## Rating a bot against the reference bot

`rateAgainstReferenceBot(player, options?)`, in the Node entry, rates a bot against the reference bot by the procedure of the strength paper's section "Measuring and reporting a result", so another researcher can reproduce the rating:

1. **Opponent.** The reference bot at the standard depth, 2, a new one for every game.
2. **Openings.** The 50 openings of the reference bot's strength run, which the package ships as `reference/reference-bot-openings.json`. Each is 8 plies from the usual start, none of them a measuring move. The reference bot is deterministic, so two games from the same position repeat until a measurement differs. The openings make the games differ.
3. **Seats.** Each opening is played twice, once from each side, 100 games in all. The two games are a **seat-swapped pair**, the unit `eloFromMatches` rates.
4. **Limit.** Each game stops 300 plies after its opening, at ply 308 from the starting FEN, and a game the limit stopped counts as a draw. An aborted game is counted and left out.
5. **Report.** The paired Elo with its interval, and what a published result names besides: the SDK's versions, the bot's build and depth, the openings and the ply limit. Publish the games' records too, so anyone can replay them. The program below writes them to `games.pgn`.

```typescript
import { writeFileSync } from "node:fs";
import { rateAgainstReferenceBot } from "@quantum-native/quantum-chess-sdk/node";
import myBot from "./my-bot.js";

const rating = await rateAgainstReferenceBot(myBot, {
  onMatch: (match, played, total) =>
    console.log(`game ${played} of ${total}: opening ${match.opening}, ${match.playerColor}, ${match.result}, ${match.reason}`),
});

writeFileSync("games.pgn", rating.matches.map((m) => m.pgn.trim()).join("\n\n") + "\n");
const { report, counts, aborted, paired } = rating;
console.log({
  ...report,
  ...counts,
  aborted,
  score: paired?.score,
  elo: paired && `${paired.elo.toFixed(0)} (95%: ${paired.eloLow.toFixed(0)} to ${paired.eloHigh.toFixed(0)}), over ${paired.games / 2} seat-swapped pairs`,
});
```

The games are played one at a time. The result holds:

- `counts`: wins, draws and losses;
- `paired`: the Elo over the seat-swapped pairs, as `eloFromMatches` gives it, or `null` when no two rated games make a pair;
- `aborted`;
- `matches`: every game, aborted ones included, each with its `opening`, `playerColor` and `pgn`;
- `report`: `standard` (true only when all 50 openings were played), `spec` (`SDK_SPEC`), `botBuild`, `botDepth`, `botPolicy` (the bot's settings), `openings`, `maxPly`, `plyLimited` (the games the limit stopped) and `botFailures` (the games the bot lost by failing, which count as the player's wins).

The options:

- `openings`: play only the first that many openings, from both seats. `openings: 5` plays 10 games, for a quick trial. Its report says `standard: false`, and only a run on all 50 is a rating to publish.
- `confidence`: the interval's level, 0.95 unless given.
- `onMatch`: called after each game.

The run tells the games apart by player name, so it refuses a player whose `name` is the reference bot's with a `RangeError`.

[`examples/rate-an-agent.ts`](examples/rate-an-agent.ts) is the same program, with the two-ply bot of [Looking ahead](#looking-ahead-with-the-explorer) as `myBot`, ready to run from a clone of this repository with `npx tsx examples/rate-an-agent.ts`, or `npx tsx examples/rate-an-agent.ts 5` for the 10-game trial. It prints a line per game and ends with the report, the counts and the Elo. In our run of the full 100 games the two-ply bot won 6, drew 5 and lost 89, an Elo of −413 (95%: −545 to −255). The 10-game trial lost all 10, an Elo of −∞ with an upper bound of −8, and its report said `standard: false`. Measurements are drawn at random, so another run gives other counts.

A score of 0 has an Elo of minus infinity, so a bot needs to win or draw some games before its rating is a number.

To play more games, or across worker threads, use `playMatchesInParallel` with a player spec that names the bot's depth, as `research/reference-bot/measure.ts` does, and pass each result's `played` to `eloFromMatches`.

### A bot in another language

The reference bot runs in the npm package. To rate a bot written in Python or any other language, serve it over the bot protocol ([A bot on a server](#a-bot-on-a-server)), and pass the package's player for it to `rateAgainstReferenceBot`:

```typescript
import { HttpPlayerAdapter } from "@quantum-native/quantum-chess-sdk";

const myBot = new HttpPlayerAdapter({ url: "http://localhost:8080/move", name: "my-bot" });
```

The player sends the server each turn and plays the move it answers. The rating finds the bot's games by its `name`, so give it the name you report. `WebSocketPlayerAdapter({ url, name })` is the same over a WebSocket. It opens a socket for each match and closes it after the game, so it plays one match at a time; one `HttpPlayerAdapter` can play several at once. If the server closes the socket during a match, that match is lost. Both take `timeoutMs`, how long to wait for an answer, 30 seconds unless set and at most 5 minutes over HTTP.

The turn request holds the position string, so a Python server that searches can open the position on the bridge, `sdk.explorer(start=turn["position"], ruleset=turn["ruleset"])` ([Python and the bridge](#python-and-the-bridge)).

## Whole games on the explorer

The explorer plays a whole game as well as a lookahead, for reinforcement learning and for programs that drive the game themselves. A move is an action index or a move object.

```typescript
import { createPositionExplorer } from "@quantum-native/quantum-chess-sdk";

const explorer = await createPositionExplorer(undefined, { ruleset: "split merge", maxPly: 300 });
while (!explorer.ending && !explorer.truncated) {
  const legal = explorer.legalActions();                // Int32Array of action indices, ascending
  const action = legal[Math.floor(Math.random() * legal.length)];
  const played = explorer.apply(action, { endingMeasurement: "random" });   // the engine draws the measurements
  if (!played.success) continue;                        // size_limit: the engine can't play this legal move
}
console.log(explorer.ending?.reason, explorer.ending?.result, explorer.ply, explorer.truncated);
console.log(explorer.record({ white: "random", black: "random" }));
explorer.dispose();
```

A game ends by **termination**, an ending the rules call, which `ending` gives, or by **truncation** at `maxPly`, which `truncated` reports:

| `reason` | When | Result |
|---|---|---|
| `king_capture` | the last move took a king | the side with a king wins |
| `measurement` | a measurement left one side with no king | the side with a king wins |
| `annihilation` | neither side has a king | draw |
| `fifty_move`, `repetition` | the fifty-move counter reached 100, or a position occurred three times, and the game ended by measurement | by the kings that remain |
| `no_legal_move` | the side to move has no legal move | draw |

- `createPositionExplorer(start?, { ruleset?, maxPly? })` starts at the usual start or at `start`, a position string or a `QChessPosition`. `maxPly` is the ply at which the game is cut off, counted from the starting FEN, as a match's is. Without it there is no limit.
- `apply(move, { outcome?, endingMeasurement? })` plays a move. `outcome` (`"m1"` or `"m0"`; anything else is a `RangeError`) fixes its measurement. `endingMeasurement` draws the measurement of a fifty-move or repetition ending that the move reaches, in one of three ways:
  - `"random"`: the engine draws it;
  - `{ numbers }`: drawn from your numbers, one in [0, 1) for each square it measures, a1 to h8;
  - a list of `{ square, outcome }`: fixes its outcomes.

  Without it, such a move ends the game with the ending's odds and no result, which is what a search wants. On a move that reaches no such ending, `"random"` and numbers do nothing, so a whole game can pass either with every move.
- `ending` gives the reason, the odds and, once it is decided, the `result`. `truncated` is `true` when the ply limit cut the game off. A terminated game's result is final. A truncated game has none, and a learning method estimates the value of the position it stopped at.
- `chance(move)`, `undo()` and `fork()` are as in a search. `view` is the view a player gets, `view.gameData.position` the game so far, `observe()` the observation planes, and `record({ white?, black? })` the PGN record. `ply` and `view.sideToMove` give the game's state.
- `readRecord(pgn)` reads a record and resolves to `{ explorer, moves, endingMeasurement }`: an explorer at the record's start under its ruleset, each move with its `choice`, `action` and `outcome`, and the outcomes of its ending by measurement, or `null`. Applying the moves with their outcomes, the last with `endingMeasurement`, replays the record.

A refused `apply` returns its refusal and leaves the game as it was. Its `refusal` is `game_over`, `illegal_move`, `no_measurement` (an outcome for a move that doesn't measure, or ending outcomes for a move that doesn't end the game by measurement), `impossible_outcome` (an outcome whose probability is 0) or `size_limit` (the engine can't simulate this legal move). `chance` throws a `QCRefusalError` with the code `game_over` or `illegal_move` for a move `apply` would refuse with it. `createPositionExplorer`, `readRecord` and `playMatch` throw a `QCRefusalError` with the code `bad_start` for a start that doesn't read or replay, and `record()` throws one with the code `no_measurement` for a game that ended by measurement without drawing it. A `maxPly` that isn't a whole number of 1 or more, numbers that can't draw the ending, and a move string that doesn't read or that ends in an outcome mark throw a `RangeError`.

**Observations.** `observe()` returns 21 planes of 64 float32s (`OBSERVATION_PLANES`, `OBSERVATION_SIZE`, `OBSERVATION_LABELS`). The planes hold the labels and each square's own probability. The correlations are in `explorer.pairs()`: for each pair of squares in superposition, the joint occupancy (`p00`, `p01`, `p10`, `p11`) and the relative phase. That is what the board's rings draw.

**Actions.** The action index covers every standard move, promotion, split and merge in `ACTION_COUNT` slots. `encodeAction` and `decodeAction` convert between a move object and its index, and `legalActions()` is the explorer's legal moves encoded, as indices in ascending order, so `encodeAction` of each move in `view.legalMoves` is in it. A promotion has one index for each piece. A split to two empty squares is the same move whichever target comes first, but each order has its own index. `legalActions()` lists only the order that `view.legalMoves` holds, and `apply` accepts either index. The index holds no riders. Both encodings carry a version (`OBSERVATION_VERSION`, `ACTION_VERSION`), so a trained model can say what it was trained on. The specification defines them in full.

## Python and the bridge

The bridge is the command `quantum-chess-sdk-bridge`, which drives explorers over a pipe: one JSON request per line in, one reply per line out. It speaks protocol version 1, which the specification's section "The bridge" defines, so any language can drive it. The `quantum-chess-sdk` Python package is its client, and contains no engine.

```bash
pip install quantum-chess-sdk
python -m quantum_chess_sdk install   # runs npm install into ~/.cache/quantum-chess-sdk
```

If you already have the npm package in a Node project, run Python from that project's folder, or set `QC_SDK_DIR` to the folder that holds its `node_modules`.

```python
import random
from quantum_chess_sdk import Bridge, BridgeError

with Bridge() as sdk:
    print(sdk.spec)                          # the versions to cite
    explorer = sdk.explorer(ruleset="split merge", max_ply=300)
    state = explorer.state()
    while state.ending is None and not state.truncated:
        action = random.choice(explorer.legal_actions())
        try:
            explorer.apply(action, ending_measurement="random")   # the engine draws the measurements
        except BridgeError as refusal:
            if refusal.code != "size_limit":   # size_limit: the engine can't play this legal move
                raise
        state = explorer.state()
    print(state.ply, state.ending, state.truncated)
    print(explorer.record(white="random", black="random"))
```

A move in Python is an action index or a move string such as `"b1^a3c3"`. `legal_actions()` lists a promotion once for each piece, so a move picked from it is always complete. Under the `phase` and `share` rulesets a move can carry riders the action index has no room for, so play those as move strings (`"b1^a3c3.s30"`).

`Explorer` has the explorer's operations under Python names: `apply(move, outcome=None, ending_measurement=None)`, `chance`, `undo`, `fork`, `state` (`ply`, `side_to_move`, `ending`, `truncated` and `position`), `legal_actions`, `observe` (and `observe_numpy`, shaped `(21, 8, 8)`), `pairs`, `record` and `close`. `sdk.explorer(ruleset, start, max_ply)` opens one at the usual start or at a position string. The encodings are the same for every explorer, so they are the bridge's: `sdk.encode(move)` gives a move string's action index and `sdk.decode(action)` the move an index names, and `sdk.action_count`, `sdk.observation_size`, `sdk.observation_planes` and `sdk.observation_labels` give the sizes and the planes' labels. `sdk.read_record(pgn)` reads a record into its start, ruleset, moves and ending outcomes, and raises `BridgeError` with the code `bad_start`, and the reason, for a record that isn't valid. A refused request raises `BridgeError`, whose `code` is the bridge's error code: one of the explorer's refusal codes, `bad_start`, `bad_request` (the request is wrong, and the message says how) or `internal`.

Matches, the reference bot as a player, and the statistics are in the npm package only. A bot written in Python plays matches as a server ([A bot on a server](#a-bot-on-a-server)). In Node, `serveBridge()` serves the protocol on the process's standard streams, and `await BridgeSession.create()` gives a session that answers one line at a time (`session.reply(line)`).

## Statistics

These functions turn results into Elo differences with intervals. The engine draws every measurement's outcome with its own probability, whichever player moved, so measurement luck is fair to both players: it widens the intervals without biasing a comparison. A game scores 1 for a win, 0.5 for a draw and 0 for a loss, and the confidence level is 0.95 unless you give another.

- **`eloFromMatches(matches, player, { confidence? })`** rates a player over the `PlayedMatch`es it played, named as the records' `White` and `Black` tags name it. It returns `counts` (wins, draws, losses) and `paired`, the Elo over the seat-swapped pairs. Two matches are a pair when they start from the same position under the same rules (the records' `QCRuleset` tag, which every record must have), against the same opponent, with the seats swapped. A match the ply limit stopped counts as a draw, and an aborted match is refused.
- **`eloFromGames({ wins, draws, losses }, { confidence? })`** rates independent games, and **`eloFromPairs(counts, { confidence? })`** rates seat-swapped pairs from five counts: how many pairs scored 0, 0.5, 1, 1.5 and 2 points. Both return `{ games, score, scoreError, elo, eloLow, eloHigh, confidence }`, with an adjusted Wald interval that keeps its width at a perfect or zero score. Games from one opening aren't independent, so when openings repeat, rate the pairs. The options type for all three is `EloOptions`, as in `eloFromGames(counts, { confidence: 0.99 })`.

Each function throws for input it can't use. The strength paper's section "Comparing players" gives every formula and refusal.

## Records, randomness and conformance

### Where randomness lives

The engine draws each measurement, and the record keeps its outcome on the move (`.m1` passed, `.m0` failed). Replaying a record forces every recorded outcome, so a game replays to the same position every time. A game is reproducible from its record, not from a generator, which is also how it works when the measurements come from quantum hardware. A program that needs runs it can repeat from a seed draws each outcome itself: it asks `chance` for the pass probability, draws from its own generator, and gives `apply` the outcome. For the ending it gives `apply` `endingMeasurement: { numbers }`, numbers from its generator in [0, 1). A program can't tell before a move how many squares its ending would measure, so it gives 64 numbers, one for each square, with every move.

### Reading and checking a record

Every match gives its record as `pgn`, and the explorer's `record()` writes one. A record carries the `QCFormat`, `QCRules` and `QCRuleset` tags, every move with its measurement outcome, the outcomes of an ending by measurement (`QCEnding`), and `FEN` and `QCSetup` when the game didn't start from the usual position. A match that stopped (`max_ply`, `abort`) has the result `*`.

```typescript
import { readFileSync } from "node:fs";
import { parsePgn, pgnPosition, readRecord } from "@quantum-native/quantum-chess-sdk";

const pgn = readFileSync("game.pgn", "utf8");  // a record, such as a match's pgn
const game = parsePgn(pgn)!;                 // null for text that isn't a record
console.log(pgnPosition(game));              // its start and moves, as a QChessPosition
const { explorer, moves, endingMeasurement } = await readRecord(pgn);   // refuses a record that doesn't replay
```

`readRecord` replays the record, and refuses it with the code `bad_start` if a move is illegal, an outcome impossible, or the result wrong. It gives an explorer at the record's start, and the record's moves with their outcomes to apply.

### Checking this build against the rules

```typescript
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { SDK_SPEC, checkReferenceGames } from "@quantum-native/quantum-chess-sdk";
import { checkTestVectors } from "@quantum-native/quantum-chess-sdk/node";

const reference = (name: string) =>
  JSON.parse(readFileSync(createRequire(import.meta.url).resolve(`@quantum-native/quantum-chess-sdk/reference/${name}`), "utf8"));

const games = await checkReferenceGames(reference(`qc-rules-${SDK_SPEC.rulesVersion}-reference-games.json`));
const vectors = await checkTestVectors(reference("qc-sdk-1.0-test-vectors.json"));
console.log(SDK_SPEC, games.length === 0 && vectors.length === 0 ? "conforms" : { games, vectors });
```

The reference games are published with the rules. `checkReferenceGames` replays each one with its recorded outcomes and compares every position: pieces, probabilities (within 1e-9), counters, castling, every legal move, and measured endings. It resolves to the first difference in each game, or an empty list.

The test vectors check what the specification adds to the rules: the action index, the observation planes, the legal moves and square pairs of a set of positions, whole bridge sessions line by line, and the strength paper's statistics. Their expected values were written from the specification, the strength paper, the rules and the PGN paper, without reference to the SDK's code, except some bridge lines. Those were copied from the SDK's own bridge and then checked by hand against the same texts. `reference/qc-sdk-test-vectors.md` describes the file's layout and lists those lines. `checkTestVectors` resolves to every case that differs, or an empty list. Another implementation can check itself against both files.

### What a result cites

`SDK_SPEC` holds the SDK release, the rules version, the PGN version, the engine's SHA-256, and the versions of the observation planes, the action index, the bridge protocol and the bot protocol. A published result names the first four, the others it used, and, when it played the reference bot, the bot's build (`REFERENCE_BOT_BUILD.build`). A rating's `report` holds all of these. Publish the games' records too.

## Driving the engine yourself

Most bots implement `chooseMove` and let the match own the engine. For an analysis tool or a test harness, `createPositionExplorer` builds an explorer from a position string, the same one the app shows (FEN, setup moves and history):

```typescript
import { createPositionExplorer } from "@quantum-native/quantum-chess-sdk";

const explorer = await createPositionExplorer(
  "position fen 2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1 setup g8^f8h8 d8^d7g8",
);
const moves = explorer.view.legalMoves;            // the legal moves of the side to move
explorer.apply(moves[0]);                          // try a move; undo() takes it back
console.log(explorer.evaluate());
explorer.dispose();
```

`createPositionExplorer` takes a position string or a `QChessPosition`, and an optional `{ ruleset, maxPly }`, with the ruleset by name. An unknown name throws a `RangeError`, and without one the rules are standard play.

Setup moves build quantum state before the game starts. They are not game moves, and the FEN's active color decides whose turn it is.

`parsePositionString(text)` reads a position string and `gameDataToPositionString(gameData)` writes one. `positionPly(position)` is a position's ply: its FEN's, plus one for each move of its history. `moveStringToChoice(text)` reads a move string into a move object, and returns `null` for text that isn't one.

## Playing your bot in the game

### Upload a file

Write a JavaScript module whose default export is your bot:

```javascript
// my-bot.js
export default {
  name: "My First Bot",
  async chooseMove(view) {
    const moves = view.legalMoves;
    return moves[Math.floor(Math.random() * moves.length)];
  },
};
```

In the game's setup for a game against the computer, pick **Your engine** as the opponent (a Premium feature), then **Upload File**, and choose your `.js` file. Your bot plays as the opponent. Edit the file and upload it again to iterate. **URL** takes the module's URL, an HTTP endpoint or a WebSocket address instead.

### A bot on a server

The game sends the bot each position and plays the move it answers, so the server can be written in any language. It speaks the **bot protocol, version 1**, which the specification's section "Bot protocol, version 1" defines. The npm package's `HttpPlayerAdapter` and `WebSocketPlayerAdapter` speak it too, so the same server plays the matches you run yourself ([A bot in another language](#a-bot-in-another-language)). `SDK_SPEC.botProtocol` is the version, 1.

In this section the **player** is the side that calls your server: the game, or the npm package's `HttpPlayerAdapter` or `WebSocketPlayerAdapter`. Your bot is the **server**.

Every message is a JSON object, and every message the player sends has `"protocol": 1` and a `type`. Each turn asks the server for a move with a turn request, here Black's first turn after `b1^a3c3`, shortened at each `...`:

```
{"protocol": 1, "type": "chooseMove",
 "position": "position fen rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1 moves b1^a3c3",
 "ruleset": "split merge", "sideToMove": "black",
 "board": {"pieces": ["R", ".", "B", ...], "probabilities": [1, 0, 1, ...]},
 "legalMoves": ["a7-a6", "a7-a5", "b7-b6", ...], "refusedMoves": [],
 "clock": null, "timeoutMs": 30000}
```

- `position` is the game's position string, its moves with their outcome marks. It alone fixes the quantum state.
- `board` holds each square's label (`"."` for none) and probability, a1 to h8.
- `legalMoves` holds the legal moves' move strings, without outcome marks, in the order of `view.legalMoves`.
- `refusedMoves` holds the moves the match refused or the engine failed on in this turn, empty on its first ask. The match asks again after a refusal, so the server picks a move not in it.
- `clock` is `{ remainingMs, incrementMs, opponentRemainingMs }`, or `null` in a game without a time control.
- `timeoutMs` is how long the player waits for the answer. On a clock the turn ends sooner when `clock.remainingMs` runs out first, so a server that searches fits its search in the smaller of the two.

The server answers with `{"move": "<move string>"}`, a legal move in any spelling of the rules' notation and without an outcome mark, since the engine draws the outcome. A server that has no move to give answers `{"error": {"code": "<code>", "message": "<message>"}}` in its own code and words.

**HTTP.** Each turn is one `POST` of the turn request to the server's URL, with `Content-Type: application/json`, and with `Authorization: Bearer` and the player's `authToken` when it has one. The server answers with its reply as the body, and needs no state between turns. When the player stops waiting, at its timeout or when the match gives the turn up, it closes the connection. The game runs in a browser on another origin, so the server answers the browser's CORS check too:

```python
from flask import Flask, request, jsonify
import random

app = Flask(__name__)

@app.after_request
def allow_the_game(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
    return response

@app.route("/move", methods=["POST"])
def choose_move():
    turn = request.get_json()
    if turn.get("protocol") != 1:
        return jsonify(error={"code": "unsupported_protocol", "message": "this server speaks protocol 1"}), 400
    moves = [m for m in turn["legalMoves"] if m not in turn["refusedMoves"]] or turn["legalMoves"]
    return jsonify(move=random.choice(moves))

app.run(port=8080)
```

**WebSocket.** The connection stays open, so the server can think during the opponent's turn. Each match has its own socket: the player opens it before the first move and closes it after the `gameOver`. The player sends:

- `{"protocol": 1, "type": "hello"}` before the first move. The server answers with the same hello.
- Turn requests, each with a `requestId`: 1 for the first, and one more for each later one, a turn asked again included. The server's answer carries the same `requestId`.
- `{"protocol": 1, "type": "opponentMove", "move", "position"}` after each of the opponent's moves: `move` with its outcome mark, and `position` the position string after it.
- `{"protocol": 1, "type": "cancel", "requestId"}` when it stops waiting for a turn, at its timeout or when the match gives the turn up, so the server can stop working on it.
- `{"protocol": 1, "type": "gameOver", "result", "reason"}` at the end.

The server answers the hello and the turn requests, and nothing else.

**Errors.** A player that gets no move from its server throws a `QCBotError`, and the match ends with `player_exception` and the other side's win. The error's message starts with its `code`:

| `code` | The player got no move because |
|---|---|
| `bot_timeout` | no answer, or no hello, came within the timeout, 30 seconds unless set |
| `bot_unreachable` | the request couldn't be made, or the socket couldn't open |
| `bot_http_status` | an HTTP answer had a status other than 2xx and no error object in its body |
| `bot_bad_reply` | an answer isn't a JSON object, has no `move` string, or holds one that doesn't read as a move or that carries an outcome mark; or the server's hello is missing or of another protocol |
| `bot_error` | the server answered with an error object, whose code and message follow in the error's message |
| `bot_disconnected` | the socket closed before the answer or the hello came, or the player was disposed, or the match ended, while it waited |

A move string that reads as a move but isn't legal is an illegal move, and the match ends with `illegal_move`.

## Reference

Appendix A of the specification and Appendix A of the strength paper list every name the main and Node entries export, with their signatures. The semver promise covers those names and the members their declarations list, and nothing else. `QCPlayer`'s `quantumEnabled` and the view's `rules` are outside it and may change in a minor release. This section gives the fields a bot reads most.

**`QCPlayer`**: `name`, `chooseMove(view, explorer, clock, signal)`, which returns a move or a promise of one, and the optional `author`, `description`, `quantumEnabled` (whether it may split and merge; default true, and `false` narrows the player's own view to standard moves only), `initialize()`, `onOpponentMove(move, view)`, `onGameOver(result)` and `dispose()`. A match calls `initialize` before the first move, `onOpponentMove` after each of the opponent's moves, and `onGameOver` at the end, to each player it started. It leaves `dispose` to the code that made the player.

**`view.legalMoves`**: one list of move objects. Each has `piece`, the mover's label; `notation`, the canonical move string without an outcome mark; `measures`, whether the move makes a measurement; and `measuresSuperposition`, whether that measurement reads a square in superposition. The list holds the standard moves, then the splits, then the merges, and a promotion once for each piece. `view.legalMoves.filter((m) => m.type === "split")` gives the splits. The specification's section "Legal moves" gives the order, and says when a split's two target orders are one move.

**A move's record** (`view.moveHistory`, a match's `moveHistory`): `moveString`, the canonical move string with its outcome mark; `ply`, counted from the starting FEN, so White's moves have even plies; `wasMeasurement`; `measurementPassed`, false for a failed move; `measurementPassProbability`; and, on a match's moves, `meta`. The match keeps only the fields `QCMoveMeta` declares, and of those only the ones it can read whose values have the declared type. It keeps no `meta` when the notes can't be read or have no string `source`. A move's notes never change whether or how it is played.

**`view.gameData.board`**: `pieces` (64 labels, upper case for White, `.` for none), `probabilities` (64), `ply`, `castleFlags` (1 White kingside, 2 White queenside, 4 Black kingside, 8 Black queenside), `enPassantSquare` (-1 for none) and `fiftyCount`. The board is read from the quantum state after each move. The position (`gameData.position`) alone determines the state.

**`explorer.pairs()`**: each pair of squares in superposition, `{ a, b, p00, p01, p10, p11, phase }`, with `a < b`, `p10` the chance that only `a` is occupied, and `phase` `{ radians, magnitude }` or `null`. P(a occupied) is `p10 + p11`. Each call reads the pairs at the explorer's position, one simulator query per pair.

## Learn Quantum Chess

New to Quantum Chess? Learn the rules and strategy at [chess.quantumnative.io](https://chess.quantumnative.io). Join the community on [Discord](https://quantumnative.io/discord).

The full rules are published as a technical note, [Quantum Chess rules](https://doi.org/10.5281/zenodo.24017571), with reference games you can check an engine against. The format for recording a game is published as [Quantum Chess PGN](https://doi.org/10.5281/zenodo.24019397). These links go to every version of each; this release implements version 1.0 of both, [10.5281/zenodo.24017572](https://doi.org/10.5281/zenodo.24017572) and [10.5281/zenodo.24019398](https://doi.org/10.5281/zenodo.24019398).

This SDK is specified in [Quantum Chess SDK](https://doi.org/10.5281/zenodo.24696326), and its statistics and reference bot in [Measuring Quantum Chess bot strength](https://doi.org/10.5281/zenodo.24696616). These links also go to every version of each; this release implements version 1.0 of both, [10.5281/zenodo.24696327](https://doi.org/10.5281/zenodo.24696327) and [10.5281/zenodo.24696617](https://doi.org/10.5281/zenodo.24696617).

## License

Three licenses cover this package and its repository. [LICENSE.md](LICENSE.md) has the full text.

| What | License |
|---|---|
| The engines, every `.wasm` file | Quantum Native Engine License 2.0 |
| Reference games and test vectors, in `reference/` | CC BY 4.0 |
| The reference bot's strength run, in `research/reference-bot/`: its games, openings and results | CC BY 4.0 |
| SDK code and everything else | MIT |

The engines are built from closed source. You may use them, copy them and share them unmodified, free of charge, for any purpose, within three limits:

1. **No competing products.** Nothing you offer to others may use the engines to let people play Quantum Chess or any other game, or to stand in for a Quantum Native product, Quantum Forge included.
2. **No reverse engineering.** Running the engines and studying what goes in and what comes out is fine.
3. **No changes** to the engine files.

Building, training, running and sharing AI players, bots and analysis tools is what the SDK is for. What you make and learn with it is yours to publish. For anything the limits rule out, write to licensing@quantumnative.io.

The engines include open-source code, listed with its licenses in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Trademarks

QUANTUM CHESS® is a registered trademark of Christopher Cantwell (U.S. Reg. No. 5,242,360), used under license by Quantum Realm Games LLC. Quantum Native and Quantum Forge are trademarks of Quantum Realm Games LLC, doing business as Quantum Native. The licenses in this package grant no right to these names or logos, to the official app and its services (ranked play, tournaments, puzzles, multiplayer), or to official content. You may use the names to say accurately what your work uses or is about. Branding a product, service, event or tournament with them requires a license from licensing@quantumnative.io.
