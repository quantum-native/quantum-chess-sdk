/**
 * execution.ts — Pure game logic for applying moves to board state.
 *
 * These functions operate on QChessGameData without any UI, quantum adapter,
 * or network dependencies, making them safe to share between client and server.
 */

import { isWhitePiece, isBlackPiece, isEmptyProbability, updateFiftyMoveCounter } from "./board";
import type { RulesConfig } from "./gameMode";
import { clearCastlingRightsForSquare } from "./rules";
import { nextRepetitionPositions } from "./repetition";
import { cloneGameData, createEmptyGameData } from "./state";
import { MoveType, type QChessGameData, type QChessMove } from "./types";
import {
  getLegalTargets,
  getSplitTargets,
  getMergeTargets,
  type LegalTargetOptions
} from "./rules";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------


/** Ply limit for the quantum 50-move rule (100 half-moves = 50 full moves). */
export const FIFTY_MOVE_PLY_LIMIT = 100;

/**
 * Whether the quantum fifty-move rule has been reached. The game then ends
 * with a whole-board measurement (see measuredEnding.ts), not a draw.
 */
export function fiftyMoveRuleReached(gameData: QChessGameData): boolean {
  return gameData.board.fiftyCount >= FIFTY_MOVE_PLY_LIMIT;
}

// ---------------------------------------------------------------------------
// Castling rights
// ---------------------------------------------------------------------------

export function clearCastlingRightsFromMove(castleFlags: number, squares: number[]): number {
  return squares.reduce(
    (flags, sq) => (sq >= 0 ? clearCastlingRightsForSquare(flags, sq) : flags),
    castleFlags
  );
}

// ---------------------------------------------------------------------------
// Move helpers
// ---------------------------------------------------------------------------

export function pieceForMoveSource(gameData: QChessGameData, move: QChessMove): string {
  const piece1 = gameData.board.pieces[move.square1];
  if (piece1 !== ".") return piece1;
  if (move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide) {
    return gameData.board.pieces[move.square2];
  }
  return ".";
}

export function promotedOrSourcePiece(sourcePiece: string, move: QChessMove): string {
  if (move.promotionPiece) {
    const ch = String.fromCharCode(move.promotionPiece);
    // Match case to source piece color (uppercase = white, lowercase = black)
    return sourcePiece === sourcePiece.toUpperCase() ? ch.toUpperCase() : ch.toLowerCase();
  }
  return sourcePiece;
}

export function prunePiecesByProbabilities(gameData: QChessGameData): void {
  for (let sq = 0; sq < 64; sq++) {
    if (isEmptyProbability(gameData.board.probabilities[sq])) {
      gameData.board.pieces[sq] = ".";
    }
  }
}

export function remapPieceSymbol(gameData: QChessGameData, piece: string, extraSquares: number[]): void {
  if (piece === ".") return;
  for (const sq of extraSquares) {
    if (sq >= 0 && sq < 64) {
      gameData.board.pieces[sq] = !isEmptyProbability(gameData.board.probabilities[sq]) ? piece : ".";
    }
  }
}

// ---------------------------------------------------------------------------
// Classical shadow move (updates board pieces after quantum move)
// ---------------------------------------------------------------------------

// Only correct on a board whose probabilities were just read from the
// simulator: en passant's captured square is settled by that probability.
function applyClassicalShadowMove(gameData: QChessGameData, move: QChessMove): QChessGameData {
  const next = cloneGameData(gameData);
  const sourcePiece = pieceForMoveSource(gameData, move);
  const movedPiece = promotedOrSourcePiece(sourcePiece, move);

  next.board.ply += 1;

  // Set en passant square for two-step pawn advances
  if (sourcePiece.toLowerCase() === "p") {
    const delta = move.square2 - move.square1;
    if (delta === 16 || delta === -16) {
      next.board.enPassantSquare = move.square1 + delta / 2;
    } else {
      next.board.enPassantSquare = -1;
    }
  } else {
    next.board.enPassantSquare = -1;
  }
  next.board.castleFlags = clearCastlingRightsFromMove(
    next.board.castleFlags,
    [move.square1, move.square2, move.square3]
  );

  if (sourcePiece === ".") return next;

  const clear = (sq: number) => { if (sq >= 0 && sq < 64) next.board.pieces[sq] = "."; };
  // En passant's third square holds the captured pawn, not the mover, so it
  // is left for the simulator's probability to settle below.
  const moverSquare3 = move.type === MoveType.PawnEnPassant ? -1 : move.square3;
  clear(move.square1);
  clear(move.square2);
  clear(moverSquare3);

  switch (move.type) {
    case MoveType.Jump:
    case MoveType.Slide:
    case MoveType.PawnCapture:
      if (!isEmptyProbability(gameData.board.probabilities[move.square1])) next.board.pieces[move.square1] = movedPiece;
      if (!isEmptyProbability(gameData.board.probabilities[move.square2])) next.board.pieces[move.square2] = movedPiece;
      break;

    case MoveType.PawnEnPassant: {
      // The captured pawn keeps its label: the simulator's probability on
      // its square says whether it is gone (prunePiecesByProbabilities
      // clears it then) or, when the capturing pawn was only partly there,
      // still on the board in the branches where the capture did not happen.
      if (!isEmptyProbability(gameData.board.probabilities[move.square1])) next.board.pieces[move.square1] = movedPiece;
      if (!isEmptyProbability(gameData.board.probabilities[move.square2])) next.board.pieces[move.square2] = movedPiece;
      break;
    }

    case MoveType.SplitJump:
    case MoveType.SplitSlide:
      if (!isEmptyProbability(gameData.board.probabilities[move.square1])) next.board.pieces[move.square1] = sourcePiece;
      if (!isEmptyProbability(gameData.board.probabilities[move.square2])) next.board.pieces[move.square2] = sourcePiece;
      if (move.square3 >= 0 && !isEmptyProbability(gameData.board.probabilities[move.square3])) next.board.pieces[move.square3] = sourcePiece;
      break;

    case MoveType.MergeJump:
    case MoveType.MergeSlide:
      if (!isEmptyProbability(gameData.board.probabilities[move.square1])) next.board.pieces[move.square1] = sourcePiece;
      if (!isEmptyProbability(gameData.board.probabilities[move.square2])) next.board.pieces[move.square2] = sourcePiece;
      if (move.square3 >= 0 && !isEmptyProbability(gameData.board.probabilities[move.square3])) next.board.pieces[move.square3] = sourcePiece;
      break;

    case MoveType.KingSideCastle: {
      const rook = isWhitePiece(sourcePiece) ? "R" : "r";
      clear(move.square1 + 3);
      clear(move.square1 + 1);
      if (!isEmptyProbability(gameData.board.probabilities[move.square1])) next.board.pieces[move.square1] = sourcePiece;
      if (!isEmptyProbability(gameData.board.probabilities[move.square2])) next.board.pieces[move.square2] = sourcePiece;
      if (!isEmptyProbability(gameData.board.probabilities[move.square1 + 3])) next.board.pieces[move.square1 + 3] = rook;
      if (!isEmptyProbability(gameData.board.probabilities[move.square1 + 1])) next.board.pieces[move.square1 + 1] = rook;
      break;
    }

    case MoveType.QueenSideCastle: {
      const rook = isWhitePiece(sourcePiece) ? "R" : "r";
      clear(move.square1 - 4);
      clear(move.square1 - 1);
      if (!isEmptyProbability(gameData.board.probabilities[move.square1])) next.board.pieces[move.square1] = sourcePiece;
      if (!isEmptyProbability(gameData.board.probabilities[move.square2])) next.board.pieces[move.square2] = sourcePiece;
      if (!isEmptyProbability(gameData.board.probabilities[move.square1 - 4])) next.board.pieces[move.square1 - 4] = rook;
      if (!isEmptyProbability(gameData.board.probabilities[move.square1 - 1])) next.board.pieces[move.square1 - 1] = rook;
      break;
    }
  }

  // Quantum fifty-move rule: reset when total piece count changes by >= 1
  const fifty = updateFiftyMoveCounter(next);
  next.board.fiftyCount = fifty.fiftyCount;
  next.board.fiftyPieceCount = fifty.fiftyPieceCount;

  return next;
}

/** The one simulator read the board update needs. */
export interface ExistenceProbabilitySource {
  getExistenceProbability(square: number): number;
}

/**
 * The board after the simulator has run `move`: every square's probability
 * read back from `simulator`, the shadow pieces moved, and symbols whose
 * probability collapsed to zero cleared. `applied` is the simulator's verdict;
 * false means a measurement blocked the move, so the turn passes and nothing
 * moves. Pure: `gameData` is not touched, and the history is left for the
 * caller to append.
 *
 * Probabilities are synced BEFORE the shadow move because
 * updateFiftyMoveCounter reads their total; syncing after would reset the
 * counter a ply late on a capture.
 */
export function boardAfterQuantumMove(
  gameData: QChessGameData,
  move: QChessMove,
  applied: boolean,
  simulator: ExistenceProbabilitySource
): QChessGameData {
  const synced = cloneGameData(gameData);
  for (let sq = 0; sq < 64; sq++) {
    synced.board.probabilities[sq] = simulator.getExistenceProbability(sq);
  }
  const sourcePiece = pieceForMoveSource(gameData, move);

  if (!applied) {
    synced.board.ply += 1;
    synced.board.enPassantSquare = -1;
    const fifty = updateFiftyMoveCounter(synced);
    synced.board.fiftyCount = fifty.fiftyCount;
    synced.board.fiftyPieceCount = fifty.fiftyPieceCount;
    remapPieceSymbol(synced, sourcePiece, [move.square1]);
    if (move.square2 >= 0) {
      remapPieceSymbol(synced, gameData.board.pieces[move.square2], [move.square2]);
    }
    prunePiecesByProbabilities(synced);
    synced.board.repetitionPositions = nextRepetitionPositions(gameData.board, synced.board, move, false);
    return synced;
  }

  const next = applyClassicalShadowMove(synced, move);
  if (move.promotionPiece) {
    remapPieceSymbol(next, promotedOrSourcePiece(sourcePiece, move), [move.square2]);
    remapPieceSymbol(next, sourcePiece, [move.square1]);
    if (move.square3 >= 0) remapPieceSymbol(next, sourcePiece, [move.square3]);
  } else {
    // A letterless promotion leaves the pawn on its last rank. New moves
    // cannot be letterless (isLegalStandardMove), but stored games from
    // before that rule replay through here, and live play showed every
    // client, the relay and the server this pawn. Replay keeps it.
    const squares = [move.square1, move.square2];
    if (move.square3 >= 0 && move.type !== MoveType.PawnEnPassant) squares.push(move.square3);
    remapPieceSymbol(next, sourcePiece, squares);
  }
  prunePiecesByProbabilities(next);
  next.board.repetitionPositions = nextRepetitionPositions(gameData.board, next.board, move, true);
  return next;
}

// ---------------------------------------------------------------------------
// Win condition detection
// ---------------------------------------------------------------------------

export function detectKingCapture(
  gameData: QChessGameData,
): "white_win" | "black_win" | "draw" | null {
  let whiteKingAlive = false;
  let blackKingAlive = false;
  for (let sq = 0; sq < 64; sq++) {
    if (isEmptyProbability(gameData.board.probabilities[sq])) continue;
    if (gameData.board.pieces[sq] === "K") whiteKingAlive = true;
    if (gameData.board.pieces[sq] === "k") blackKingAlive = true;
  }
  // Mutual annihilation — one measurement removed both kings — is a draw
  // (rules decision, Chris 2026-08-18). Checked first: the old order made
  // the double death a white win by accident of check order.
  if (!whiteKingAlive && !blackKingAlive) return "draw";
  if (!blackKingAlive) return "white_win";
  if (!whiteKingAlive) return "black_win";
  return null;
}

// ---------------------------------------------------------------------------
// Sandbox helpers
// ---------------------------------------------------------------------------

export function clearSandboxBoard(): QChessGameData {
  return createEmptyGameData();
}

export function placeSandboxPiece(
  gameData: QChessGameData,
  square: number,
  piece: string
): QChessGameData {
  if (square < 0 || square > 63) return gameData;
  const next = cloneGameData(gameData);
  next.board.pieces[square] = piece === "." ? "." : piece;
  next.board.probabilities[square] = piece === "." ? 0 : 1;
  return next;
}

export function relocateSandboxPiece(
  gameData: QChessGameData,
  from: number,
  to: number
): QChessGameData {
  if (from < 0 || from > 63 || to < 0 || to > 63 || from === to) return gameData;
  const next = cloneGameData(gameData);
  next.board.pieces[to] = next.board.pieces[from];
  next.board.probabilities[to] = 1;
  next.board.pieces[from] = ".";
  next.board.probabilities[from] = 0;
  return next;
}

// ---------------------------------------------------------------------------
// Board interaction helpers
// ---------------------------------------------------------------------------

export function isCurrentTurnPiece(piece: string, ply: number, probability: number): boolean {
  if (piece === "." || isEmptyProbability(probability)) return false;
  return ply % 2 === 0 ? isWhitePiece(piece) : isBlackPiece(piece);
}

export function selectPiece(
  gameData: QChessGameData,
  square: number,
  ignoreTurnOrder?: boolean,
  rules?: RulesConfig
): { legalTargets: number[]; splitTargets: number[] } | null {
  const piece = gameData.board.pieces[square];
  if (!ignoreTurnOrder && !isCurrentTurnPiece(piece, gameData.board.ply, gameData.board.probabilities[square])) {
    return null;
  }
  const opts: LegalTargetOptions | undefined =
    ignoreTurnOrder || rules ? legalTargetOptions(ignoreTurnOrder, rules) : undefined;
  const targets = getLegalTargets(gameData, square, opts);
  if (targets.length === 0) return null;
  return {
    legalTargets: targets,
    splitTargets: getSplitTargets(gameData, square, opts)
  };
}

export function computeMergeTargets(
  gameData: QChessGameData,
  sourceA: number,
  sourceB: number,
  ignoreTurnOrder?: boolean,
  rules?: RulesConfig
): number[] {
  const opts: LegalTargetOptions | undefined =
    ignoreTurnOrder || rules ? legalTargetOptions(ignoreTurnOrder, rules) : undefined;
  return getMergeTargets(gameData, sourceA, sourceB, opts);
}

/** Fold variant rules into LegalTargetOptions for move generation. */
export function legalTargetOptions(ignoreTurnOrder?: boolean, rules?: RulesConfig): LegalTargetOptions {
  const opts: LegalTargetOptions = {};
  if (ignoreTurnOrder) opts.ignoreTurnOrder = true;
  if (rules) {
    opts.allowSplit = rules.quantumEnabled && rules.allowSplit;
    opts.allowMerge = rules.quantumEnabled && rules.allowMerge;
  }
  return opts;
}
