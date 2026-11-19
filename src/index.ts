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
  MoveType,
  MoveVariant,
  gameDataToPositionString,
  parsePgn,
  parsePositionString,
  pgnPosition,
  positionPly,
  type EndingMeasurement,
  type EndingNumbers,
  type ObjectiveType,
  type PgnGame,
  type PgnHeaders,
  type PgnMoveEntry,
  type PgnResult,
  type QChessBoardState,
  type QChessGameData,
  type QChessPosition,
  type RulesConfig,
} from "./core";

// SDK types
export type {
  QCPlayer,
  QCEngineView,
  QCSquarePair,
  QCMoveChoice,
  QCMoveMeta,
  QCMoveSource,
  QCLegalMove,
  QCMoveRecord,
  QCClock,
  QCGameResult,
  QCGameDiagnostics,
  QCMatchEvent,
  QCMatchMoveEvent,
  QCMatchMeasurementEvent,
  QCMatchGameOverEvent,
  QCMatchErrorEvent,
  QCMatchClockEvent,
  QCForcedOutcome,
  QCExplorer,
  QCExplorerResult,
  QCApplyOptions,
  QCChanceResult,
  QCRefusal,
  QCMoveRefusal,
  QCExplorerEnding,
  QCPositionEval,
  QCSample
} from "./types";

// Refusals
export { QCRefusalError } from "./refusal";

// Conformance with the published rules: replay the rules paper's reference
// games and compare every position, and the versions this build implements.
export {
  checkReferenceGames,
  type ConformanceMismatch,
  type ReferenceGame,
  type ReferenceGamesFile,
  type ReferencePosition,
  type ReferenceResult,
  type ReferenceSquare,
} from "./conformance";
export { SDK_SPEC, type SdkSpec } from "./spec";
export type { MatchRecordOptions } from "./record";

// Research: fixed-size encodings of positions and moves, and match statistics.
export {
  ACTION_COUNT,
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
  eloFromGames,
  eloFromMatches,
  eloFromPairs,
  type EloEstimate,
  type GameCounts,
  type EloOptions,
  type MatchElo,
  type PairCounts,
  type RatedMatch,
} from "./research/stats";

// An explorer on a position or a record, and the reader of a move string.
export { createPositionExplorer, readRecord } from "./standalone";
export type { PositionInput, QCExplorerOptions, StandaloneOptions } from "./standalone";
export type { QCRecord, QCRecordMove } from "./stack-explorer";
export { moveStringToChoice } from "./move-choice";

// Game runner (high-level API for community AI development)
export { createGameRunner } from "./game-runner";
export type { GameRunner, PlayMatchOptions, PlayedMatch } from "./game-runner";

// Players
export { RandomPlayer } from "./adapters/random-player";
// Bot servers in any language, reached over HTTP or one WebSocket through the bot protocol.
export { HttpPlayerAdapter } from "./adapters/http-player";
export { WebSocketPlayerAdapter } from "./adapters/websocket-player";
export { BOT_PROTOCOL, QCBotError, type QCBotErrorCode } from "./adapters/bot-protocol";
