// What a move's measurement actually asks, and how likely it is to pass.
//
// The engine measures one AND-combined condition per move. Which squares go
// into that condition depends on the move's variant, and knowing it lets us
// say from the board alone what to report to a search as the branch weight.

import {
  buildStandardMoveFromSquares,
  isSuperposed,
  MoveType,
  MoveVariant,
  type QChessGameData,
  type QChessMove,
  slidePathSquares,
} from "./core";

import type { QCMoveChoice } from "./types";

/**
 * Whether a standard move has a measurement in the rules' Table 1: every
 * capture (jump, slide, pawn capture, en passant onto an enemy label) and
 * every excluded move (excluded jump or slide, en passant or castle). The
 * engine records `.m1` or `.m0` on each of these, even when the outcome was
 * certain. Basic moves, splits and merges have none.
 */
export function moveHasMeasurement(move: Pick<QChessMove, "variant">): boolean {
  return move.variant === MoveVariant.Capture || move.variant === MoveVariant.Excluded;
}

/**
 * The squares an excluded castle measures empty: E(e1,h1) is f1 and g1, and
 * E(e1,b1) is c1 and d1. The queenside b1 is a control, not measured.
 */
function castleMeasuredSquares(move: QChessMove): number[] {
  const king = move.square1;
  return slidePathSquares(king, move.type === MoveType.KingSideCastle ? king + 3 : king - 3);
}

/**
 * Whether a standard move's Table 1 measurement can go either way, read off
 * the board before the move. False for a move with no measurement.
 *
 *   excluded jump, slide or en passant   M[n_t=0]          the target
 *   excluded castle                      M[E(e1,h1)] etc.  f1,g1 or c1,d1
 *   jump capture, pawn capture,
 *   en passant capture                   M[n_s=1]          the source
 *   slide capture                        M[n_s=1 ∧ E(s,t)] the source or the path
 *
 * Whether a square the measurement reads is neither empty nor full. With
 * one such square the outcome can go either way. With several, entanglement
 * can make their joint condition certain, so this says only that the
 * outcome may be uncertain: a search that forces both outcomes has the
 * impossible one refused.
 */
export function measurementReadsSuperposition(gameData: QChessGameData, move: QChessMove): boolean {
  if (!moveHasMeasurement(move)) return false;
  const probs = gameData.board.probabilities;  const superposed = (sq: number) => isSuperposed(probs[sq] ?? 0);
  if (move.variant === MoveVariant.Excluded) {
    if (move.type === MoveType.KingSideCastle || move.type === MoveType.QueenSideCastle) {
      return castleMeasuredSquares(move).some(superposed);
    }
    return superposed(move.square2);
  }
  if (superposed(move.square1)) return true;
  return move.type === MoveType.Slide && slidePathSquares(move.square1, move.square2).some(superposed);
}

/** One square of a measurement's condition and the occupation the condition asks of it. */
export interface MeasurementTerm {
  square: number;
  occupied: boolean;
}

/**
 * The condition a standard move's measurement asks, as in the rules' Table 1,
 * one term per square, all of which must hold for the move to pass; null when
 * the move has no measurement.
 *
 *   excluded jump, slide or en passant   n_t = 0
 *   excluded castle                      E(e1,h1) or E(e1,b1): f1,g1 or c1,d1 empty
 *   jump capture, pawn capture,
 *   en passant capture                   n_s = 1
 *   slide capture                        n_s = 1 and every square between s and t empty
 */
export function measurementCondition(gameData: QChessGameData, choice: QCMoveChoice): MeasurementTerm[] | null {
  if (choice.type !== "standard") return null;
  const piece = gameData.board.pieces[choice.from];
  if (!piece || piece === ".") return null;
  const move = buildStandardMoveFromSquares(choice.from, choice.to, gameData);
  if (!moveHasMeasurement(move)) return null;
  if (move.variant === MoveVariant.Excluded) {
    if (move.type === MoveType.KingSideCastle || move.type === MoveType.QueenSideCastle) {
      return castleMeasuredSquares(move).map((square) => ({ square, occupied: false }));
    }
    return [{ square: move.square2, occupied: false }];
  }
  const terms: MeasurementTerm[] = [{ square: move.square1, occupied: true }];
  if (move.type === MoveType.Slide) {
    for (const square of slidePathSquares(move.square1, move.square2)) terms.push({ square, occupied: false });
  }
  return terms;
}
