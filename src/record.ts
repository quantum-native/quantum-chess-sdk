// A finished match as a Quantum Chess PGN record (PGN 1.0): the start, the
// moves as played with their measurement outcomes, the measured ending, and
// the QCFormat, QCRules and QCRuleset tags, so the record replays exactly and
// says which rules it was played under.

import {
  CLASSICAL_START_FEN,
  QC_RULES_VERSION,
  exportPgn,
  type PgnHeaders,
  type PgnResult,
} from "./core";

import type { QCGameResult, QCMatchConfig } from "./types";

export interface MatchRecordOptions {
  /** Extra or overriding tags (Event, Site, Date, Round...). */
  headers?: Partial<PgnHeaders>;
  /** The release writing the record, as QCRelease. Leave out for builds that aren't releases. */
  release?: string;
}

function pgnResult(result: QCGameResult): PgnResult {
  // A game stopped by the harness, not by the rules, has no result to record.
  if (result.reason === "max_ply" || result.reason === "abort") return "*";
  return result.winner === "white" ? "1-0" : result.winner === "black" ? "0-1" : "1/2-1/2";
}

/**
 * The record of a match the runner finished. `config` is the config the match
 * ran with; its rules become the QCRuleset tag and its starting position the
 * FEN and QCSetup tags. The record reads back with parsePgn and passes
 * checkGameRecord.
 */
export function matchRecordPgn(config: QCMatchConfig, result: QCGameResult, options: MatchRecordOptions = {}): string {
  const start = config.startingPosition;
  const fen = start?.startingFen ?? CLASSICAL_START_FEN;
  const setupMoves = start?.setupMoves ?? [];
  const startTags =
    setupMoves.length > 0
      ? { fen, setupMoves }
      : fen === CLASSICAL_START_FEN
        ? {}
        : { fen };
  return exportPgn({
    headers: { White: config.white.name, Black: config.black.name, ...options.headers },
    moves: result.moveHistory.map((m) => ({ moveString: m.moveString, notation: m.notation, ply: m.ply })),
    result: pgnResult(result),
    versions: { rulesVersion: QC_RULES_VERSION, ruleset: config.rules, ...(options.release ? { release: options.release } : {}) },
    ...(result.endingMeasurement ? { endingMeasurement: result.endingMeasurement } : {}),
    ...startTags,
  });
}
