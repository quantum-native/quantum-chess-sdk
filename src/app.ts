/**
 * The `./app` entry: the Quantum Chess game's own app, tools and backend.
 *
 * Everything here is outside the SDK's semver promise and outside the SDK
 * specification. A name can change or go in any release, and the package's
 * main entry and its Node entry are the only API the SDK promises. Each name
 * is here because something in this repository imports it: the web app, the
 * ladder and puzzle tools, the backend, or their tests. A name nothing
 * imports is not exported at all.
 */

// The match runner and its human-play bridge
export {
  BOT_MATCH_MAX_PLY,
  QCMatchRunner,
  type QCSandboxSettings,
} from "./match-runner";
export { MatchBridge, type MatchBridgeCallbacks } from "./adapters/match-bridge";
export { LocalHumanPlayer } from "./adapters/local-human";
export { RemoteHumanPlayer, type GameConnection } from "./adapters/remote-human";
export { ReplayRefusedError } from "./engine";
export { budgetMs } from "./time-budget";

// Legal moves and the converters between a move and its option
export { buildLegalMoveSet } from "./legal-moves";
export { isLegalChoice, legalMoveStrings, moveToChoice } from "./move-choice";

// Measurement semantics, for UIs that show a measurement's effect
export { measurementPassProbability, squaresBetween } from "./measurement";

// Search lines read off an engine's output
export { isQuantumSan, pairedEvalFromLines, type SearchLine } from "./adapters/search-lines";

// The aqaqaq engine adapter
export {
  AqaqaqAdapter,
  AqaqaqFallbackError,
  NEUTRAL_AQAQAQ_TASTE,
  tasteEngineOptions,
} from "./adapters/aqaqaq-adapter";

// The xboard engine: protocol helpers, errors, driver and adapter
export {
  END_SETUP_COMMAND,
  EngineCrashError,
  EngineDesyncError,
  EngineEndedGameError,
  UntranslatableHistoryError,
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
