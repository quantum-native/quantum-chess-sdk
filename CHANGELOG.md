# Changelog

## 1.0.1 (2026-12-01)

**Fixed:**

- A WebSocket bot that refuses the connection fails at once with
  `bot_unreachable`. On Node 22 under Linux, the player used to wait out its
  whole timeout and then report `bot_timeout`.
- The test vectors accept any 1.0.x release in the spec export, so a patch
  release checks against the archived 1.0 file.

## 1.0.0 (2026-11-30)

1.0.0 is the first release with a full specification: the SDK paper,
Quantum Chess SDK 1.0, and the strength paper, Measuring Quantum Chess bot strength.
The papers say what each name does. This entry says what is new and what
code written for 0.7 has to change, and names the paper section for each.
A bare section number is the SDK paper's.

**New:**

- Rules 1.0 and PGN 1.0. The engine replays every one of the rules'
  reference games exactly, and `checkReferenceGames` checks that.
- `SDK_SPEC` names the SDK release, the rules and record versions, the
  engine's SHA-256 and the versions of the encodings and protocols
  (SDK paper Sec. 9.1).
- The explorer plays whole games: `apply` and `undo` across measurements,
  `chance`, `ending`, `ply`, `truncated`, `legalActions`, `observe`,
  `pairs` and `record` (Secs. 4 and 5). `readRecord` reads a record back
  (Sec. 4.7). Refused moves say why (Sec. 4.4).
- `playMatch` returns the game's PGN record, and takes `start`, `ruleset`,
  `forcedOutcomes`, `timeControl` and `signal` (Sec. 7).
- `chooseMove` gets a fourth argument, an `AbortSignal` the match aborts
  when it gives the turn up, so a player can stop searching (Sec. 7).
- Statistics: `eloFromGames`, `eloFromPairs` and `eloFromMatches` (strength
  paper Sec. 2).
- The Node entry, `@quantum-native/quantum-chess-sdk/node`:
  `playMatchesInParallel`, the reference bot (`createReferenceBot`,
  `REFERENCE_BOT_BUILD`), `rateAgainstReferenceBot` (strength paper Secs. 3
  and 4), `checkTestVectors` (SDK paper Sec. 9) and the bridge,
  `quantum-chess-sdk-bridge` (Sec. 6).
- Bot protocol 1, spoken by `HttpPlayerAdapter` and
  `WebSocketPlayerAdapter`, lets a bot in any language play as a server
  (Sec. 8).
- A Python package, `quantum-chess-sdk` on PyPI, drives the bridge
  (Sec. 6.1). It carries no engine and is under the MIT License.
- The package ships the reference games, the test vectors and the
  reference bot's 50 openings under `reference/`. This repository's
  `research/` holds the scripts and the strength run behind the papers'
  measurements, with `verify.ts` to replay the run; the npm package
  doesn't ship it.

**Breaking:**

- Node 22 or later.
- `createGameRunner`, `GameRunner` and `QCMatchRunner` are gone. Call
  `playMatch(white, black, options?)`; there is nothing to dispose.
- The tournament runner is gone: `QCTournamentRunner`, `computeStandings`
  and the pairing functions. Play the games with `playMatchesInParallel`
  and rate them with `eloFromMatches`.
- The main entry exports what the SDK paper's Appendix A lists, 27 runtime
  names, down from 113. It no longer re-exports the core and quantum
  packages, the engine (`QCEngine`, `loadQCGameModule`,
  `createAnalysisEngine`, `DEFAULT_RULES`), `PureSDKAdapter`, the human
  and worker players, `loadCustomAI`, `StackExplorer`,
  `createStackExplorer`. Open a position with `createPositionExplorer`.
- `StandaloneOptions` is renamed `QCExplorerOptions`.
- `QCPlayer` has no `control` field, and every player gets an explorer
  each turn: `chooseMove`'s `explorer` is `QCExplorer`, not
  `QCExplorer | null`.
- `view.legalMoves` is one list of move objects, `readonly QCLegalMove[]`,
  not a `QCLegalMoveSet`. `QCLegalMoveSet`, `QCMoveOption`,
  `QCSplitOption`, `QCMergeOption`, `buildLegalMoveSet` and `toMoveChoice`
  are gone. A promotion is listed once for each piece (Sec. 4.2).
- A match's result is `result`: `"white_win"`, `"black_win"`, `"draw"`, or
  `null` for `abort` and `max_ply` (was `winner`). The reasons use the
  rules' words: `king_capture` (was `checkmate`), `no_legal_move` (was
  `stalemate`); `oom` is gone, and a simulator out of memory is an `abort`
  (SDK paper Table 9).
- `playMatch` takes `ruleset: "split merge"` in place of `rules` and
  `classicalOnly`, and `start`, a position string or a `QChessPosition`, in
  place of `startingFen` and `history`. It no longer takes `moveDelayMs`.
  `maxPly` defaults to the start's ply plus 500 (was ply 500). A time
  control is `{ initialSeconds, incrementSeconds }`, both required, with a
  starting time above 0 and an increment of 0 or more, or a `RangeError`; the
  clock's rules are those of Sec. 7.
- `createPositionExplorer` takes `ruleset`, a name, in place of `rules`;
  `CLASSICAL_RULES` is no longer exported. A ruleset name is written one
  way, its words in order with single spaces.
- A start's FEN is checked in every field, and a start that doesn't read or
  replay is refused with `bad_start` (Secs. 3 and 4.4).
- Measurement outcomes use one set of names:
  - `forceMeasurement: "pass"`/`"fail"` is now `outcome: "m1"`/`"m0"`, and
    any other value is a `RangeError`.
  - The apply result's `measured` is now `wasMeasurement`.
  - `wasBlocked` is now `measurementPassed: false` for a failed move.
  - `QCMoveChoice` no longer takes `_forceMeasurement`; a match fixes
    outcomes with `forcedOutcomes`.
- Riders follow Rules 1.0: `.p<degrees>` (was `.p1` for a quarter turn),
  `.s<percent>` (was `.s2500`), and `.a` is gone. `QCMoveChoice`'s riders
  are `phaseDegrees` (was `phaseQuarters`) and `sharePercent` (was
  `splitFraction`), and a rider that isn't a whole number is an illegal
  move. `normalizeSplitFraction`, `SPLIT_FRACTION_SCALE`,
  `STANDARD_SPLIT_FRACTION`, `PHASE_MILLIDEGREES_PER_QUARTER` and
  `phaseQuartersToMillidegrees` are gone.
- `HttpPlayerAdapter` takes `url` (was `endpoint`). Both bot players speak
  bot protocol 1, so a server written for 0.7's messages needs the new
  ones (Sec. 8). Their `timeoutMs` is above 0, at most 300,000 over HTTP
  and at most 2^31 − 1 over a WebSocket; any other is a `RangeError` when
  the player is made. A `WebSocketPlayerAdapter` opens a socket for each
  match, so it plays one match at a time.
- A match on the clock doesn't wait past a player's time: the player
  loses by `timeout` when its time runs out, whether or not an answer
  comes (Sec. 7).
- A `chooseMove` result that isn't a move object, or whose fields aren't a
  move's, such as a square past 63, loses by `illegal_move` (Sec. 7).
- Each view and each record a player gets is its own copy.
- A match awaits `onOpponentMove` and `onEvent` before it goes on, and an
  `onEvent` that throws rejects `playMatch` (Sec. 7).
- A match's `diagnostics` hold `faultPlayer`, `failureClass` and
  `errorMessage`, and nothing else: `errorStack`, `attemptedMove` and
  `consecutiveErrors` are gone. For `illegal_move`, `errorMessage` names
  the player and what it returned (Appendix A).
- An explorer's `apply` result has no `explorer`. `evaluate()` returns a
  number (was `QCPositionEval`). `fork()` returns one explorer (was
  `fork(count?)`). `undo()` returns whether it took a move back.
  `explorer.depth` is gone (read `ply`), and so are `sample()` and
  `QCSample`. An explorer you write yourself must provide what
  `QCExplorer` declares (Appendix A).
- A view, a move record and a match's diagnostics carry only the members
  their types declare.
- Removed from the types and the objects: `QCMoveRecord.notation` (it
  equalled `moveString`), `moverWasSuperposed`, `slidThroughSuperposed`,
  `capturedPiece`,
  `probabilitiesAfter`, `QCGameResult.quantumPeaks`, the diagnostics'
  `quantumState`, a move event's `quantumHealth`,
  `QCMatchMeasurementEvent`, and `QCEngineView`'s `quantumEnabled` and
  `rules` (read `view.ruleset`). A move event's `legalMoveCount` is a
  number. `RulesConfig` and `ObjectiveType` leave the main entry, and
  `RulesConfig.allowCastling` is gone.
- `isFiftyMoveDraw`, `pgnToMoveStrings` and `applyClassicalShadowMove` are
  gone. Read a record's position with `pgnPosition`.
- A record's `Site` is `chess.quantumnative.io` (was `quantumchess.net`),
  and its `Event` is the one the caller names, or `"?"`.

**License.** The engines are now under the Quantum Native Engine License
2.0. It replaces Engine License 1.0 and that license's list of allowed
purposes. You may use the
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
