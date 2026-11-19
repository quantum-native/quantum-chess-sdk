// The odds of a move's measurement: off the board when its condition has at
// most one uncertain square, from the simulation when it has more. Kept out
// of the move generators (measurement.ts): it compares an outcome's chance,
// not a square, against the rules' epsilon, as the engine does.

import { isFullProbability, PROBABILITY_EPSILON, type QChessGameData } from "./core";
import type { QuantumChessAdapter } from "./quantum";

import { measurementCondition, type MeasurementTerm } from "./measurement";
import type { QCMoveChoice } from "./types";

/**
 * The exact probability that a standard move's measurement passes, from the
 * quantum state before the move; undefined when the move has no measurement.
 *
 * A condition with at most one uncertain square is read off the board, as
 * measurementPassProbability reads it. One over several superposed squares
 * is read from the simulation by the chain rule: P(A and B) = P(A) P(B | A).
 * Each term is read, then measured to the outcome the condition asks for,
 * and the next term is read in the state that leaves; the state is rolled
 * back afterwards. The board is untouched, and the simulation's own reads
 * come back equal to within double-precision rounding (the rollback
 * restores the state with its amplitudes summed in another order).
 */
export function exactPassProbability(
  gameData: QChessGameData,
  quantum: QuantumChessAdapter,
  choice: QCMoveChoice,
): number | undefined {
  const terms = measurementCondition(gameData, choice);
  if (!terms) return undefined;
  const fromBoard = boardChance(terms, gameData.board.probabilities);
  if (fromBoard !== undefined) return fromBoard;
  // Two or more squares in superposition: measure each term but the last,
  // which is read, never measured.
  const frame = quantum.pushFrame();
  try {
    let p = 1;
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i];
      const q = termChance(term, quantum.getExistenceProbability(term.square));
      // At or below epsilon the whole condition is too, and the engine's
      // forced measurement would give the other outcome, so stop here.
      if (q <= PROBABILITY_EPSILON) return 0;
      p *= q;
      if (i < terms.length - 1 && !isFullProbability(q)) quantum.measureSquare(term.square, term.occupied ? 1 : 0);
    }
    return engineChance(p);
  } finally {
    quantum.rollbackFrame(frame);
  }
}

/**
 * The probability that a measuring move goes through, read off the board
 * before the move: its condition's chance when at most one of the
 * condition's squares is uncertain. Undefined when the move doesn't
 * measure, and when two or more squares are in superposition, whose joint
 * chance only the simulation holds (exactPassProbability reads it). The
 * engine's epsilon rule applies, as in exactPassProbability.
 */
export function measurementPassProbability(gameData: QChessGameData, choice: QCMoveChoice): number | undefined {
  const terms = measurementCondition(gameData, choice);
  return terms ? boardChance(terms, gameData.board.probabilities) : undefined;
}

/** The chance a term holds, from its square's occupation probability. */
function termChance(term: MeasurementTerm, occupied: number): number {
  return term.occupied ? occupied : 1 - occupied;
}

/**
 * The engine's rule on a move's one measurement: an outcome whose chance is
 * at or below PROBABILITY_EPSILON gives the other, so the value is the
 * chance the engine actually passes the move.
 */
function engineChance(p: number): number {
  if (p <= PROBABILITY_EPSILON) return 0;
  if (1 - p <= PROBABILITY_EPSILON) return 1;
  return p;
}

/**
 * A condition's chance from the board's probabilities: exact when at most
 * one term is uncertain, since every other term then holds or fails for
 * certain; undefined when two or more are.
 */
function boardChance(terms: readonly MeasurementTerm[], probabilities: readonly number[]): number | undefined {
  const chances = terms.map((t) => termChance(t, probabilities[t.square] ?? 0));
  if (chances.some((q) => q <= PROBABILITY_EPSILON)) return 0;
  if (chances.filter((q) => !isFullProbability(q)).length > 1) return undefined;
  return engineChance(chances.reduce((p, q) => p * q, 1));
}
