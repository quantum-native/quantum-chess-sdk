/**
 * The SDK's main entry. It exports the names the SDK specification lists
 * (its Appendix A) and the helpers the package's README, template and
 * examples use, plus every type those names' signatures mention, so a type a
 * public function takes or returns can be imported. Nothing else of the SDK's
 * internals is exported here. The game's own app, tools and backend use the
 * `./app` subpath, which is outside the specification and the semver promise;
 * Node-only parts are behind `./node`.
 */

// Rules, positions and records from the core package: the position a match
// starts from, the position string, PGN reading, and the rules settings.
export {
  DEFAULT_RULES,
  MoveType,
  MoveVariant,
  gameDataToPositionString,
  parsePgn,
  parsePositionString,
  pgnPosition,
  type EndingMeasurement,
  type GameEnding,
  type MeasuredEndingRule,
  type ObjectiveType,
  type PgnGame,
  type PgnHeaders,
  type PgnMoveEntry,
  type PgnResult,
  type PlayerControl,
  type QChessBoardState,
  type QChessGameData,
  type QChessMove,
  type QChessPosition,
  type RulesConfig,
  type TimeControlConfig,
} from "./core";

// The engine adapter and its module loader, for the engine a conformance
// check or a hand-built engine runs on.
export {
  QuantumChessQuantumAdapterWasm,
  loadQCGameModule,
  type EntanglementVisualLink,
  type JointOccupancy,
  type QCGameModule,
  type QuantumChessAdapter,
  type QuantumMoveResult,
  type RelativePhaseVisualLink,
  type WasmLoader,
  type WasmUndoFrame,
} from "./quantum";

// SDK types
export type {
  QCPlayer,
  QCEngineView,
  QCSquarePair,
  QCMoveChoice,
  QCMoveMeta,
  QCMoveSource,
  QCLegalMoveSet,
  QCMoveOption,
  QCSplitOption,
  QCMergeOption,
  QCMoveRecord,
  QCClock,
  QCGameResult,
  QCGameDiagnostics,
  QCMatchConfig,
  QCMatchEvent,
  QCMatchMoveEvent,
  QCMatchMeasurementEvent,
  QCMatchGameOverEvent,
  QCMatchErrorEvent,
  QCMatchClockEvent,
  QCMoveExecutionResult,
  QCServerAuthority,
  QCServerVerdict,
  QCForcedOutcome,
  QCExplorer,
  QCExplorerResult,
  QCRefusal,
  QCExplorerEnding,
  QCPositionEval,
  QCSample
} from "./types";

// Engine
export { QCEngine, type MeasurementForceMode } from "./engine";
export { QCRefusalError } from "./refusal";
export { checkGameRecord, RecordRefusedError } from "./record-check";

// Conformance with the published rules: replay the rules paper's reference
// games and compare every position, and the versions this build implements.
export {
  checkReferenceGames,
  REFERENCE_PROBABILITY_TOLERANCE,
  type ConformanceMismatch,
  type ReferenceGame,
  type ReferenceGamesFile,
  type ReferencePosition,
  type ReferenceResult,
  type ReferenceSquare,
} from "./conformance";
export { SDK_SPEC, type SdkSpec } from "./spec";
export { matchRecordPgn, type MatchRecordOptions } from "./record";

// Research: a step-at-a-time environment, fixed-size encodings of positions
// and moves, and match statistics.
export {
  QCEnv,
  type QCChance,
  type QCEnvEndReason,
  type QCEnvOptions,
  type QCEnvResult,
  type QCRecord,
  type QCRecordMove,
  type QCStepOptions,
  type QCStepResult,
} from "./research/env";
export {
  ACTION_COUNT,
  ACTION_MERGE_BASE,
  ACTION_PROMOTION_BASE,
  ACTION_SPLIT_BASE,
  ACTION_STANDARD_BASE,
  ACTION_VERSION,
  OBSERVATION_LABELS,
  OBSERVATION_PLANES,
  OBSERVATION_SIZE,
  OBSERVATION_VERSION,
  decodeAction,
  encodeAction,
  encodeObservation,
  legalActionIndices,
} from "./research/encoding";
export {
  bradleyTerry,
  eloFromGames,
  eloFromMatches,
  eloFromPairs,
  eloFromScore,
  fitLuckWeight,
  luckAdjustedElo,
  measurementLuck,
  normalQuantile,
  pairCounts,
  scoreFromElo,
  sprt,
  type BradleyTerryOptions,
  type EloEstimate,
  type GameCounts,
  type GameLuck,
  type LuckAdjustedEstimate,
  type LuckMove,
  type LuckSample,
  type MatchElo,
  type MatchEloOptions,
  type PairCounts,
  type PlayedGame,
  type RatedMatch,
  type SprtOptions,
  type SprtResult,
} from "./research/stats";

// Rules by ruleset name: rulesForRuleset("split merge") is the standard rules,
// and every record names its ruleset the same way. A hand-built settings
// object can match no ruleset, so start from a name. DEFAULT_RULES is
// qc-core's, exported above.
export { rulesForRuleset } from "./rules-presets";

// One-call standalone helpers (position explorer / analysis engine), and the
// converters between a legal-move entry and the move that plays it.
export { createAnalysisEngine, createPositionExplorer } from "./standalone";
export type { PositionInput, StandaloneOptions } from "./standalone";
export { legalChoices, moveStringToChoice, toMoveChoice } from "./move-choice";

// Explorer built on an engine you construct yourself
export { createStackExplorer } from "./stack-explorer";
export type { QuantumAdapterFactory } from "./stack-explorer";

// Game runner (high-level API for community AI development)
export { createGameRunner } from "./game-runner";
export type { GameRunner, PlayMatchOptions, PlayedMatch } from "./game-runner";

// Player adapters
export { PureSDKAdapter } from "./adapters/pure-sdk-ai";
export type { PureSDKAIOptions } from "./adapters/pure-sdk-ai";
export { RandomPlayer } from "./adapters/random-player";

// Node-only WASM adapters live behind the "/node" subpath so they don't
// pull node:fs / node:worker_threads transitively into browser bundles.
// Import them as:
//   import { NodeXBoardAdapter } from "@quantum-native/quantum-chess-sdk/node";

// AI loader
export { loadCustomAI } from "./ai-loader";
export type { AISource } from "./ai-loader";
export type { AqaqaqOptions, AqaqaqTaste, EnginePort } from "./adapters/aqaqaq-adapter";
