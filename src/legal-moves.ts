import {
  getLegalTargets,
  getSplitTargets,
  getMergeTargets,
  indexToSquareName,
  buildStandardMoveFromSquares,
  isCurrentTurnPiece,
  isEmptyProbability,
  isSquareEmpty,
  isWhitePiece,
  MoveType,
  reachesLastRank,
  type QChessGameData,
  type LegalTargetOptions
} from "./core";
import { measurementReadsSuperposition, moveHasMeasurement } from "./measurement";
import type { QCLegalMove, QCMoveChoice } from "./types";

/** The pieces a pawn reaching its last rank may become, in the order the legal list offers them. */
export const PROMOTION_CHOICES: readonly string[] = ["q", "r", "b", "n"];

/** A position's legal moves when there are none: the game is over. */
export const NO_LEGAL_MOVES: readonly QCLegalMove[] = Object.freeze([]);

/**
 * Every legal move for the current side to move, once each: the standard
 * moves, a promotion once for each of PROMOTION_CHOICES, then the splits,
 * then the merges. Its targets are qc-core's getLegalTargets,
 * getSplitTargets and getMergeTargets, the same generators isLegalMove
 * checks a move against.
 */
export function buildLegalMoves(
  gameData: QChessGameData,
  options?: LegalTargetOptions
): QCLegalMove[] {
  const moves: QCLegalMove[] = [];
  pushStandardMoves(moves, gameData, options);
  pushSplitMoves(moves, gameData, options);
  pushMergeMoves(moves, gameData, options);
  return moves;
}

/** The standard moves of a legal list in its order: the list up to its first split or merge. */
export function standardMoves(legal: readonly QCLegalMove[]): readonly QCLegalMove[] {
  const end = legal.findIndex((m) => m.type !== "standard");
  return end < 0 ? legal : legal.slice(0, end);
}

/**
 * Whether a move promotes to a piece other than a queen. A search that
 * tries each pair of squares once skips these: the list's first promotion
 * for a pair of squares is the queen.
 */
export function isUnderpromotion(move: QCMoveChoice): boolean {
  return move.type === "standard" && move.promotion !== undefined && move.promotion !== PROMOTION_CHOICES[0];
}

/** A square that holds a piece of the side the options let move. */
function isMovableSource(gameData: QChessGameData, square: number, options?: LegalTargetOptions): boolean {
  const { pieces, probabilities, ply } = gameData.board;
  const piece = pieces[square];
  if (piece === "." || isEmptyProbability(probabilities[square])) return false;
  return !!options?.ignoreTurnOrder || isCurrentTurnPiece(piece, ply, probabilities[square]);
}

function pushStandardMoves(
  moves: QCLegalMove[],
  gameData: QChessGameData,
  options?: LegalTargetOptions
): void {
  const pieces = gameData.board.pieces;

  for (let source = 0; source < 64; source++) {
    if (!isMovableSource(gameData, source, options)) continue;
    const piece = pieces[source];

    for (const target of getLegalTargets(gameData, source, options)) {
      const parsed = buildStandardMoveFromSquares(source, target, gameData);
      const measures = moveHasMeasurement(parsed);
      const measuresSuperposition = measurementReadsSuperposition(gameData, parsed);
      // The canonical move string: ep after an en passant's squares, a
      // promotion letter in the mover's case.
      const squares = `${indexToSquareName(source)}-${indexToSquareName(target)}`;

      if (reachesLastRank(piece, target)) {
        const white = isWhitePiece(piece);
        for (const promotion of PROMOTION_CHOICES) {
          moves.push({
            type: "standard", from: source, to: target, promotion,
            piece, notation: squares + (white ? promotion.toUpperCase() : promotion), measures, measuresSuperposition
          });
        }
      } else {
        const notation = parsed.type === MoveType.PawnEnPassant ? `${squares}ep` : squares;
        moves.push({ type: "standard", from: source, to: target, piece, notation, measures, measuresSuperposition });
      }
    }
  }
}

/**
 * Every split, in both target orders where they differ. The share goes to the
 * first target, so with a target already holding amplitude b1^a3c3 and
 * b1^c3a3 are different moves. With both targets empty the standard split's
 * two orders are the same move (Table 1 at share 0.5), and it is listed once.
 */
function pushSplitMoves(
  moves: QCLegalMove[],
  gameData: QChessGameData,
  options?: LegalTargetOptions
): void {
  // A split never measures.
  const push = (source: number, piece: string, targetA: number, targetB: number) => {
    const notation = `${indexToSquareName(source)}^${indexToSquareName(targetA)}${indexToSquareName(targetB)}`;
    moves.push({ type: "split", from: source, targetA, targetB, piece, notation, measures: false, measuresSuperposition: false });
  };

  for (let source = 0; source < 64; source++) {
    const piece = gameData.board.pieces[source];
    // Pawns can't split
    if (piece.toLowerCase() === "p") continue;
    if (!isMovableSource(gameData, source, options)) continue;

    const targets = getSplitTargets(gameData, source, options);
    if (targets.length < 2) continue;

    for (let i = 0; i < targets.length; i++) {
      for (let j = i + 1; j < targets.length; j++) {
        push(source, piece, targets[i], targets[j]);
        if (!isSquareEmpty(gameData, targets[i]) || !isSquareEmpty(gameData, targets[j])) {
          push(source, piece, targets[j], targets[i]);
        }
      }
    }
  }
}

/**
 * Every merge, in both source orders. a3c3^b1 inverts the split b1^a3c3 and
 * c3a3^b1 inverts b1^c3a3; the probabilities alone cannot tell when the two
 * leave the same position, so both are always listed.
 */
function pushMergeMoves(
  moves: QCLegalMove[],
  gameData: QChessGameData,
  options?: LegalTargetOptions
): void {
  // Group the mover's occupied squares by piece. getMergeTargets decides
  // which pairs may merge: any two of one non-pawn type, except two that
  // are both fully present.
  const pieceSources = new Map<string, number[]>();

  for (let sq = 0; sq < 64; sq++) {
    const piece = gameData.board.pieces[sq];
    if (piece.toLowerCase() === "p") continue;
    if (!isMovableSource(gameData, sq, options)) continue;

    const existing = pieceSources.get(piece);
    if (existing) {
      existing.push(sq);
    } else {
      pieceSources.set(piece, [sq]);
    }
  }

  // A merge never measures.
  const push = (piece: string, sourceA: number, sourceB: number, target: number) => {
    const notation = `${indexToSquareName(sourceA)}${indexToSquareName(sourceB)}^${indexToSquareName(target)}`;
    moves.push({ type: "merge", sourceA, sourceB, to: target, piece, notation, measures: false, measuresSuperposition: false });
  };

  for (const [piece, sources] of pieceSources) {
    if (sources.length < 2) continue;

    for (let i = 0; i < sources.length; i++) {
      for (let j = i + 1; j < sources.length; j++) {
        for (const target of getMergeTargets(gameData, sources[i], sources[j], options)) {
          push(piece, sources[i], sources[j], target);
          push(piece, sources[j], sources[i], target);
        }
      }
    }
  }
}
