import type { QChessGameData } from "./types";

/**
 * The rules' epsilon, e^-14 (rules 1.0, Sec. 2), the qc-game engine's
 * kProbabilityEpsilon. After every move the engine measures every square
 * whose probability is at or below it, or at or above 1 minus it, and a
 * measurement outcome whose chance is at or below it gives the other one.
 * Probabilities are compared in double precision on both sides of the wasm.
 *
 * It is not the line between empty and full and superposed: a square is
 * empty or full only at exactly 0 or 1 (isEmptyProbability, isFullProbability).
 * A square the projection's postselection leaves within epsilon keeps its
 * label until the next move's projection measures it.
 */
export const PROBABILITY_EPSILON = 8.315287191035679e-7;

/**
 * The rules' empty square (Sec. 2): probability exactly 0. A measured square
 * reads exactly 0 or 1, since the engine releases its property. Every
 * legality test, here and in the SDK's generators, asks this function.
 */
export function isEmptyProbability(p: number): boolean {
  return p === 0;
}

/** The rules' full square: probability exactly 1. */
export function isFullProbability(p: number): boolean {
  return p === 1;
}

/** Neither empty nor full: a square in superposition, carrying amplitude a measurement can collapse. */
export function isSuperposed(p: number): boolean {
  return !isEmptyProbability(p) && !isFullProbability(p);
}

/**
 * The total piece count the fifty-move rule watches: the sum of every
 * square's probability.
 */
export function totalPieceCount(probabilities: readonly number[]): number {
  let count = 0;
  for (const p of probabilities) count += p;
  return count;
}

/**
 * Update the quantum fifty-move counter from the change in total piece count.
 * It resets when the count has changed by a whole piece, at least
 * 1 - PROBABILITY_EPSILON so that summing superposed squares' rounding never
 * hides a capture (Chris, 2026-11-04; it was 0.9999).
 * It lives here, beside totalPieceCount, so rules.ts and execution.ts both
 * read it from a module that imports neither.
 */
export function updateFiftyMoveCounter(gameData: QChessGameData): { fiftyCount: number; fiftyPieceCount: number } {
  const pieceCount = totalPieceCount(gameData.board.probabilities);

  if (Math.abs(pieceCount - gameData.board.fiftyPieceCount) >= 1 - PROBABILITY_EPSILON) {
    return { fiftyCount: 0, fiftyPieceCount: pieceCount };
  }
  return { fiftyCount: gameData.board.fiftyCount + 1, fiftyPieceCount: gameData.board.fiftyPieceCount };
}

const FILES = "abcdefgh";

export type PieceColor = "white" | "black";

export function indexToSquareName(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > 63) {
    throw new Error(`Invalid square index: ${index}`);
  }
  const file = FILES[index % 8];
  const rank = Math.floor(index / 8) + 1;
  return `${file}${rank}`;
}

export function squareNameToIndex(square: string): number {
  if (!/^[a-h][1-8]$/.test(square)) {
    throw new Error(`Invalid square: ${square}`);
  }
  const file = FILES.indexOf(square[0]);
  const rank = Number(square[1]) - 1;
  return rank * 8 + file;
}

export function getFile(index: number): number {
  return index % 8;
}

export function getRank(index: number): number {
  return Math.floor(index / 8);
}

export function isOnBoard(index: number): boolean {
  return index >= 0 && index < 64;
}

export function isWhitePiece(piece: string): boolean {
  return piece >= "A" && piece <= "Z";
}

export function isBlackPiece(piece: string): boolean {
  return piece >= "a" && piece <= "z";
}

export function getPieceColor(piece: string): PieceColor | null {
  if (isWhitePiece(piece)) {
    return "white";
  }
  if (isBlackPiece(piece)) {
    return "black";
  }
  return null;
}

export function isEnemyPiece(piece: string, color: PieceColor): boolean {
  return color === "white" ? isBlackPiece(piece) : isWhitePiece(piece);
}

/**
 * The rank of an en passant square that a pawn of `color` may move onto. The
 * square belongs to the side that did not make the two-square advance: White
 * advancing sets a rank-3 square, which only Black may take, and Black
 * advancing sets a rank-6 square, which only White may take (Chris,
 * 2026-11-04, rule D3). The legal move generators and the move reader both
 * ask this, so a pawn of the advancing side never reads as en passant.
 */
export function enPassantRankFor(color: PieceColor): number {
  return color === "white" ? 5 : 2;
}
