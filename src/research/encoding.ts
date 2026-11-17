// Fixed-size encodings of a position and of a move, for learning methods
// that need tensors and a fixed action space. Both are specified here
// exactly, so they can be written again in another language and give the
// same numbers; the SDK paper repeats the specification.
//
// Squares are numbered a1 = 0, b1 = 1, ..., h1 = 7, a2 = 8, ..., h8 = 63:
// index = 8 * rank + file, with rank and file counted from 0. Both encodings
// are absolute, always from White's side of the board; the side to move is
// a plane of its own.

import { isSuperposed, type QChessGameData } from "../core";

import type { QCLegalMoveSet, QCMoveChoice } from "../types";
import { choiceRiders } from "../move-choice";

// ---------------------------------------------------------------------------
// Observation planes (version 1)
// ---------------------------------------------------------------------------

/** Version of the plane layout below. A change to the layout is a new version. */
export const OBSERVATION_VERSION = 1;

/** Piece labels in plane order: White's then Black's. */
export const OBSERVATION_LABELS = ["P", "N", "B", "R", "Q", "K", "p", "n", "b", "r", "q", "k"] as const;

/**
 * Plane indices. Each plane is 64 floats, square-indexed as above, and the
 * observation is the planes one after another: value(plane, square) sits at
 * plane * 64 + square.
 *
 *   0-11  one plane per label in OBSERVATION_LABELS order: the square's
 *         probability where the square carries that label, else 0
 *   12    1 where the square is in superposition (probability strictly
 *         between 0 and 1), else 0
 *   13    every square 1 if White is to move, 0 if Black is
 *   14-17 every square 1 while the right holds: White kingside, White
 *         queenside, Black kingside, Black queenside
 *   18    1 on the en passant square, if there is one
 *   19    every square the fifty-move counter divided by 100
 *   20    every square the number of times the current position has occurred
 *         in the current run of quiet moves, divided by 3 (Rules 1.0,
 *         threefold repetition)
 */
export const OBSERVATION_PLANES = 21;
export const OBSERVATION_SIZE = OBSERVATION_PLANES * 64;

const PLANE_SUPERPOSED = 12;
const PLANE_WHITE_TO_MOVE = 13;
const PLANE_CASTLING = 14;
const PLANE_EN_PASSANT = 18;
const PLANE_FIFTY = 19;
const PLANE_REPETITION = 20;

const LABEL_PLANE: Record<string, number> = Object.fromEntries(OBSERVATION_LABELS.map((l, i) => [l, i]));

/**
 * The position as OBSERVATION_PLANES planes of 64 squares. Writes into `out`
 * when given (it must hold OBSERVATION_SIZE floats) and returns it.
 *
 * The observation is what a player sees: labels and each square's own
 * probability. It does not determine the quantum state, which also holds
 * correlations and phases; only the moves that built it do (the position
 * string). Two positions with equal observations can play differently.
 */
export function encodeObservation(gameData: Readonly<QChessGameData>, out?: Float32Array): Float32Array {
  const planes = out ?? new Float32Array(OBSERVATION_SIZE);
  if (planes.length !== OBSERVATION_SIZE) throw new Error(`encodeObservation: out must hold ${OBSERVATION_SIZE} floats`);
  planes.fill(0);
  const board = gameData.board;
  for (let sq = 0; sq < 64; sq++) {
    const p = board.probabilities[sq] ?? 0;
    const plane = LABEL_PLANE[board.pieces[sq]];
    if (plane !== undefined && p > 0) planes[plane * 64 + sq] = p;
    if (isSuperposed(p)) planes[PLANE_SUPERPOSED * 64 + sq] = 1;
  }
  const fill = (plane: number, value: number) => {
    if (value !== 0) planes.fill(value, plane * 64, plane * 64 + 64);
  };
  fill(PLANE_WHITE_TO_MOVE, board.ply % 2 === 0 ? 1 : 0);
  for (let bit = 0; bit < 4; bit++) fill(PLANE_CASTLING + bit, board.castleFlags & (1 << bit) ? 1 : 0);
  if (board.enPassantSquare >= 0 && board.enPassantSquare < 64) planes[PLANE_EN_PASSANT * 64 + board.enPassantSquare] = 1;
  fill(PLANE_FIFTY, board.fiftyCount / 100);
  const run = board.repetitionPositions;
  const current = run[run.length - 1];
  fill(PLANE_REPETITION, current === undefined ? 0 : run.filter((k) => k === current).length / 3);
  return planes;
}

// ---------------------------------------------------------------------------
// Action index (version 1)
// ---------------------------------------------------------------------------

/** Version of the action index below. */
export const ACTION_VERSION = 1;

/**
 * One integer per move, over five blocks:
 *
 *   standard   [0, 4096)          from * 64 + to. Every jump, slide, capture,
 *                                 en passant and castle (the king's squares)
 *                                 that does not promote.
 *   promotion  [4096, 4288)       4096 + ((color * 8 + fromFile) * 3 + (toFile - fromFile + 1)) * 4 + piece,
 *                                 color 0 for White (rank 7 to 8) and 1 for
 *                                 Black (rank 2 to 1), piece 0..3 for
 *                                 knight, bishop, rook, queen.
 *   split      [4288, 266432)     4288 + (from * 64 + targetA) * 64 + targetB
 *   merge      [266432, 528576)   266432 + (sourceA * 64 + sourceB) * 64 + to
 *
 * Target and source order count: targetA and sourceA take the share (Table
 * 1). The index has no room for riders, so it covers rulesets without phase
 * rotations or split shares; encodeAction refuses a choice that carries one.
 * Use QCMoveChoice directly under those rulesets.
 */
export const ACTION_STANDARD_BASE = 0;
export const ACTION_PROMOTION_BASE = 4096;
export const ACTION_SPLIT_BASE = 4288;
export const ACTION_MERGE_BASE = ACTION_SPLIT_BASE + 64 * 64 * 64;
export const ACTION_COUNT = ACTION_MERGE_BASE + 64 * 64 * 64;

const PROMOTION_PIECES = ["n", "b", "r", "q"] as const;

function checkSquare(sq: number, what: string): void {
  if (!Number.isInteger(sq) || sq < 0 || sq > 63) throw new Error(`encodeAction: ${what} ${sq} is not a square`);
}

/** The action index of a move. Throws on a choice the index cannot hold. */
export function encodeAction(choice: QCMoveChoice): number {
  // A phase of a whole turn and the standard share of 50 are no rider at all.
  const riders = choiceRiders(choice);
  if (!riders || riders.phaseQuarters || riders.splitShare !== undefined && riders.splitShare !== 0.5) {
    throw new Error("encodeAction: the action index has no riders (phase rotation, split share)");
  }
  switch (choice.type) {
    case "standard": {
      checkSquare(choice.from, "from");
      checkSquare(choice.to, "to");
      if (choice.promotion === undefined) return ACTION_STANDARD_BASE + choice.from * 64 + choice.to;
      const piece = PROMOTION_PIECES.indexOf(choice.promotion.toLowerCase() as (typeof PROMOTION_PIECES)[number]);
      if (piece < 0) throw new Error(`encodeAction: ${choice.promotion} is not a promotion piece`);
      const fromRank = choice.from >> 3;
      const toRank = choice.to >> 3;
      const color = fromRank === 6 && toRank === 7 ? 0 : fromRank === 1 && toRank === 0 ? 1 : -1;
      const df = (choice.to & 7) - (choice.from & 7);
      if (color < 0 || df < -1 || df > 1) throw new Error("encodeAction: not a promotion move");
      return ACTION_PROMOTION_BASE + ((color * 8 + (choice.from & 7)) * 3 + (df + 1)) * 4 + piece;
    }
    case "split":
      checkSquare(choice.from, "from");
      checkSquare(choice.targetA, "targetA");
      checkSquare(choice.targetB, "targetB");
      return ACTION_SPLIT_BASE + (choice.from * 64 + choice.targetA) * 64 + choice.targetB;
    case "merge":
      checkSquare(choice.sourceA, "sourceA");
      checkSquare(choice.sourceB, "sourceB");
      checkSquare(choice.to, "to");
      return ACTION_MERGE_BASE + (choice.sourceA * 64 + choice.sourceB) * 64 + choice.to;
  }
}

/** The move an action index names. Throws outside [0, ACTION_COUNT). */
export function decodeAction(index: number): QCMoveChoice {
  if (!Number.isInteger(index) || index < 0 || index >= ACTION_COUNT) throw new Error(`decodeAction: ${index} is not an action`);
  if (index < ACTION_PROMOTION_BASE) return { type: "standard", from: index >> 6, to: index & 63 };
  if (index < ACTION_SPLIT_BASE) {
    const k = index - ACTION_PROMOTION_BASE;
    const piece = k % 4;
    const dir = Math.floor(k / 4) % 3;
    const slot = Math.floor(k / 12);
    const color = slot >> 3;
    const fromFile = slot & 7;
    const toFile = fromFile + dir - 1;
    if (toFile < 0 || toFile > 7) throw new Error(`decodeAction: ${index} is not a move on the board`);
    const from = color === 0 ? 48 + fromFile : 8 + fromFile;
    const to = color === 0 ? 56 + toFile : toFile;
    return { type: "standard", from, to, promotion: PROMOTION_PIECES[piece] };
  }
  if (index < ACTION_MERGE_BASE) {
    const k = index - ACTION_SPLIT_BASE;
    return { type: "split", from: k >> 12, targetA: (k >> 6) & 63, targetB: k & 63 };
  }
  const k = index - ACTION_MERGE_BASE;
  return { type: "merge", sourceA: k >> 12, sourceB: (k >> 6) & 63, to: k & 63 };
}

/**
 * The legal moves as action indices, ascending, one per move and one per
 * promotion piece. Use it as a sparse mask over ACTION_COUNT.
 *
 * A split whose two targets are both empty is one move in either order (the
 * standard split sends half to each), and the move set lists it once. Its
 * action here is the order with the lower-numbered target first, whichever
 * order the move set happened to list; the other order's action plays the
 * same move if stepped, but is not in the mask. A split listed in both
 * orders (a target already holds amplitude) is two moves, two actions.
 */
export function legalActionIndices(legal: QCLegalMoveSet): Int32Array {
  const out: number[] = [];
  for (const m of legal.standard) {
    if (m.promotionChoices) {
      for (const p of m.promotionChoices) out.push(encodeAction({ type: "standard", from: m.from, to: m.to, promotion: p }));
    } else {
      out.push(encodeAction({ type: "standard", from: m.from, to: m.to }));
    }
  }
  const listed = new Set(legal.splits.map((m) => `${m.from}:${m.targetA}:${m.targetB}`));
  for (const m of legal.splits) {
    const bothOrders = listed.has(`${m.from}:${m.targetB}:${m.targetA}`);
    const [targetA, targetB] = bothOrders || m.targetA < m.targetB ? [m.targetA, m.targetB] : [m.targetB, m.targetA];
    out.push(encodeAction({ type: "split", from: m.from, targetA, targetB }));
  }
  for (const m of legal.merges) out.push(encodeAction({ type: "merge", sourceA: m.sourceA, sourceB: m.sourceB, to: m.to }));
  return Int32Array.from(out).sort();
}
