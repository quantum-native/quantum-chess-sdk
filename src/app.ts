/**
 * The `./app` entry: the Quantum Chess game's own app, tools and backend.
 *
 * Everything here is outside the SDK's semver promise and outside the SDK
 * specification. A name can change or go in any release, and the package's
 * main entry and its Node entry are the only API the SDK promises. Each name
 * is here because something in the game's repository imports it: the web
 * app, the engine's self-play and puzzle tools, the backend, or their
 * tests. A name nothing
 * imports is not exported at all.
 */

// The match runner and its human-play bridge
export {
  BOT_MATCH_MAX_PLY,
  QCMatchRunner,
  type QCSandboxSettings,
} from "./match-runner";
export { MatchBridge, type MatchBridgeCallbacks } from "./adapters/match-bridge";
// playMatch with the engine's own records, for the ladder's fingerprint
export { playAppMatch, type AppPlayMatchOptions } from "./game-runner";
export { LocalHumanPlayer } from "./adapters/local-human";
export { RemoteHumanPlayer, type GameConnection } from "./adapters/remote-human";
export { HUMAN_SEAT, humanSeat, type HumanPlayer } from "./human-player";
export { ReplayRefusedError } from "./engine";
export { budgetMs } from "./time-budget";
export { checkGameRecord, RecordRefusedError } from "./record-check";
export type { AppEngineView, AppGameDiagnostics, AppGameResult, AppMatchEvent, AppMatchMoveEvent, AppMoveRecord, QCMatchConfig, QCMoveExecutionResult, QCServerAuthority } from "./types";
export { moveSourceOf, type QCMoveSource } from "./move-source";

// Legal moves, and the move object of a parsed move
export { buildLegalMoves } from "./legal-moves";
export { isLegalChoice, moveToChoice } from "./move-choice";

// Measurement semantics, for UIs that show a measurement's effect
export { measurementPassProbability } from "./outcome-odds";

// Search lines read off an engine's output
export { isQuantumSan, pairedEvalFromLines, type SearchLine } from "./adapters/search-lines";

// The aqaqaq engine adapter
export {
  AqaqaqAdapter,
  AqaqaqFallbackError,
  NEUTRAL_AQAQAQ_TASTE,
  tasteEngineOptions,
  type AqaqaqOptions,
  type AqaqaqTaste,
  type EnginePort,
} from "./adapters/aqaqaq-adapter";

// The engine and the simulator underneath it, which the SDK's own entries
// load for the caller.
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
export { QCEngine, type MeasurementForceMode } from "./engine";
export { createAnalysisEngine } from "./standalone";
export { createStackExplorer, type QuantumAdapterFactory } from "./stack-explorer";

// The game's bots, and the ways it loads a bot of the player's own.
export { PureSDKAdapter, type PureSDKAIOptions } from "./adapters/pure-sdk-ai";
export { loadCustomAI, type AISource } from "./ai-loader";

// The xboard engine: protocol helpers, errors, driver and adapter
export {
  END_SETUP_COMMAND,
  EngineCrashError,
  EngineDesyncError,
  EngineEndedGameError,
  UntranslatableHistoryError,
  engineLegalMoves,
  enginePositionOf,
  expectedSide,
  findUntranslatableMoves,
  moveToEngine,
  type EnginePosition,
  type LoadedPosition,
} from "./adapters/xboard-protocol";
export { candidateMovesOf, XBoardDriver } from "./adapters/xboard-driver";
export { XBoardEngineAdapter, type EnginePlies } from "./adapters/xboard-engine-adapter";
export { engineReplayOf, UnreplayablePositionError } from "./engine-replay";
