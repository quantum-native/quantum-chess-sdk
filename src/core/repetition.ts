/**
 * repetition.ts — The threefold repetition rule.
 *
 * Ported from QuantumChessEngine (Game.cpp, threefold_positions). A quantum
 * position cannot be compared from the display board: two boards with the
 * same probabilities can hold different entanglement. So positions only count
 * as repeated across a stretch of moves the simulator never had to touch: a
 * plain jump or slide whose every square was empty or certain. Such a move
 * leaves the quantum part of the board exactly as it was, so two positions in
 * one stretch with the same classical layout are the same position.
 *
 * A plain move whose projection measures a square in superposition ends the
 * stretch too: the quantum part of the board has changed.
 *
 * Any other move ends the stretch and starts a new one, and that includes
 * every capture (the parser gives them the Capture variant). So does a pawn
 * move or a change in castling rights: no earlier position can come back
 * after one, and ending the stretch there keeps the list short.
 *
 * One deliberate difference from the C++: QCE compared occupancy bitboards
 * only, which counts two layouts with pieces swapped as a repetition. The key
 * here names the piece on every square.
 */

import { getFile, getRank, isEmptyProbability, isFullProbability } from "./board";
import { MoveType, MoveVariant, type QChessBoardState, type QChessMove } from "./types";

/** Times a position has to occur to end the game (see measuredEnding.ts). */
export const REPETITION_DRAW_COUNT = 3;

/** Side to move, castling rights, en passant square and the piece on every square. */
export function repetitionKey(board: QChessBoardState): string {
  return `${board.ply % 2}|${board.castleFlags}|${board.enPassantSquare}|${board.pieces.join("")}`;
}

function isClassicalSquare(board: QChessBoardState, sq: number): boolean {
  const p = board.probabilities[sq];
  return isEmptyProbability(p) || isFullProbability(p);
}

/** Every square a slide passes through, both ends included. */
function slidePath(from: number, to: number): number[] {
  const df = Math.sign(getFile(to) - getFile(from));
  const dr = Math.sign(getRank(to) - getRank(from));
  const step = dr * 8 + df;
  if (step === 0) return [from];
  const squares = [from];
  for (let sq = from; sq !== to; ) {
    sq += step;
    squares.push(sq);
  }
  return squares;
}

/**
 * Whether `move`, played on `before` and producing `after`, keeps the stretch
 * of repeatable positions going. `applied` false means a measurement stopped
 * the move, which only a quantum move can do.
 */
function continuesStretch(
  before: QChessBoardState,
  after: QChessBoardState,
  move: QChessMove,
  applied: boolean
): boolean {
  if (!applied) return false;
  if (move.variant === MoveVariant.Excluded || move.variant === MoveVariant.Capture) return false;
  if (move.type !== MoveType.Jump && move.type !== MoveType.Slide) return false;
  if (move.promotionPiece) return false;
  const moved = before.pieces[move.square1];
  if (moved === "P" || moved === "p") return false;
  if (before.castleFlags !== after.castleFlags) return false;
  if (before.enPassantSquare !== after.enPassantSquare) return false;
  const touched = move.type === MoveType.Slide ? slidePath(move.square1, move.square2) : [move.square1, move.square2];
  if (!touched.every((sq) => isClassicalSquare(before, sq))) return false;
  // The projection after the move measured a square in superposition (one
  // within epsilon of empty or full), which changes the quantum part of the
  // board: the earlier positions cannot come back.
  for (let sq = 0; sq < 64; sq++) {
    if (!isClassicalSquare(before, sq) && isClassicalSquare(after, sq)) return false;
  }
  return true;
}

/** The repetition list for `after`, the board `move` produced from `before`. */
export function nextRepetitionPositions(
  before: QChessBoardState,
  after: QChessBoardState,
  move: QChessMove,
  applied: boolean
): string[] {
  const key = repetitionKey(after);
  return continuesStretch(before, after, move, applied)
    ? [...before.repetitionPositions, key]
    : [key];
}

/** How many times the current position has occurred in the current stretch. */
export function repetitionCount(board: QChessBoardState): number {
  const list = board.repetitionPositions;
  const current = list[list.length - 1];
  if (current === undefined) return 0;
  return list.filter((key) => key === current).length;
}

/**
 * Threefold repetition: the current position has occurred three times. The
 * game then ends with a whole-board measurement (see measuredEnding.ts).
 */
export function repetitionRuleReached(board: QChessBoardState): boolean {
  return repetitionCount(board) >= REPETITION_DRAW_COUNT;
}
