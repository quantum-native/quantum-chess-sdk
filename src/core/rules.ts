import {
  enPassantRankFor,
  getFile,
  getPieceColor,
  getRank,
  isEnemyPiece,
  isEmptyProbability,
  isFullProbability,
  isOnBoard,
  updateFiftyMoveCounter,
  type PieceColor
} from "./board";
import { buildStandardMoveFromSquares, parseMoveString, reachesLastRank } from "./move";
import { nextRepetitionPositions } from "./repetition";
import { cloneGameData } from "./state";
import { MoveType, type QChessGameData, type QChessMove } from "./types";

export interface LegalTargetOptions {
  ignoreTurnOrder?: boolean;
  /** When false, getSplitTargets returns no targets (variant rules). Defaults to allowed. */
  allowSplit?: boolean;
  /** When false, getMergeTargets returns no targets (variant rules). Defaults to allowed. */
  allowMerge?: boolean;
}

// ---------------------------------------------------------------------------
// Geometry, precomputed: for every square, where each piece's movement
// reaches on an empty board. A jump lists its squares; a slide lists one ray
// per direction, nearest square first, and the walk stops at the first full
// square. Targets are listed in this order.
// ---------------------------------------------------------------------------

type Step = readonly [file: number, rank: number];

const KNIGHT_STEPS: readonly Step[] = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
const KING_STEPS: readonly Step[] = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
const ROOK_DIRECTIONS: readonly Step[] = [[0, 1], [0, -1], [1, 0], [-1, 0]];
const BISHOP_DIRECTIONS: readonly Step[] = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

function toIndex(file: number, rank: number): number {
  return rank * 8 + file;
}

function onBoard(file: number, rank: number): boolean {
  return file >= 0 && file < 8 && rank >= 0 && rank < 8;
}

/** table[square] = the squares one step away. */
function jumpTable(steps: readonly Step[]): readonly (readonly number[])[] {
  const table: number[][] = [];
  for (let sq = 0; sq < 64; sq++) {
    const targets: number[] = [];
    for (const [df, dr] of steps) {
      const file = getFile(sq) + df;
      const rank = getRank(sq) + dr;
      if (onBoard(file, rank)) targets.push(toIndex(file, rank));
    }
    table.push(targets);
  }
  return table;
}

/** table[square][direction] = the squares along that direction to the edge. */
function rayTable(directions: readonly Step[]): readonly (readonly (readonly number[])[])[] {
  const table: number[][][] = [];
  for (let sq = 0; sq < 64; sq++) {
    const rays: number[][] = [];
    for (const [df, dr] of directions) {
      const ray: number[] = [];
      for (let file = getFile(sq) + df, rank = getRank(sq) + dr; onBoard(file, rank); file += df, rank += dr) {
        ray.push(toIndex(file, rank));
      }
      rays.push(ray);
    }
    table.push(rays);
  }
  return table;
}

const KNIGHT_JUMPS = jumpTable(KNIGHT_STEPS);
const KING_JUMPS = jumpTable(KING_STEPS);
const ROOK_RAYS = rayTable(ROOK_DIRECTIONS);
const BISHOP_RAYS = rayTable(BISHOP_DIRECTIONS);
const QUEEN_RAYS = rayTable([...ROOK_DIRECTIONS, ...BISHOP_DIRECTIONS]);

function currentTurnColor(ply: number): PieceColor {
  return ply % 2 === 0 ? "white" : "black";
}

export function isSquareEmpty(gameData: QChessGameData, square: number): boolean {
  return isEmptyProbability(gameData.board.probabilities[square]);
}

export function isSquareFull(gameData: QChessGameData, square: number): boolean {
  return isFullProbability(gameData.board.probabilities[square]);
}

/**
 * Where a piece may land, given the square, the mover's color and its piece
 * letter. A plain function, not a closure, so the walks below allocate
 * nothing but their result.
 */
type LandingTest = (gameData: QChessGameData, square: number, color: PieceColor, piece: string) => boolean;

/** A standard move lands on any square that is not full, or that carries an enemy label. */
const isStandardTarget: LandingTest = (gameData, square, color) =>
  !isSquareFull(gameData, square) || isEnemyPiece(gameData.board.pieces[square], color);

/**
 * A split target is empty, or not full and carrying the moving piece's own
 * label. A full square of its own label absorbs nothing, so it is no target
 * (Chris, 2026-11-04, rule D2). A record from before the rules were
 * versioned may still hold one; its replay is not checked
 * (replayChecksLegality).
 */
const isSplitTarget: LandingTest = (gameData, square, _color, piece) =>
  isSquareEmpty(gameData, square) || (gameData.board.pieces[square] === piece && !isSquareFull(gameData, square));

function collectJumpTargets(
  gameData: QChessGameData,
  jumps: readonly number[],
  color: PieceColor,
  piece: string,
  canLandOn: LandingTest
): number[] {
  const targets: number[] = [];
  for (let i = 0; i < jumps.length; i++) {
    if (canLandOn(gameData, jumps[i], color, piece)) targets.push(jumps[i]);
  }
  return targets;
}

function collectSlidingTargets(
  gameData: QChessGameData,
  rays: readonly (readonly number[])[],
  color: PieceColor,
  piece: string,
  canLandOn: LandingTest
): number[] {
  const targets: number[] = [];
  for (let d = 0; d < rays.length; d++) {
    const ray = rays[d];
    for (let i = 0; i < ray.length; i++) {
      const square = ray[i];
      if (canLandOn(gameData, square, color, piece)) targets.push(square);
      if (isSquareFull(gameData, square)) break;
    }
  }
  return targets;
}

function hasCastleRight(castleFlags: number, color: PieceColor, side: "king" | "queen"): boolean {
  // Bit mapping matches FEN convention: K=1, Q=2, k=4, q=8
  if (color === "white") {
    return side === "king" ? (castleFlags & 1) !== 0 : (castleFlags & 2) !== 0;
  }
  return side === "king" ? (castleFlags & 4) !== 0 : (castleFlags & 8) !== 0;
}

/** Appends the king's castling targets to `targets`. */
function collectKingCastleTargets(gameData: QChessGameData, source: number, color: PieceColor, targets: number[]): void {
  const expectedSource = color === "white" ? 4 : 60;
  if (source !== expectedSource) {
    return;
  }
  // The side's own rook must stand on the corner. A right can outlive its
  // rook only in a set-up position (sandbox edits, a loaded FEN), and there
  // the engine would write a rook onto f1/d1 and clear whatever held the corner.
  const rook = color === "white" ? "R" : "r";
  const pieces = gameData.board.pieces;

  if (
    hasCastleRight(gameData.board.castleFlags, color, "king") &&
    pieces[source + 3] === rook &&
    !isSquareFull(gameData, source + 1) &&
    !isSquareFull(gameData, source + 2)
  ) {
    targets.push(source + 2);
  }

  if (
    hasCastleRight(gameData.board.castleFlags, color, "queen") &&
    pieces[source - 4] === rook &&
    !isSquareFull(gameData, source - 1) &&
    !isSquareFull(gameData, source - 2) &&
    !isSquareFull(gameData, source - 3)
  ) {
    targets.push(source - 2);
  }
}

function collectPawnTargets(gameData: QChessGameData, source: number, color: PieceColor): number[] {
  const targets: number[] = [];
  const sourceFile = getFile(source);
  const sourceRank = getRank(source);
  const forward = color === "white" ? 1 : -1;
  const startRank = color === "white" ? 1 : 6;
  const nextRank = sourceRank + forward;
  if (nextRank < 0 || nextRank > 7) {
    return targets;
  }

  // Forward: blocked only by a full square, and the double step only from
  // the start rank past an unblocked first square.
  const oneStep = toIndex(sourceFile, nextRank);
  if (!isSquareFull(gameData, oneStep)) {
    targets.push(oneStep);
    if (sourceRank === startRank) {
      const twoStep = toIndex(sourceFile, sourceRank + 2 * forward);
      if (!isSquareFull(gameData, twoStep)) {
        targets.push(twoStep);
      }
    }
  }

  // Diagonals: onto a square that carries an enemy label and is not empty,
  // or onto the en passant square when the other side set it (rank 6 for
  // White, rank 3 for Black). Never onto a friendly label.
  for (let targetFile = sourceFile - 1; targetFile <= sourceFile + 1; targetFile += 2) {
    if (targetFile < 0 || targetFile > 7) {
      continue;
    }
    const target = toIndex(targetFile, nextRank);
    if (isEnemyPiece(gameData.board.pieces[target], color) && !isSquareEmpty(gameData, target)) {
      targets.push(target);
    } else if (gameData.board.enPassantSquare === target && nextRank === enPassantRankFor(color)) {
      targets.push(target);
    }
  }

  return targets;
}

/**
 * Where a piece reaches by its own movement. Castling is not in here: it is a
 * standard move only, and a split or merge onto a castling square would move
 * the king two squares with the rook left behind.
 */
function collectNonPawnTargets(
  gameData: QChessGameData,
  source: number,
  piece: string,
  color: PieceColor,
  canLandOn: LandingTest
): number[] {
  switch (piece) {
    case "N":
    case "n":
      return collectJumpTargets(gameData, KNIGHT_JUMPS[source], color, piece, canLandOn);
    case "K":
    case "k":
      return collectJumpTargets(gameData, KING_JUMPS[source], color, piece, canLandOn);
    case "B":
    case "b":
      return collectSlidingTargets(gameData, BISHOP_RAYS[source], color, piece, canLandOn);
    case "R":
    case "r":
      return collectSlidingTargets(gameData, ROOK_RAYS[source], color, piece, canLandOn);
    case "Q":
    case "q":
      return collectSlidingTargets(gameData, QUEEN_RAYS[source], color, piece, canLandOn);
    default:
      return [];
  }
}

/**
 * Every square a standard move of the piece on `source` may go to. This is
 * the one standard-move generator: the board's highlights, the legality
 * check (isLegalMove), SAN import, the SDK's legal move list and its
 * king-safety guard all read it. With `ignoreTurnOrder` a piece of either
 * side moves.
 */
export function getLegalTargets(gameData: QChessGameData, source: number, options?: LegalTargetOptions): number[] {
  if (!isOnBoard(source)) {
    return [];
  }

  const piece = gameData.board.pieces[source];
  const color = getPieceColor(piece);
  if (!color || (!options?.ignoreTurnOrder && color !== currentTurnColor(gameData.board.ply))) {
    return [];
  }

  switch (piece) {
    case "P":
    case "p":
      return collectPawnTargets(gameData, source, color);
    case "K":
    case "k": {
      const targets = collectNonPawnTargets(gameData, source, piece, color, isStandardTarget);
      collectKingCastleTargets(gameData, source, color, targets);
      return targets;
    }
    default:
      return collectNonPawnTargets(gameData, source, piece, color, isStandardTarget);
  }
}

export function getSplitTargets(gameData: QChessGameData, source: number, options?: LegalTargetOptions): number[] {
  if (options?.allowSplit === false || !isOnBoard(source)) {
    return [];
  }
  const piece = gameData.board.pieces[source];
  const color = getPieceColor(piece);
  if (!color || (!options?.ignoreTurnOrder && color !== currentTurnColor(gameData.board.ply)) || piece.toLowerCase() === "p") {
    return [];
  }
  return collectNonPawnTargets(gameData, source, piece, color, isSplitTarget);
}

export function getMergeTargets(gameData: QChessGameData, sourceA: number, sourceB: number, options?: LegalTargetOptions): number[] {
  if (options?.allowMerge === false || !isOnBoard(sourceA) || !isOnBoard(sourceB) || sourceA === sourceB) {
    return [];
  }
  const pieceA = gameData.board.pieces[sourceA];
  const pieceB = gameData.board.pieces[sourceB];
  if (pieceA === "." || pieceA !== pieceB) {
    return [];
  }
  const color = getPieceColor(pieceA);
  if (!color || (!options?.ignoreTurnOrder && color !== currentTurnColor(gameData.board.ply)) || pieceA.toLowerCase() === "p") {
    return [];
  }
  // Two fully present pieces have nothing to merge: on the simulator the
  // move plays out as an ordinary move of one of them. One full source with
  // a partial one stays legal, including a full square that holds a mixture
  // of two different pieces of this type.
  if (isSquareFull(gameData, sourceA) && isSquareFull(gameData, sourceB)) {
    return [];
  }

  // Merge geometry derives from split geometry; a variant that disables
  // split moves but allows merges must not have the split gate cascade.
  const splitOpts = options ? { ...options, allowSplit: true } : undefined;
  const firstTargets = getSplitTargets(gameData, sourceA, splitOpts);
  const secondTargets = new Set(getSplitTargets(gameData, sourceB, splitOpts));
  return firstTargets.filter((target) => secondTargets.has(target));
}

export function isLegalStandardMove(gameData: QChessGameData, move: QChessMove, options?: LegalTargetOptions): boolean {
  if (!isOnBoard(move.square1) || !isOnBoard(move.square2)) {
    return false;
  }
  if (move.type === MoveType.SplitJump || move.type === MoveType.SplitSlide || move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide) {
    return false;
  }
  if (!getLegalTargets(gameData, move.square1, options).includes(move.square2)) {
    return false;
  }
  // A reachable target is not enough: a move string can name its own piece
  // letter, variant and en passant flag, and the simulator executes the type
  // it is handed. The move must be the one the board makes between these
  // squares, so a queen cannot arrive as a knight's jump over its blockers.
  const canonical = buildStandardMoveFromSquares(move.square1, move.square2, gameData);
  if (move.type !== canonical.type || move.variant !== canonical.variant || move.square3 !== canonical.square3) {
    return false;
  }
  // A pawn reaching its last rank must name what it becomes. Stored games
  // may hold letterless promotions; replay never comes through here.
  return !promotesPawn(gameData, move) || !!move.promotionPiece;
}

/** Whether this move takes a pawn to its last rank. */
function promotesPawn(gameData: QChessGameData, move: QChessMove): boolean {
  return reachesLastRank(gameData.board.pieces[move.square1], move.square2);
}

/**
 * The one legality check for any move kind. Standard moves, splits and merges
 * go through getLegalTargets, getSplitTargets and getMergeTargets, the only
 * target generators, which the SDK's legal move set is built from too. So
 * anything that applies a move it did not generate itself (the SDK engine's
 * backstop, the multiplayer relay) refuses exactly what the move list omits.
 */
export function isLegalMove(gameData: QChessGameData, move: QChessMove, options?: LegalTargetOptions): boolean {
  // Only a pawn reaching its last rank may name a promotion piece.
  if (move.promotionPiece && !promotesPawn(gameData, move)) {
    return false;
  }
  switch (move.type) {
    case MoveType.SplitJump:
    case MoveType.SplitSlide: {
      if (move.square2 === move.square3) return false;
      const targets = getSplitTargets(gameData, move.square1, options);
      return targets.includes(move.square2) && targets.includes(move.square3);
    }
    case MoveType.MergeJump:
    case MoveType.MergeSlide:
      return getMergeTargets(gameData, move.square1, move.square2, options).includes(move.square3);
    default:
      return isLegalStandardMove(gameData, move, options);
  }
}

/**
 * The en passant square after `piece` makes `move`: the square a pawn's
 * double step passed over, else none (-1).
 */
export function enPassantSquareAfter(piece: string, move: QChessMove): number {
  if (piece.toLowerCase() !== "p") {
    return -1;
  }
  const delta = move.square2 - move.square1;
  if (delta === 16 || delta === -16) {
    return move.square1 + delta / 2;
  }
  return -1;
}

export function clearCastlingRightsForSquare(castleFlags: number, source: number): number {
  let next = castleFlags;
  // Bit mapping matches FEN convention: K=1, Q=2, k=4, q=8
  if (source === 4) {        // e1 — white king: clear both white rights
    next &= ~1;
    next &= ~2;
  } else if (source === 60) { // e8 — black king: clear both black rights
    next &= ~4;
    next &= ~8;
  } else if (source === 0) {  // a1 — white queen-side rook
    next &= ~2;
  } else if (source === 7) {  // h1 — white king-side rook
    next &= ~1;
  } else if (source === 56) { // a8 — black queen-side rook
    next &= ~8;
  } else if (source === 63) { // h8 — black king-side rook
    next &= ~4;
  }
  return next;
}

/** Castling rights after `move`: a right goes when its king or rook square is left or entered. */
export function clearCastlingRightsFromMove(castleFlags: number, move: QChessMove): number {
  let next = clearCastlingRightsForSquare(castleFlags, move.square1);
  next = clearCastlingRightsForSquare(next, move.square2);
  if (move.square3 >= 0) {
    next = clearCastlingRightsForSquare(next, move.square3);
  }
  return next;
}

/**
 * A legal standard move on a classical board, played without a simulator:
 * every touched square ends at probability 0 or 1. For SAN import and tools
 * that walk classical lines; a quantum board goes through the engine.
 */
export function applyStandardMove(gameData: QChessGameData, moveInput: string | QChessMove): QChessGameData {
  const move = typeof moveInput === "string" ? parseMoveString(moveInput, gameData) : moveInput;
  if (!move || !isLegalStandardMove(gameData, move)) {
    throw new Error("Illegal or unsupported move");
  }

  const next = cloneGameData(gameData);
  const sourcePiece = next.board.pieces[move.square1];
  if (move.type === MoveType.PawnEnPassant) {
    const capturedSquare = sourcePiece === sourcePiece.toUpperCase() ? move.square2 - 8 : move.square2 + 8;
    next.board.pieces[capturedSquare] = ".";
    next.board.probabilities[capturedSquare] = 0;
  }

  if (move.type === MoveType.KingSideCastle) {
    next.board.pieces[move.square2] = sourcePiece;
    next.board.pieces[move.square1] = ".";
    next.board.pieces[move.square1 + 1] = next.board.pieces[move.square1 + 3];
    next.board.pieces[move.square1 + 3] = ".";
    next.board.probabilities[move.square2] = 1;
    next.board.probabilities[move.square1] = 0;
    next.board.probabilities[move.square1 + 1] = 1;
    next.board.probabilities[move.square1 + 3] = 0;
  } else if (move.type === MoveType.QueenSideCastle) {
    next.board.pieces[move.square2] = sourcePiece;
    next.board.pieces[move.square1] = ".";
    next.board.pieces[move.square1 - 1] = next.board.pieces[move.square1 - 4];
    next.board.pieces[move.square1 - 4] = ".";
    next.board.probabilities[move.square2] = 1;
    next.board.probabilities[move.square1] = 0;
    next.board.probabilities[move.square1 - 1] = 1;
    next.board.probabilities[move.square1 - 4] = 0;
  } else {
    next.board.pieces[move.square2] = sourcePiece;
    next.board.pieces[move.square1] = ".";
    next.board.probabilities[move.square2] = 1;
    next.board.probabilities[move.square1] = 0;
  }

  // Pawn promotion. isLegalStandardMove guarantees the letter; its case
  // follows the mover's color.
  if (promotesPawn(gameData, move)) {
    const pieceChar = String.fromCharCode(move.promotionPiece);
    next.board.pieces[move.square2] = sourcePiece === "P" ? pieceChar.toUpperCase() : pieceChar.toLowerCase();
  }

  next.board.ply += 1;
  next.board.enPassantSquare = enPassantSquareAfter(sourcePiece, move);
  next.board.castleFlags = clearCastlingRightsFromMove(next.board.castleFlags, move);
  // The game's piece-count rule, as play keeps it: a capture resets the
  // counter and a pawn move does not.
  const fifty = updateFiftyMoveCounter(next);
  next.board.fiftyCount = fifty.fiftyCount;
  next.board.fiftyPieceCount = fifty.fiftyPieceCount;
  next.board.repetitionPositions = nextRepetitionPositions(gameData.board, next.board, move, true);

  return next;
}
