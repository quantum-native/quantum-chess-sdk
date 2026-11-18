# Changelog

## 1.0.0 (2026-11-12)

**Rules 1.0 and PGN 1.0.** The SDK now implements the published Quantum
Chess Rules 1.0 and reads and writes Quantum Chess PGN 1.0. The engine replays
every one of the rules' reference games exactly. It is a later build than
the one they were exported on, with two fixes that change none of their
positions: a split or merge slide the move size limit allows no longer
throws part way through, and a move tried and undone inside another
undone move no longer leaves the quantum state wider.

**New for research:**

- `SDK_SPEC` names the rules version, the record format version and the
  SHA-256 of the shipped engine, so a published result can say what it ran on.
- `checkReferenceGames` replays the reference games published with the rules
  and compares every position: pieces, probabilities within 1e-9, counters,
  castling, every legal move and measured endings. The games ship in the
  package under `reference/` and resolve as
  `@quantum-native/quantum-chess-sdk/reference/qc-rules-1.0-reference-games.json`.
- A match's record is PGN 1.0, with the `QCFormat`, `QCRules` and
  `QCRuleset` tags, every measurement outcome and the measured ending.
  `QCEnv.fromRecord` replays a record and refuses one with an illegal move,
  an impossible outcome or a wrong result.
- Explorer `undo()` is now exact across measurements, so both branches of a
  measurement can be searched on one explorer.
- A move that ends the game ends it in the explorer too. `explorer.ending`
  gives the reason and the odds of each result; for 50-move and repetition
  the odds are exact and nothing is drawn, so a search stays deterministic.
  The ended position has no legal moves, and `undo()` reopens it.
- 50-move and threefold repetition end the game by measuring the board, as
  the rules say, and the result comes from that measurement.
- `QCEnv`, a step-at-a-time environment: legal actions as indices,
  observations as 21 planes of 64 floats, the exact odds of a move's
  measurement before it is drawn, undo across measurements and measured
  endings, clone, and fixed outcomes for search. The encodings are
  versioned (`OBSERVATION_VERSION`, `ACTION_VERSION`).
- Every measured move in a match's history carries
  `measurementPassProbability`, the exact odds it had.
- Statistics for comparing players: `eloFromGames` and `eloFromPairs` with
  adjusted Wald intervals that keep their width at a perfect score.
- The confidence level is an options object, `{ confidence? }`, in
  `eloFromGames`, `eloFromPairs` and `eloFromMatches`; the type is
  `EloOptions`.
- `eloFromGames` and `eloFromPairs` refuse a count that isn't a whole number
  0 or more, and `eloFromPairs` refuses anything but five counts.
- The reference bot's 50 openings ship in the package as
  `reference/reference-bot-openings.json`.
- `QCEnv` no longer runs the engine out of memory on long games; it used to
  fail around ply 159.
- `view.pairs` gives a player the joint occupancy and relative phase of
  every pair of superposed squares.
- `playMatch` returns the game's PGN 1.0 record and can start from setup
  moves.
- A Node entry, `@quantum-native/quantum-chess-sdk/node`:
  `playMatchesInParallel` plays many matches across worker threads;
  `createReferenceBot` is one pinned aqaqaq build (`REFERENCE_BOT_BUILD`)
  at a fixed depth and engine seed with a one-ply king guard, reading no
  clock, so a result against it can be reproduced on any machine, with
  measured strength at depths 1 to 4 in the rating paper's table; and the bridge
  (`quantum-chess-sdk-bridge`) lets other languages drive the SDK over a
  pipe.
- `research/` in this repository holds the scripts and the 600-game strength
  run behind the measurements the SDK and rating papers report. The npm package doesn't
  ship it.
- A Python package, `quantum-chess-sdk` on PyPI, drives the bridge. It
  carries no engine and is under the MIT License. Its `install` command
  installs an SDK 1 release.
- The environment's `reset()` and `clone()` build the new game before
  touching the old one, so a refused start leaves the environment as it
  was. `legalActions()` lists a split to two empty squares once, with the
  lower-numbered target first.
- `playMatch` checks its starting position under Rules 1.0, and the record
  it writes carries the setup the engine played.
- Conformance never counts a NaN, infinite or out-of-range probability as a
  match. The bridge sends observations little-endian on any host.
- `moveStringToChoice` reads a move string into a move object, and
  `view.legalMoves.choices` lists every legal move as one, ready to return:
  a promotion once for each piece it can become, so a bot that picks from it
  never plays a promotion without its piece.
- The SDK specification's test vectors ship in the package as
  `reference/qc-sdk-1.0-test-vectors.json`, with a note on their layout
  beside them. They cover the action index, observation planes, legal moves
  and pairs of a set of positions, whole bridge sessions and the statistics.
  Their values were written from the specification without the SDK's code,
  except some bridge lines taken from the bridge and checked by hand, which
  the note lists. `checkTestVectors`, in the Node entry, runs them.
- `SDK_SPEC` also names the SDK release (`sdkRelease`) and the versions of
  the observation planes, the action index and the bridge protocol.
- A refused move says why. The environment, the explorer and the bridge
  share five names: `game_over`, `illegal_move`, `no_measurement`,
  `impossible_outcome` and `size_limit`. A rider the ruleset doesn't allow
  is an `illegal_move` in all three, and `chance` refuses what `step`
  refuses. An explorer's refused `apply` returns `success: false` with a
  `refusal`, and one that fixed an outcome the position can't give is
  refused instead of played.
- The bridge reads a move string against the board, so a string with the
  wrong piece letter is an `illegal_move`, and it accepts a start written
  without the word `position`.
- The bridge's `record.read` refuses a record with no `QCFormat` tag, one
  whose `Variant` isn't `Quantum`, and one played under a rules version
  whose first number isn't 1.
- `playMatch` takes `signal`, an `AbortSignal`. Aborting it stops the match
  with the reason `abort`, and a signal aborted before the start asks no
  player for a move. A stopped match has no winner even when its player
  gives up with an error. A job of `playMatchesInParallel` takes no signal,
  since one can't cross to a worker thread.
- An explorer's view carries the game's history, followed by the moves
  applied on the explorer. A measuring move's record there has its
  `measurementPassProbability`.
- A match releases every simulation it makes when a game
  ends. A step whose ending measurement fails leaves the environment's game
  as it was.
- A step can fix the outcomes of an ending by measurement with `ending`, a
  list of `{ square, outcome }` in square order, as a step reports them, so a
  recorded game replays to its recorded end; the bridge's `env.step` and
  Python's `Env.step` take it too.
- `QCEnv.fromRecord(pgn)` and the bridge's `record.read` read a record into
  its start, its moves with their action indices and outcomes, and its
  ending. The specification now says what `env.record` writes.
- `explorer.chance(choice)` gives a move's measurement odds before it is
  played, as the environment's `chance` does.
- `eloFromMatches(matches, player)` rates a player from played matches: its
  counts, and the Elo over the seat-swapped pairs its matches make.
- A match no longer writes the board to the console when a king is captured.
- The statistics refuse inputs that give no answer: `eloFromGames` and
  `eloFromPairs` for counts that sum to 0.

**Breaking:**

- Node 22 or later.
- A match's result is `result`, `"white_win"`, `"black_win"` or `"draw"`,
  the words the environment and the explorer's odds use (was `winner`,
  `"white"`/`"black"`/`"draw"`). A match stopped with the reason `abort` or
  `max_ply` has `result: null`. An aborted match is a failed game; a
  ply-limit stop is one you count as you choose, and say how.
- One measurement outcome: the explorer fixes one with `outcome: "m1"` or
  `"m0"`, as a step does (was `forceMeasurement: "pass"`/`"fail"`), and its
  result's `measured` is `wasMeasurement`, as on the move record. `QCMoveRecord.wasBlocked` is gone;
  a failed move has `measurementPassed: false`. The explorer's ending odds
  are `{ white_win, black_win, draw }`.
- A step's result holds the move's record and no longer repeats it:
  `measured`, `passed` and `passProbability` are gone, read
  `move.wasMeasurement`, `move.measurementPassed` and
  `move.measurementPassProbability`. The bridge's step reply uses those
  three names too, and its state's `ply` is `pliesPlayed`, as is the
  environment's getter.
- One refusal type, `QCRefusal`, and one error, `QCRefusalError`, replace
  `QCMoveRefusal`, `QCEnvRefusal` and `QCEnvError`. `playMatch` rejects an
  unreadable start, or one that doesn't replay, with `QCRefusalError` of
  code `bad_start`.
- A record's `Site` is `chess.quantumnative.io`, and its `Event` is the
  event the caller names, or PGN's `"?"` when none is given. The bridge's
  `env.record` and Python's `Env.record` take an optional `event`.
- A start's FEN is checked in every field, not only the board: six fields,
  side to move `w` or `b`, castling `-` or `KQkq` in that order, en passant
  `-` or a square on rank 3 or 6, and whole-number counters with the move
  number 1 or more. Anything else is `bad_start`, in the environment, the
  bridge and `playMatch`.
- `playMatch` takes the ruleset by name, `ruleset: "split merge"`, in place
  of `rules` and `classicalOnly`, and one `start`, a position string or a
  `QChessPosition`, in place of `startingFen`, `setupMoves` and `history`.
  A start's recorded ending measurement is kept, not drawn again. `QCEnv`
  takes `ruleset` by name too, and the view has `ruleset`.
- A FEN alone is a position string. `parsePositionStringOrFen` is gone.
- A ruleset name is written one way, its words in order with single spaces.
  `" split  merge"` is refused, by `playMatch`, `QCEnv` and the bridge's
  `bad_ruleset`. `createPositionExplorer` takes `ruleset`, a name, in place
  of `rules`, and
  `CLASSICAL_RULES` is no longer exported.
- The tournament runner is gone: `QCTournamentRunner`, its types,
  `computeStandings` and the pairing functions. Two of its four formats never
  ran. Play the games with `playMatchesInParallel` and rate each pair of
  players with `eloFromMatches`.
- A player that throws while choosing ends the match `player_exception`,
  whatever the error. The reason `oom` is gone; the match diagnostics still
  say `search_oom` when the search ran out of memory.
- `createReferenceBot` takes only `depth`, `seed` and `name`. `quantum`,
  `maxTimeMs` and `wasmDir` made a bot that wasn't the reference bot.
- An explorer's `apply` result no longer has `explorer`: it was always the
  explorer you called. `evaluate()` no longer has `isCheckmate` and
  `isStalemate`; read the explorer's `ending`.
- `QCMoveRecord.notation` is gone. It always equalled `moveString`.
- `QCEnv.encodeAction` is gone; call `encodeAction`. `playMatch` no longer
  takes `moveDelayMs`.
- The main entry exports what the SDK specification's Appendix A lists, the
  helpers it names and the types their signatures use, and no longer
  re-exports the core and quantum packages: 29 runtime names, down from 242.
  Gone among others: `SDK_RELEASE` and `BRIDGE_PROTOCOL` (read `SDK_SPEC`),
  `QCMatchRunner` (call `playMatch`), the human, HTTP, WebSocket, worker and
  xboard player classes and `loadCustomAI` (write a `QCPlayer` whose
  `chooseMove` calls your bot), the king guard's helpers, the ruleset tag
  helpers, `StackExplorer`'s classes and `createStackExplorer`.
- The engine is no longer exported: `QCEngine`, the quantum adapter,
  `loadQCGameModule`, `createAnalysisEngine` and `DEFAULT_RULES`. Open a
  position with `createPositionExplorer` or `QCEnv`. `checkReferenceGames`
  and `checkTestVectors` load the engine themselves and resolve to their
  mismatches, the bridge's `BridgeSession.create()` starts a session, and
  `QCEnv.create` no longer takes `quantumFactory`.
- `PureSDKAdapter`, the bundled search bot, is gone. Its moves hung on a
  time limit, so they depended on the machine; the reference bot is the
  opponent a result is measured against.
- Also gone: `checkGameRecord` and `RecordRefusedError` (use
  `QCEnv.fromRecord`), `matchRecordPgn` (a match returns its `pgn`),
  `rulesForRuleset`, `legalChoices` (read `legalMoves.choices`), the action
  index's `ACTION_*_BASE` offsets, the conversions `scoreFromElo`,
  `eloFromScore`, `normalQuantile` and `pairCounts`, and, from the Node
  entry, `NodeXBoardAdapter`, `REFERENCE_BOT_POLICY`,
  `REFERENCE_BOT_STRENGTH`, `verifyReferenceBotBuild` (the bot checks its
  build when it starts), `BridgeRequestError` and `TEST_VECTORS_FORMAT`.
- The bridge's `record.check` is gone: `record.read` refuses the same
  records with `bad_start`, and Python's `check_record` calls it.
- The bridge refuses a move string that carries an outcome mark, `.m1` or
  `.m0`, with `bad_move`: give a step's outcome as `outcome`. A step's reply
  still writes the mark on `move`. `hello` no longer repeats the versions in
  `spec`, and has no `defaultRuleset`.
- The coherence a square pair reports is null below the rules' ε (was 1e-6).
- The clock starts with the game's first move, so nobody is charged for the
  think before it, and the increment is added in full after each move, with
  no cap. A time control is `{ initialSeconds, incrementSeconds }`.
- A bridge error is `{"code", "message"}`, where it was a string. The Python
  client's `BridgeError` carries the code as `code`.
- An explorer's `undo()` returns whether it took a move back.
- An explorer's `depth` counts the moves applied on it and not undone. It is
  0 on a new explorer and on a new fork. `StackExplorer.undoDepth` is gone;
  read `depth`.
- A player that returns no move object loses by an illegal move.
- Game endings and goals use the rules' words. `QCGameResult.reason` and
  the environment's `reason` say `king_capture` (was `checkmate`) and
  `no_legal_move` (was `stalemate`), and `RulesConfig.objective` is
  `"king_capture"` (was `"checkmate"`). `currentObjective` and
  `withCurrentObjective` read a stored rules object that still has the old
  name.
- Riders follow Rules 1.0. A phase rotation is `.p<degrees>` (`.p90` for a
  quarter turn, was `.p1`), and `.a<millidegrees>` is gone. A split share is
  `.s<percent>` (`.s25`, was `.s2500`).
- `QCMoveChoice`'s riders are the notation's numbers: `phaseDegrees`, whole
  degrees (was `phaseQuarters`, quarter turns), and `sharePercent`, a whole
  percent (was `splitFraction`, a fraction). A rider that isn't a whole
  number is an illegal move, where it used to be rounded.
  `normalizeSplitFraction`, `SPLIT_FRACTION_SCALE`, `STANDARD_SPLIT_FRACTION`,
  `PHASE_MILLIDEGREES_PER_QUARTER` and `phaseQuartersToMillidegrees` are
  replaced by `normalizeSplitShare`, `SPLIT_SHARE_SCALE`,
  `STANDARD_SPLIT_SHARE`, `PHASE_DEGREES_PER_QUARTER` and
  `phaseQuartersToDegrees`.
- `RulesConfig.allowCastling` is gone. Castling is always part of the rules.
- `QCMoveChoice` no longer takes `_forceMeasurement`. Only the code that
  builds a match fixes outcomes, through `QCMatchConfig.forcedOutcome`.
- `createExplorer` and `QCExplorerImpl` are gone; use `createPositionExplorer`.
- `QCExplorer` has an `ending` property, and `QCPositionEval` an `ending`
  field. An explorer you write yourself must provide it.
- A parallel match job fixes outcomes with `options.forcedOutcomes`, a
  record from ply to outcome, since a function can't cross to a worker
  thread. A job that can't be sent is refused before any match starts.
- `isFiftyMoveDraw`, `pgnToMoveStrings`, `applyClassicalShadowMove` and the
  incremental `zobrist*` helpers are gone. Read a record's position with
  `pgnPosition`.
- A match with no `maxPly` has no ply cap. `createGameRunner().playMatch`
  still caps bot games at `BOT_MATCH_MAX_PLY` (500) unless told otherwise.

**License.** The engines are now under the Quantum Native Engine License
2.0, which replaces version 1.0's list of allowed purposes. You may use the
engines, copy them and share them unmodified for any purpose, within three
limits: no competing products, no reverse engineering, no changes to the
engine files. A competing product is anything offered to others that lets
people play Quantum Chess or any other game, or that could stand in for a
Quantum Native product. What you make and learn with the engines is yours
to publish. Sharing is no longer tied to the whole npm package, so a bot can
carry the engine in a bundle, a container or an archive. `LICENSE.md` now
says which license covers each kind of file, and names the reference games
and test vectors as CC BY 4.0. The SDK code stays MIT.

**Open-source notices.** The package now ships `THIRD-PARTY-NOTICES.md`, with
the copyright and license text for the open-source code inside the engines
and their loaders: Arasan and Eigen in the reference bot's engine, and the
Emscripten runtime and musl in both engines.

## 0.7.0 (2026-09-24)

**Universal QC riders.** A phase rotation can now take any angle, and a split
or merge can take a strength. Both are gated by the rules:
`UNIVERSAL_QC_VARIANT` turns them on (`phaseAnyAngle`, `allowSplitStrength`).
`QCMoveChoice` gains `splitFraction` on splits and merges. A split's first
iSwap, from the source to `targetA`, runs at that fraction. A merge's iSwap
with `sourceA` runs at minus that fraction, so a merge at a strength undoes
a split at that strength. In notation, `.a<millidegrees>` is an angle that
is not a whole quarter turn and `.s<n>` is a strength of n/10000, e.g.
`g1^f3h3.s2500.a45000`. Whole quarter turns are still `.p<k>`. New helpers:
`formatRiderSuffix`, `normalizePhaseQuarters`, `normalizeSplitFraction`,
`isWholeQuarterPhase`.

**Breaking: a fraction of a quarter turn is refused, not rounded.** Under
rules without `phaseAnyAngle`, `phaseQuarters: 1.4` used to play as 1; it now
fails with an error.

**A simulator failure is an Error.** If the simulator throws part way
through a move, the engine undoes the move and throws an Error that names
the failure. If the undo fails too, the Error names both and says the
simulator no longer holds the game's position, and `undoMove` reports its
own failures the same way. Before, a bare number could arrive.

**Breaking: `QuantumChessAdapter` has two more methods.** `stateSizeBound(move)`
and `maxStateSize()`. The engine refuses a move whose entangled state could
pass the simulator's cap of 100,000 basis states, instead of letting the
simulator throw part way through the move. Custom adapters must implement
both. A move refused this way returns an error and the player may try again;
an AI that keeps offering a refused move ends the match as a draw after
three tries.

Also new: `takebackAllowedInMode`, `takebackAllowedForGame` and
`takebackPlyCount` for agreed takebacks, and `SerialQueue`, which the module
worker player now uses so concurrent engine requests run one at a time.

**License.** `LICENSE.md` now names the engine binary wherever it appears,
including `src/quantum/wasm/qc-game.wasm` in this repository and its history.
Versions 0.2.3 to 0.5.0 shipped the engine binary with MIT metadata; they are
deprecated.

## 0.6.0 (2026-09-04)

**License: the package is now explicitly split-licensed.** The TypeScript
and JavaScript in this package stay MIT. The engine binary
(`dist/wasm/qc-game.wasm`) is proprietary, built from closed source, and
licensed under the Quantum Native Engine License for community AI
development: building and running AI players and analysis tools for Quantum
Chess, entering the official app and sanctioned events, and personal,
educational or research projects that are not themselves a product. Powering
another game, product or service with it needs a separate license. Read
[LICENSE.md](LICENSE.md); `package.json` now says `SEE LICENSE IN
LICENSE.md` instead of `MIT`. The licensor is Quantum Realm Games LLC, doing
business as Quantum Native, and governing law is California.

**Breaking: `ALCHEMY_SEASON_1_VARIANT` is gone.** A league season is data on
the server, not a constant in the SDK. Build the variant from the gates the
active-season query reports with `variantFromSeasonGates(variantId, gates)`;
`VariantGates` is `{ allowSplit, allowMerge, allowPhaseRotation }`.

**Breaking: `detectKingCapture` can return `"draw"`.** One measurement
removing both kings is mutual annihilation and a draw, not a white win.
Callers that switch on the result need the new case.

Game-end reasons grew two values: `"measurement"` (a collapse removed the
losing king without the move landing on him) and `"annihilation"` (both
kings gone). `"checkmate"` now means the winning move took the king off his
square.

Move records carry three optional fields: `capturedPiece` (the symbol the
move took), `moverWasSuperposed`, and `slidThroughSuperposed`.

`QCMatchConfig.clocks` (`{ whiteMs, blackMs }`) starts a match with the
remaining time of a game in progress instead of the time control's initial
time. `takebackPlyCount(ply, requester)` says how many plies an agreed
takeback rewinds. `isOnlineHumanMode` and `slidePathSquares` are exported.

## 0.5.0 (2026-08-15)

Pi/2 phase rider on moves and a split rules config. Shipped without a
changelog entry; see the tag.

## 0.4.1 (2026-08-10)

Engine glue rebuilt without dynamic code evaluation. Shipped without a
changelog entry; see the tag.

## 0.3.0 (2026-07-30)

Explorer correctness. Every fix here changed behaviour that previously looked
successful while being wrong, so read the breaking change before upgrading.

**Breaking: `apply()` now always applies the move.**

A move that would collapse a superposition used to return `success: true`
while applying nothing and pushing no undo entry, leaving the caller to
re-apply it with `forceMeasurement`. It now applies like any other move, with
a random outcome unless `forceMeasurement` picks a branch.

`measurementPassProbability` is no longer a signal that nothing happened — it
is now reported on any measuring move, including forced ones (where it used to
be `undefined`). If your code treats that field as "this was only a probe" and
skips the `undo()`, it will now leak undo entries. The rule is simply:

```ts
const r = explorer.apply(choice);
if (r.success) { /* the move was applied — pair it with exactly one undo() */ }
else           { /* nothing changed — do NOT undo */ }
```

- **Undo across a measurement now restores the quantum state.** It previously
  restored the board but not the amplitudes: a piece split 50/50 came back
  fully collapsed onto one square. The board cache reported the superposition
  as restored, so nothing looked wrong — but any search exploring both
  measurement branches evaluated its second branch from a position that never
  existed. Undo now replays the position when a measurement could have
  collapsed something. Expect roughly 25-50% less search throughput; this is
  the cost of the branches being real.
- **Fixed pieces vanishing after a classical move followed by a quantum one.**
  The explorer updated the board itself for classical moves without telling the
  simulator, so the next move through the engine re-read the board from a
  simulator that never saw those moves and pruned the pieces away —
  `success: true`, pieces gone.
- **The explorer now rejects illegal moves.** On a fully classical position it
  used to write any standard move straight onto the board and report success.
- **Fixed a memory leak in long games and searches.** Rejected moves leaked
  engine undo state, and a committed game's undo state was never released, both
  of which pin retired quantum properties in the engine.
- The bundled reference AI now weights measurement branches by their real
  probability instead of a hardcoded 0.5.

## 0.2.5 (2026-07-07)

- Fixed two engine crashes that killed real matches ("function signature mismatch"
  wasm traps): a dangling property after forced-fail measurement exploration, and a
  use-after-free in nested undo-frame rollback. Any AI exploring both measurement
  branches (including the bundled reference AI) was affected.
- Added a full-match release gate to the test suite.

## 0.2.4 (2026-07-06)

- Type cleanups in the bundled engine bindings. (Both 0.2.3 and 0.2.4 crash in
  real matches — upgrade to 0.2.5.)

## 0.2.3 (2026-06-22)

- Replaced the legacy port adapter with the bundled WASM engine.

## 0.2.2 (2026-04-27)

- Test suite and CI publish workflow.

## 0.2.0 / 0.2.1 (2026-04-21)

- Initial public release: match runner, explorer, tournament system, reference AI.
