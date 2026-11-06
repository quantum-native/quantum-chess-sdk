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

const KNIGHT_OFFSETS = [
  { file: 1, rank: 2 },
  { file: 2, rank: 1 },
  { file: 2, rank: -1 },
  { file: 1, rank: -2 },
  { file: -1, rank: -2 },
  { file: -2, rank: -1 },
  { file: -2, rank: 1 },
  { file: -1, rank: 2 }
];

const KING_OFFSETS = [
  { file: -1, rank: -1 },
  { file: 0, rank: -1 },
  { file: 1, rank: -1 },
  { file: -1, rank: 0 },
  { file: 1, rank: 0 },
  { file: -1, rank: 1 },
  { file: 0, rank: 1 },
  { file: 1, rank: 1 }
];

function toIndex(file: number, rank: number): number {
  return rank * 8 + file;
}

function currentTurnColor(ply: number): PieceColor {
  return ply % 2 === 0 ? "white" : "black";
}

export function isSquareEmpty(gameData: QChessGameData, square: number): boolean {
  return isEmptyProbability(gameData.board.probabilities[square]);
}

export function isSquareFull(gameData: QChessGameData, square: number): boolean {
  return isFullProbability(gameData.board.probabilities[square]);
}

function isStandardNonPawnTarget(gameData: QChessGameData, square: number, color: PieceColor): boolean {
  return !isSquareFull(gameData, square) || isEnemyPiece(gameData.board.pieces[square], color);
}

/**
 * A split target is empty, or not full and carrying the moving piece's own
 * label. A full square of its own label absorbs nothing, so it is no target
 * (Chris, 2026-11-04, rule D2). A record from before the rules were
 * versioned may still hold one; its replay is not checked
 * (replayChecksLegality).
 */
function isSplitTarget(gameData: QChessGameData, square: number, piece: string): boolean {
  if (isSquareEmpty(gameData, square)) return true;
  return gameData.board.pieces[square] === piece && !isSquareFull(gameData, square);
}

function collectSlidingTargets(
  gameData: QChessGameData,
  source: number,
  directions: Array<{ file: number; rank: number }>,
  canLandOn: (square: number) => boolean
): number[] {
  const targets: number[] = [];
  const startFile = getFile(source);
  const startRank = getRank(source);

  for (const direction of directions) {
    let file = startFile + direction.file;
    let rank = startRank + direction.rank;
    while (file >= 0 && file < 8 && rank >= 0 && rank < 8) {
      const index = toIndex(file, rank);
      if (canLandOn(index)) {
        targets.push(index);
      }
      if (isSquareFull(gameData, index)) {
        break;
      }
      file += direction.file;
      rank += direction.rank;
    }
  }

  return targets;
}

function collectKnightTargets(gameData: QChessGameData, source: number, canLandOn: (square: number) => boolean): number[] {
  const targets: number[] = [];
  const sourceFile = getFile(source);
  const sourceRank = getRank(source);

  for (const offset of KNIGHT_OFFSETS) {
    const file = sourceFile + offset.file;
    const rank = sourceRank + offset.rank;
    if (file < 0 || file > 7 || rank < 0 || rank > 7) {
      continue;
    }
    const index = toIndex(file, rank);
    if (canLandOn(index)) {
      targets.push(index);
    }
  }
  return targets;
}

function collectKingTargets(gameData: QChessGameData, source: number, canLandOn: (square: number) => boolean): number[] {
  const targets: number[] = [];
  const sourceFile = getFile(source);
  const sourceRank = getRank(source);

  for (const offset of KING_OFFSETS) {
    const file = sourceFile + offset.file;
    const rank = sourceRank + offset.rank;
    if (file < 0 || file > 7 || rank < 0 || rank > 7) {
      continue;
    }
    const index = toIndex(file, rank);
    if (canLandOn(index)) {
      targets.push(index);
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

function collectKingCastleTargets(gameData: QChessGameData, source: number, color: PieceColor): number[] {
  const targets: number[] = [];
  const expectedSource = color === "white" ? 4 : 60;
  if (source !== expectedSource) {
    return targets;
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

  return targets;
}

function collectPawnTargets(gameData: QChessGameData, source: number, color: PieceColor): number[] {
  const targets: number[] = [];
  const sourceFile = getFile(source);
  const sourceRank = getRank(source);
  const forward = color === "white" ? 1 : -1;
  const startRank = color === "white" ? 1 : 6;

  const oneStepRank = sourceRank + forward;
  if (oneStepRank >= 0 && oneStepRank <= 7) {
    const oneStep = toIndex(sourceFile, oneStepRank);
    if (!isSquareFull(gameData, oneStep)) {
      targets.push(oneStep);
      if (sourceRank === startRank) {
        const twoStepRank = sourceRank + 2 * forward;
        const twoStep = toIndex(sourceFile, twoStepRank);
        if (!isSquareFull(gameData, twoStep)) {
          targets.push(twoStep);
        }
      }
    }
  }

  for (const fileOffset of [-1, 1]) {
    const targetFile = sourceFile + fileOffset;
    const targetRank = sourceRank + forward;
    if (targetFile < 0 || targetFile > 7 || targetRank < 0 || targetRank > 7) {
      continue;
    }
    const target = toIndex(targetFile, targetRank);
    const occupant = gameData.board.pieces[target];
    if (isEnemyPiece(occupant, color) && !isSquareEmpty(gameData, target)) {
      targets.push(target);
    } else if (gameData.board.enPassantSquare === target && targetRank === enPassantRankFor(color)) {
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
  canLandOn: (square: number) => boolean
): number[] {
  switch (piece.toLowerCase()) {
    case "n":
      return collectKnightTargets(gameData, source, canLandOn);
    case "b":
      return collectSlidingTargets(gameData, source, [
        { file: 1, rank: 1 },
        { file: 1, rank: -1 },
        { file: -1, rank: 1 },
        { file: -1, rank: -1 }
      ], canLandOn);
    case "r":
      return collectSlidingTargets(gameData, source, [
        { file: 0, rank: 1 },
        { file: 0, rank: -1 },
        { file: 1, rank: 0 },
        { file: -1, rank: 0 }
      ], canLandOn);
    case "q":
      return collectSlidingTargets(gameData, source, [
        { file: 0, rank: 1 },
        { file: 0, rank: -1 },
        { file: 1, rank: 0 },
        { file: -1, rank: 0 },
        { file: 1, rank: 1 },
        { file: 1, rank: -1 },
        { file: -1, rank: 1 },
        { file: -1, rank: -1 }
      ], canLandOn);
    case "k":
      return collectKingTargets(gameData, source, canLandOn);
    default:
      return [];
  }
}

export function getLegalTargets(gameData: QChessGameData, source: number, options?: LegalTargetOptions): number[] {
  if (!isOnBoard(source)) {
    return [];
  }

  const piece = gameData.board.pieces[source];
  const color = getPieceColor(piece);
  if (!color || (!options?.ignoreTurnOrder && color !== currentTurnColor(gameData.board.ply))) {
    return [];
  }

  switch (piece.toLowerCase()) {
    case "p":
      return collectPawnTargets(gameData, source, color);
    case "k":
      return [
        ...collectNonPawnTargets(gameData, source, piece, (target) => isStandardNonPawnTarget(gameData, target, color)),
        ...collectKingCastleTargets(gameData, source, color)
      ];
    default:
      return collectNonPawnTargets(
        gameData,
        source,
        piece,
        (target) => isStandardNonPawnTarget(gameData, target, color)
      );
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
  return collectNonPawnTargets(gameData, source, piece, (target) => isSplitTarget(gameData, target, piece));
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
 * each go through the same target generators that build the legal move set,
 * so anything that applies a move it did not generate itself (the SDK engine's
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

function updateEnPassantSquare(gameData: QChessGameData, move: QChessMove): number {
  const piece = gameData.board.pieces[move.square1];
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

function clearCastlingRights(castleFlags: number, move: QChessMove): number {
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
  next.board.enPassantSquare = updateEnPassantSquare(gameData, move);
  next.board.castleFlags = clearCastlingRights(next.board.castleFlags, move);
  // The game's piece-count rule, as play keeps it: a capture resets the
  // counter and a pawn move does not.
  const fifty = updateFiftyMoveCounter(next);
  next.board.fiftyCount = fifty.fiftyCount;
  next.board.fiftyPieceCount = fifty.fiftyPieceCount;
  next.board.repetitionPositions = nextRepetitionPositions(gameData.board, next.board, move, true);

  return next;
}
