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
  sprt,
  type EloEstimate,
  type GameCounts,
  type MatchElo,
  type MatchEloOptions,
  type PairCounts,
  type RatedMatch,
  type SprtOptions,
  type SprtResult,
} from "./research/stats";

// An explorer on a position, and the
// converters between a legal-move entry and the move that plays it.
export { createPositionExplorer } from "./standalone";
export type { PositionInput, StandaloneOptions } from "./standalone";
export { moveStringToChoice, toMoveChoice } from "./move-choice";

// Game runner (high-level API for community AI development)
export { createGameRunner } from "./game-runner";
export type { GameRunner, PlayMatchOptions, PlayedMatch } from "./game-runner";

// Players
export { RandomPlayer } from "./adapters/random-player";
