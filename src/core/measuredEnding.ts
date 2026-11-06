/**
 * measuredEnding.ts — How the fifty-move and threefold repetition rules end
 * a game.
 *
 * Reaching either rule does not draw on the spot. Every square still in
 * superposition is measured, each a free random draw, and the kings left on the board decide it: both
 * kings standing is a draw, one king standing wins for that side, and neither
 * is a draw.
 *
 * The measurement draws random outcomes, so exactly one party may run it. In
 * a local game that is the match runner; online it is the relay, and in
 * correspondence the Convex engine action. Clients of those two take the
 * server's verdict and never measure for themselves.
 */

import { indexToSquareName, isEmptyProbability, isFullProbability } from "./board";
import {
  detectKingCapture,
  fiftyMoveRuleReached,
  prunePiecesByProbabilities,
  type ExistenceProbabilitySource
} from "./execution";
import { repetitionRuleReached } from "./repetition";
import { cloneGameData } from "./state";
import type { EndingMeasurement, QChessGameData } from "./types";

/** A rule that ends the game with a whole-board measurement. */
export type MeasuredEndingRule = "fifty_move" | "repetition";

/** The rule the position has reached, if any. The fifty-move rule is checked first. */
export function measuredEndingRuleReached(gameData: QChessGameData): MeasuredEndingRule | null {
  if (fiftyMoveRuleReached(gameData)) return "fifty_move";
  if (repetitionRuleReached(gameData.board)) return "repetition";
  return null;
}

/** The simulator calls a whole-board measurement needs. */
export interface BoardMeasurer extends ExistenceProbabilitySource {
  /**
   * Measure one square with no projection after it; returns 0 (empty) or 1
   * (occupied). `requested` (0 or 1) forces that outcome, as a replay of a
   * recorded ending does; -1 draws it. An outcome whose chance is at or
   * below PROBABILITY_EPSILON gives the other one either way.
   */
  measureSquare(square: number, requested?: number): number;
}

/**
 * A recorded ending measurement that does not fit the position it is
 * replayed on: its squares are not the squares in superposition there, in
 * order a1..h8.
 */
export class EndingMeasurementMismatchError extends Error {
  constructor(readonly expected: readonly number[], readonly recorded: readonly number[]) {
    super(
      `The recorded ending measures squares ${recorded.join(",")}, ` +
      `but the position has squares ${expected.join(",")} in superposition`
    );
    this.name = "EndingMeasurementMismatchError";
  }
}

/**
 * A recorded ending outcome whose chance was at or below epsilon where it
 * was measured: the record is not a record of a game under rules 1.0.
 */
export class EndingOutcomeImpossibleError extends Error {
  constructor(readonly square: number, readonly recorded: 0 | 1) {
    super(`The recorded ending finds square ${indexToSquareName(square)} ${recorded === 1 ? "occupied" : "empty"}, which could not happen there`);
    this.name = "EndingOutcomeImpossibleError";
  }
}

/**
 * Measure every square that is not classical (0 < P < 1) when the ending
 * begins, in order a1, b1, ..., h8, then return the board read back from it.
 * The set is fixed before the first draw: a square the earlier draws leave
 * nearly certain is still measured, and the simulator projects nothing
 * between the draws (rules 1.0, Ending by measurement). Pure apart from the
 * simulator: `gameData` is not touched.
 *
 * With no `recorded`, each square is a free random draw. With `recorded`
 * (a replay), each square is forced to its recorded outcome; the recorded
 * squares must be exactly the squares measured here, or this throws
 * EndingMeasurementMismatchError. A recorded outcome whose chance was at or
 * below epsilon gives the other one. A record from rules 1.0 on is then not
 * a record of a game (rules 1.0, A move's own measurement): with
 * `checked` this throws EndingOutcomeImpossibleError. Unchecked (an older
 * record), the result holds the outcome as measured.
 */
export function measureWholeBoard(
  gameData: QChessGameData,
  simulator: BoardMeasurer,
  recorded?: readonly EndingMeasurement[],
  checked = false
): QChessGameData {
  const uncertain: number[] = [];
  for (let sq = 0; sq < 64; sq++) {
    const p = simulator.getExistenceProbability(sq);
    if (!isEmptyProbability(p) && !isFullProbability(p)) uncertain.push(sq);
  }
  if (recorded) {
    const recordedSquares = recorded.map((m) => m.square);
    if (recordedSquares.length !== uncertain.length || recordedSquares.some((sq, i) => sq !== uncertain[i])) {
      throw new EndingMeasurementMismatchError(uncertain, recordedSquares);
    }
  }
  const endingMeasurement: EndingMeasurement[] = uncertain.map((square, i) => {
    const outcome = simulator.measureSquare(square, recorded ? recorded[i].outcome : -1) === 1 ? 1 : 0;
    if (checked && recorded && outcome !== recorded[i].outcome) {
      throw new EndingOutcomeImpossibleError(square, recorded[i].outcome);
    }
    return { square, outcome };
  });
  const next = cloneGameData(gameData);
  // The draws are random: the record keeps them, or the final board is lost.
  next.position.endingMeasurement = endingMeasurement;
  for (let sq = 0; sq < 64; sq++) {
    next.board.probabilities[sq] = simulator.getExistenceProbability(sq);
  }
  // A measured square holds its outcome exactly. qc-game reads it so since
  // its existence read went exact at the edges, but no projection follows
  // to release the property, so a simulator that reads the rounded sum
  // (0.9999999999999998) is still corrected here.
  for (const m of endingMeasurement) next.board.probabilities[m.square] = m.outcome;
  prunePiecesByProbabilities(next);
  return next;
}

/** Who won a measured ending, read off the measured board. */
export function measuredEndingResult(measured: QChessGameData): "white_win" | "black_win" | "draw" {
  return detectKingCapture(measured) ?? "draw";
}
