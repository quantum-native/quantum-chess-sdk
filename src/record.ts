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

import type { QCGameResult, QCMoveRecord } from "./types";

export interface MatchRecordOptions {
  /** Extra or overriding tags (Event, Site, Date, Round...). */
  headers?: Partial<PgnHeaders>;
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
 * Throws a RangeError, named for `caller`, when a value the record would
 * write into a tag holds a line break: the players' names (the White and
 * Black tags) or a header's value. A record keeps one tag to a line, so no
 * value may break one. A match checks before it plays, so a bad name stops
 * it at once instead of after the whole game, when the record is written.
 */
export function checkRecordTags(caller: string, white: string, black: string, options: MatchRecordOptions = {}): void {
  for (const [what, value] of [
    ["White", white],
    ["Black", black],
    ...Object.entries(options.headers ?? {}),
  ] as [string, unknown][]) {
    if (typeof value === "string" && /[\r\n]/.test(value)) throw new RangeError(`${caller}: the ${what} tag must not hold a line break, and ${JSON.stringify(value)} does`);
  }
}

/**
 * A game as a Quantum Chess PGN 1.0 record: the start, the moves with their
 * measurement outcomes, the measured ending, and the QCFormat, QCRules and
 * QCRuleset tags. The record reads back with parsePgn and passes
 * checkGameRecord.
 */
export function gameRecordPgn(game: RecordedGame, options: MatchRecordOptions = {}): string {
  checkRecordTags("record", game.white, game.black, options);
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
    versions: { rulesVersion: QC_RULES_VERSION, ruleset: game.rules },
    ...(game.endingMeasurement ? { endingMeasurement: [...game.endingMeasurement] } : {}),
    ...startTags,
  });
}

/** The PGN result of a match result. A game stopped by the harness, not by the rules, has none. */
export function pgnResultOf(result: QCGameResult["result"], reason: QCGameResult["reason"]): PgnResult {
  if (result === null || reason === "max_ply" || reason === "abort") return "*";
  return result === "white_win" ? "1-0" : result === "black_win" ? "0-1" : "1/2-1/2";
}
