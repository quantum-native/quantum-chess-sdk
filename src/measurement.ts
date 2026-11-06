// What a move's measurement actually asks, and how likely it is to pass.
//
// The engine measures one AND-combined condition per move. Which squares go
// into that condition depends on the move's variant, and knowing it lets us
// answer two questions from the board alone:
//
//   - what to report to a search as the branch weight, and
//   - whether undoing the move needs a replay (an uncertain measurement
//     destroys amplitudes; a certain one destroys nothing).

import {
  buildStandardMoveFromSquares,
  isEmptyProbability,
  isFullProbability,
  MoveType,
  MoveVariant,
  type QChessGameData,
  type QChessMove,
} from "./core";

import type { QCMoveChoice } from "./types";

/** Neither empty nor full by the rules' tests, i.e. carrying amplitude to collapse. */
export function isSuperposed(p: number): boolean {
  return !isEmptyProbability(p) && !isFullProbability(p);
}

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
  return squaresBetween(king, move.type === MoveType.KingSideCastle ? king + 3 : king - 3);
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
 * A square that is neither empty nor full makes the outcome uncertain. For
 * the conditions over several squares this can only overstate: entangled
 * squares may make a joint condition certain, and then the search forces an
 * outcome that cannot happen, which the engine answers by drawing the other.
 */
export function measurementOutcomeUncertain(gameData: QChessGameData, move: QChessMove): boolean {
  if (!moveHasMeasurement(move)) return false;
  const probs = gameData.board.probabilities;  const superposed = (sq: number) => isSuperposed(probs[sq] ?? 0);
  if (move.variant === MoveVariant.Excluded) {
    if (move.type === MoveType.KingSideCastle || move.type === MoveType.QueenSideCastle) {
      return castleMeasuredSquares(move).some(superposed);
    }
    return superposed(move.square2);
  }
  if (superposed(move.square1)) return true;
  return move.type === MoveType.Slide && squaresBetween(move.square1, move.square2).some(superposed);
}

/** Squares strictly between two squares on a shared rank, file, or diagonal. */
export function squaresBetween(from: number, to: number): number[] {
  const fileStep = Math.sign((to & 7) - (from & 7));
  const rankStep = Math.sign((to >> 3) - (from >> 3));
  const step = rankStep * 8 + fileStep;
  if (step === 0) return [];
  const out: number[] = [];
  for (let sq = from + step; sq !== to; sq += step) {
    if (sq < 0 || sq > 63) return []; // not a straight line; nothing between
    out.push(sq);
  }
  return out;
}

/**
 * Probability that a measuring move goes through, read off the state before
 * the move. Returns undefined when the move doesn't measure, and for the
 * cases whose condition spans several superposed squares at once (a slide
 * capture past a superposed square, castling through one) — those need a
 * joint distribution over the whole predicate set, which the adapter doesn't
 * expose, and a wrong number would be worse than none.
 *
 * The conditions, by variant:
 *
 *   Excluded (move into a square that may be occupied)
 *     target is empty                          → 1 - P(target)
 *   Capture
 *     source is occupied, and for a slide every square along the path is
 *     empty                                    → P(source), when no path
 *                                                square is superposed
 *
 * A capture is never gated on its target: the target's amplitude is
 * entangled into the capture rather than measured, so a capture from a
 * fully-present source always goes through even onto a superposed square.
 */
export function measurementPassProbability(
  gameData: QChessGameData,
  choice: QCMoveChoice
): number | undefined {
  if (choice.type !== "standard") return undefined;

  const piece = gameData.board.pieces[choice.from];
  if (!piece || piece === ".") return undefined;

  const probs = gameData.board.probabilities;
  const move = buildStandardMoveFromSquares(choice.from, choice.to, gameData);

  if (move.variant === MoveVariant.Excluded) {
    // Castling measures the squares between king and rook, not the target.
    if (move.type === MoveType.KingSideCastle || move.type === MoveType.QueenSideCastle) {
      return undefined;
    }
    return 1 - (probs[choice.to] ?? 0);
  }

  if (move.variant === MoveVariant.Capture) {
    if (move.type === MoveType.Slide) {
      for (const sq of squaresBetween(choice.from, choice.to)) {
        if (isSuperposed(probs[sq] ?? 0)) return undefined;
      }
    }
    return probs[choice.from] ?? 0;
  }

  return undefined;
}

/**
 * Whether a move's measurement can change the position: true unless its
 * outcome is already certain. A certain measurement still reports
 * `measured`, but it collapses nothing. The projection the engine runs after
 * every move only touches squares within PROBABILITY_EPSILON of empty or
 * full, whose measurement changes the position by at most that much, so it
 * is not a collapse this has to predict. An unknown probability counts as
 * uncertain.
 */
export function measurementCanCollapse(
  gameData: QChessGameData,
  choice: QCMoveChoice
): boolean {
  const p = measurementPassProbability(gameData, choice);
  return p === undefined || isSuperposed(p);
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
    for (const square of squaresBetween(move.square1, move.square2)) terms.push({ square, occupied: false });
  }
  return terms;
}
