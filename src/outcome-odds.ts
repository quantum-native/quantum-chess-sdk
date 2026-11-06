// The exact odds of a move's measurement, read from the simulation. Kept out
// of the move generators (measurement.ts): it compares an outcome's chance,
// not a square, against the rules' epsilon, as the engine does.

import { isFullProbability, PROBABILITY_EPSILON, type QChessGameData } from "./core";
import type { QuantumChessAdapter } from "./quantum";

import { measurementCondition } from "./measurement";
import type { QCMoveChoice } from "./types";

/**
 * The exact probability that a standard move's measurement passes, from the
 * quantum state before the move; undefined when the move has no measurement.
 *
 * Unlike measurementPassProbability, which reads single squares off the board
 * and gives up on a condition over several superposed squares, this reads the
 * joint probability from the simulation by the chain rule: P(A and B) =
 * P(A) P(B | A). Each term is read, then measured to the outcome the
 * condition asks for, and the next term is read in the state that leaves;
 * the state is rolled back afterwards. The board is untouched, and the
 * simulation's own reads come back equal to within double-precision
 * rounding (the rollback restores the state with its amplitudes summed in
 * another order).
 * The engine's epsilon rule is applied to the result: a pass or a fail whose
 * chance is at or below PROBABILITY_EPSILON reads as impossible, so the
 * value is the chance the engine actually passes the move.
 */
export function exactPassProbability(
  gameData: QChessGameData,
  quantum: QuantumChessAdapter,
  choice: QCMoveChoice,
): number | undefined {
  const terms = measurementCondition(gameData, choice);
  if (!terms) return undefined;
  // Only a condition over several squares in superposition needs the
  // simulation measured; the last square is read, never measured, so a
  // condition with one such square leaves the state untouched.
  const open = terms.filter((t) => !isFullProbability(t.occupied ? gameData.board.probabilities[t.square] : 1 - gameData.board.probabilities[t.square]));
  const needsMeasuring = open.length > 1;
  const snapshot = needsMeasuring ? quantum.captureBookkeeping() : null;
  try {
    let p = 1;
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i];
      const occupied = quantum.getExistenceProbability(term.square);
      const q = term.occupied ? occupied : 1 - occupied;
      // At or below epsilon the whole condition is too, and the engine's
      // forced measurement would give the other outcome, so stop here.
      if (q <= PROBABILITY_EPSILON) return 0;
      p *= q;
      if (needsMeasuring && i < terms.length - 1 && !isFullProbability(q)) {
        quantum.measureSquare(term.square, term.occupied ? 1 : 0);
      }
    }
    // The engine's rule on the move's one measurement: an outcome whose
    // chance is at or below epsilon gives the other.
    if (p <= PROBABILITY_EPSILON) return 0;
    if (1 - p <= PROBABILITY_EPSILON) return 1;
    return p;
  } finally {
    if (snapshot !== null) quantum.restoreBookkeeping(snapshot);
  }
}
