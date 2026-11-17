// Re-export core types, functions, and constants
export * from "./core";

// Re-export the quantum adapter, its wasm engine and the visual telemetry
export * from "./quantum";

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
export { QCEngine, ReplayRefusedError } from "./engine";
export { QCRefusalError } from "./refusal";
export { checkGameRecord, RecordRefusedError } from "./record-check";

// Conformance with the published rules: replay the rules paper's reference
// games and compare every position, and the versions this build implements.
export {
  checkReferenceGame,
  checkReferenceGames,
  referenceGameRules,
  referencePosition,
  REFERENCE_PROBABILITY_TOLERANCE,
  type ConformanceMismatch,
  type ReferenceGame,
  type ReferenceGamesFile,
  type ReferencePosition,
  type ReferenceResult,
  type ReferenceSquare,
} from "./conformance";
export { SDK_SPEC, type SdkSpec } from "./spec";
export { gameRecordPgn, matchRecordPgn, pgnResultOf, type MatchRecordOptions, type RecordedGame } from "./record";

// Research: a step-at-a-time environment, fixed-size encodings of positions
// and moves, and match statistics.
export {
  QCEnv,
  type QCChance,
  type QCEnvEndReason,
  type QCEnvOptions,
  type QCEnvResult,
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
  type PairCounts,
  type PlayedGame,
  type SprtOptions,
  type SprtResult,
} from "./research/stats";

// Measurement semantics — what a move's measurement actually asks, and how
// likely it is to pass. UIs use these to show measurement effects on the
// squares that are genuinely being measured, and to tell certain outcomes
// from real collapses.
export {
  squaresBetween,
  measurementPassProbability,
  measurementCanCollapse,
  measurementCondition,
  type MeasurementTerm,
} from "./measurement";
export { exactPassProbability } from "./outcome-odds";

// Rules by ruleset name: rulesForRuleset("split merge") is the standard rules,
// and every record names its ruleset the same way. A hand-built settings
// object can match no ruleset, so start from a name. DEFAULT_RULES is
// qc-core's, exported above with the rest of it.
export { rulesForRuleset } from "./rules-presets";

// One-call standalone helpers (position explorer / analysis engine).
export { createAnalysisEngine, createPositionExplorer } from "./standalone";
export { toMoveChoice, moveToChoice, moveStringToChoice, isLegalChoice, legalMoveStrings } from "./move-choice";
export type { PositionInput, StandaloneOptions } from "./standalone";

// Legal move builder
export { buildLegalMoveSet } from "./legal-moves";

// Match runner
export { BOT_MATCH_MAX_PLY, QCMatchRunner, type QCSandboxSettings } from "./match-runner";

// Explorer
export { StackExplorer, createStackExplorer } from "./stack-explorer";
export type { QuantumAdapterFactory } from "./stack-explorer";
export { LazyStackExplorer, createLazyStackExplorer } from "./stack-explorer";

// AI time budget and one-ply king safety
export { budgetMs } from "./time-budget";
export {
  kingCaptureChance,
  findCertainKingCapture,
  KING_MARGIN,
  type KingRisk,
} from "./king-risk";

// Game runner (high-level API for community AI development)
export { createGameRunner } from "./game-runner";
export type { GameRunner, PlayMatchOptions, PlayedMatch } from "./game-runner";

// Player adapters (public)
export { PureSDKAdapter } from "./adapters/pure-sdk-ai";
export type { PureSDKAIOptions } from "./adapters/pure-sdk-ai";
export { RandomPlayer } from "./adapters/random-player";
export { LocalHumanPlayer } from "./adapters/local-human";
export { groupSearchLine, isQuantumSan, pairedEvalFromLines, pvMoveTokens, type SearchLine } from "./adapters/search-lines";
export type { LocalHumanBoardUI } from "./adapters/local-human";
export { RemoteHumanPlayer } from "./adapters/remote-human";
export type { GameConnection } from "./adapters/remote-human";

// Match bridge (UI integration for human play)
export { MatchBridge } from "./adapters/match-bridge";
export type { MatchBridgeCallbacks } from "./adapters/match-bridge";

export { engineReplayOf, UnreplayablePositionError, type EngineReplay } from "./engine-replay";
export { END_SETUP_COMMAND, EngineCrashError, EngineDesyncError, EngineEndedGameError, enginePositionOf, expectedSide, findUntranslatableMoves, moveToEngine, UntranslatableHistoryError, type EnginePosition, type LoadedPosition } from "./adapters/xboard-protocol";
export { candidateMovesOf, XBoardDriver } from "./adapters/xboard-driver";
export { XBoardEngineAdapter, type EnginePlies } from "./adapters/xboard-engine-adapter";

// Aqaqaq adapters
export { AqaqaqAdapter, NEUTRAL_AQAQAQ_TASTE, tasteEngineOptions } from "./adapters/aqaqaq-adapter";
export type { EnginePort, AqaqaqOptions, AqaqaqTaste } from "./adapters/aqaqaq-adapter";
export { AqaqaqFallbackError } from "./adapters/aqaqaq-adapter";

// Node-only WASM adapters live behind the "/node" subpath so they don't
// pull node:fs / node:worker_threads transitively into browser bundles.
// Import them as:
//   import { NodeXBoardAdapter } from "@quantum-native/quantum-chess-sdk/node";

// AI loader
export { loadCustomAI } from "./ai-loader";
export { validatePlayerShape } from "./ai-validation";
export type { AISource } from "./ai-loader";

