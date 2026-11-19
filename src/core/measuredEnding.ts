/**
 * measuredEnding.ts — How the fifty-move and threefold repetition rules end
 * a game.
 *
 * Reaching either rule does not draw on the spot. Every square still in
 * superposition is measured, each a random draw, and the kings left on the board decide it: both
 * kings standing is a draw, one king standing wins for that side, and neither
 * is a draw.
 *
 * The measurement draws random outcomes, so exactly one party may run it. In
 * a local game that is the match runner; online it is the relay, and in
 * correspondence the Convex engine action. Clients of those two take the
 * server's verdict and never measure for themselves.
 */

import { indexToSquareName, isSuperposed } from "./board";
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
 * Numbers that draw an ending's outcomes in place of the simulator's own
 * draw, so a seeded caller fixes them: one number in [0, 1) for each square
 * the ending measures, in the order the squares are measured. Numbers past
 * the last square are not used.
 */
export interface EndingNumbers {
  readonly numbers: readonly number[];
}

/** Ending numbers that can't draw the ending: one isn't finite and in [0, 1), or there are fewer than the squares it measures. */
export class EndingNumbersError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "EndingNumbersError";
  }
}

/** Throws EndingNumbersError unless every number is finite and in [0, 1). */
export function checkEndingNumbers(numbers: readonly number[]): void {
  if (!Array.isArray(numbers)) throw new EndingNumbersError("the ending's numbers must be a list of numbers in [0, 1)");
  for (let i = 0; i < numbers.length; i++) {
    const n = numbers[i];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n >= 1) {
      throw new EndingNumbersError(`the ending's number ${i} is ${String(n)}; each must be a number in [0, 1)`);
    }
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
 * With no `given`, each square is a free random draw. With numbers
 * (EndingNumbers), the i-th measured square is found occupied when the
 * i-th number is below its probability of being occupied, read after the
 * squares before it were measured, and empty otherwise; fewer numbers than
 * squares, or a number not finite and in [0, 1), throws EndingNumbersError
 * before anything is measured. With recorded outcomes (a replay), each
 * square is forced to its recorded outcome; the recorded squares must be
 * exactly the squares measured here, or this throws
 * EndingMeasurementMismatchError. A forced outcome whose chance was at or
 * below epsilon gives the other one. A record from rules 1.0 on is then not
 * a record of a game (rules 1.0, A move's own measurement): with
 * `checked` this throws EndingOutcomeImpossibleError. Unchecked (an older
 * record), the result holds the outcome as measured. `checked` applies to
 * recorded outcomes only.
 */
export function measureWholeBoard(
  gameData: QChessGameData,
  simulator: BoardMeasurer,
  given?: readonly EndingMeasurement[] | EndingNumbers,
  checked = false
): QChessGameData {
  const uncertain: number[] = [];
  for (let sq = 0; sq < 64; sq++) {
    const p = simulator.getExistenceProbability(sq);
    if (isSuperposed(p)) uncertain.push(sq);
  }
  const numbers = given !== undefined && "numbers" in given ? given.numbers : undefined;
  const recorded = given !== undefined && !("numbers" in given) ? given : undefined;
  if (numbers) {
    checkEndingNumbers(numbers);
    if (numbers.length < uncertain.length) {
      throw new EndingNumbersError(`the ending measures ${uncertain.length} squares, but ${numbers.length} numbers were given`);
    }
  }
  if (recorded) {
    const recordedSquares = recorded.map((m) => m.square);
    if (recordedSquares.length !== uncertain.length || recordedSquares.some((sq, i) => sq !== uncertain[i])) {
      throw new EndingMeasurementMismatchError(uncertain, recordedSquares);
    }
  }
  const endingMeasurement: EndingMeasurement[] = uncertain.map((square, i) => {
    const requested = recorded
      ? recorded[i].outcome
      : numbers
        ? (numbers[i] < simulator.getExistenceProbability(square) ? 1 : 0)
        : -1;
    const outcome = simulator.measureSquare(square, requested) === 1 ? 1 : 0;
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
