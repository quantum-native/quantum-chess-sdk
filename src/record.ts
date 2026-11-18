// A finished match as a Quantum Chess PGN record (PGN 1.0): the start, the
// moves as played with their measurement outcomes, the measured ending, and
// the QCFormat, QCRules and QCRuleset tags, so the record replays exactly and
// says which rules it was played under.

import {
  CLASSICAL_START_FEN,
  QC_RULES_VERSION,
  exportPgn,
  type EndingMeasurement,
  type PgnHeaders,
  type PgnResult,
  type QChessPosition,
  type RulesConfig,
} from "./core";

import type { QCGameResult, QCMatchConfig, QCMoveRecord } from "./types";

export interface MatchRecordOptions {
  /** Extra or overriding tags (Event, Site, Date, Round...). */
  headers?: Partial<PgnHeaders>;
  /** The release writing the record, as QCRelease. Leave out for builds that aren't releases. */
  release?: string;
}

/** A finished or stopped game, as gameRecordPgn writes it. */
export interface RecordedGame {
  white: string;
  black: string;
  rules: RulesConfig;
  /** Where the game started. Absent means the classical start with no setup. */
  start?: Pick<QChessPosition, "startingFen" | "setupMoves">;
  moves: readonly Pick<QCMoveRecord, "moveString" | "ply">[];
  /** "*" for a game the harness stopped or that is still going. */
  result: PgnResult;
  endingMeasurement?: readonly EndingMeasurement[];
}

/**
 * A game as a Quantum Chess PGN 1.0 record: the start, the moves with their
 * measurement outcomes, the measured ending, and the QCFormat, QCRules and
 * QCRuleset tags. The record reads back with parsePgn and passes
 * checkGameRecord.
 */
export function gameRecordPgn(game: RecordedGame, options: MatchRecordOptions = {}): string {
  // A record keeps one tag to a line, so no value written into a tag may
  // break one. Every tag value passes here, whichever function asked.
  for (const [what, value] of [
    ["White", game.white],
    ["Black", game.black],
    ...Object.entries(options.headers ?? {}),
    ["QCRelease", options.release],
  ] as [string, unknown][]) {
    if (typeof value === "string" && /[\r\n]/.test(value)) throw new RangeError(`record: the ${what} tag must not hold a line break`);
  }
  const fen = game.start?.startingFen ?? CLASSICAL_START_FEN;
  const setupMoves = game.start?.setupMoves ?? [];
  const startTags =
    setupMoves.length > 0
      ? { fen, setupMoves }
      : fen === CLASSICAL_START_FEN
        ? {}
        : { fen };
  return exportPgn({
    headers: { White: game.white, Black: game.black, ...options.headers },
    moves: game.moves.map((m) => ({ moveString: m.moveString, notation: m.moveString, ply: m.ply })),
    result: game.result,
    versions: { rulesVersion: QC_RULES_VERSION, ruleset: game.rules, ...(options.release ? { release: options.release } : {}) },
    ...(game.endingMeasurement ? { endingMeasurement: [...game.endingMeasurement] } : {}),
    ...startTags,
  });
}

/** The PGN result of a match result. A game stopped by the harness, not by the rules, has none. */
export function pgnResultOf(result: QCGameResult["result"], reason: QCGameResult["reason"]): PgnResult {
  if (result === null || reason === "max_ply" || reason === "abort") return "*";
  return result === "white_win" ? "1-0" : result === "black_win" ? "0-1" : "1/2-1/2";
}

/**
 * The record of a match the runner finished. `config` is the config the match
 * ran with; its rules become the QCRuleset tag and its starting position the
 * FEN and QCSetup tags.
 */
export function matchRecordPgn(config: QCMatchConfig, result: QCGameResult, options: MatchRecordOptions = {}): string {
  return gameRecordPgn(
    {
      white: config.white.name,
      black: config.black.name,
      rules: config.rules,
      ...(config.startingPosition ? { start: config.startingPosition } : {}),
      moves: result.moveHistory,
      result: pgnResultOf(result.result, result.reason),
      ...(result.endingMeasurement ? { endingMeasurement: result.endingMeasurement } : {}),
    },
    options,
  );
}
