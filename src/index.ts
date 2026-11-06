// Re-export core types, functions, and constants
export * from "./core";

// Re-export quantum adapter, port factories, and visual telemetry
export * from "./quantum";

// SDK types
export type {
  QCPlayer,
  QCEngineView,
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
  QCPositionEval,
  QCSample
} from "./types";

// Engine
export { QCEngine, ReplayRefusedError } from "./engine";
export { checkGameRecord, RecordRefusedError } from "./record-check";

// Conformance with the published rules: replay the rules paper's reference
// games and compare every position, and the versions this build implements.
export {
  checkReferenceGame,
  checkReferenceGames,
  comparePositions,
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
export { matchRecordPgn, type MatchRecordOptions } from "./record";

// Measurement semantics — what a move's measurement actually asks, and how
// likely it is to pass. UIs use these to show measurement effects on the
// squares that are genuinely being measured, and to tell certain outcomes
// from real collapses.
export { isSuperposed, squaresBetween, measurementPassProbability, measurementCanCollapse } from "./measurement";

// Rule presets — spread and override instead of hand-writing the object:
//   new QCEngine(adapter, { ...DEFAULT_RULES, allowMerge: false })
export { DEFAULT_RULES, CLASSICAL_RULES } from "./rules-presets";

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
  guardKingSafety,
  KING_SAFE,
  KING_LOST,
  type KingRisk,
  type KingGuardResult
} from "./king-risk";

// Game runner (high-level API for community AI development)
export { createGameRunner } from "./game-runner";
export type { GameRunner, PlayMatchOptions } from "./game-runner";

// Player adapters (public)
export { PureSDKAdapter } from "./adapters/pure-sdk-ai";
export type { PureSDKAIOptions } from "./adapters/pure-sdk-ai";
export { RandomPlayer } from "./adapters/random-player";
export { HttpPlayerAdapter } from "./adapters/http-player";
export { ModuleWorkerPlayer } from "./adapters/module-worker-player";
export { WorkerPlayerAdapter } from "./adapters/worker-player";
export { WebSocketPlayerAdapter } from "./adapters/websocket-player";
export { LocalHumanPlayer } from "./adapters/local-human";
export { groupSearchLine, isQuantumSan, pairedEvalFromLines, pvMoveTokens, type SearchLine } from "./adapters/search-lines";
export type { LocalHumanBoardUI } from "./adapters/local-human";
export { RemoteHumanPlayer } from "./adapters/remote-human";
export type { GameConnection } from "./adapters/remote-human";

// Match bridge (UI integration for human play)
export { MatchBridge } from "./adapters/match-bridge";
export type { MatchBridgeCallbacks } from "./adapters/match-bridge";

// One-at-a-time access to a single engine process
export { SerialQueue } from "./serial-queue";
export { engineReplayOf, UnreplayablePositionError, type EngineReplay } from "./engine-replay";
export { announcesEndSetup, casePromotion, END_SETUP_COMMAND, EngineDesyncError, EngineEndedGameError, engineSanToSdkMove, expectedSide, formatSt, HISTORY_SYNC_MS, historySyncLines, isEngineTelemetry, isRejectionLine, isResultLine, MAX_HISTORY_UNDO, planHistorySync, type EngineHistory, type HistorySync } from "./adapters/xboard-protocol";



// AI loader
export { loadCustomAI } from "./ai-loader";
export { validatePlayerShape } from "./ai-validation";
export type { AISource } from "./ai-loader";

// Tournament
export { QCTournamentRunner } from "./tournament/tournament-runner";
export type {
  QCTournamentConfig,
  QCTournamentResult,
  QCTournamentMatchResult,
  QCTournamentEvent,
  QCStanding
} from "./tournament/types";
export { computeStandings } from "./tournament/standings";
export { roundRobinPairings, swissPairing, swissRoundCount } from "./tournament/pairings";
