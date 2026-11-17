import {
  getLegalTargets,
  getSplitTargets,
  getMergeTargets,
  indexToSquareName,
  parseMoveString,
  buildStandardMoveFromSquares,
  isCurrentTurnPiece,
  isEmptyProbability,
  isSquareEmpty,
  MoveType,
  reachesLastRank,
  type QChessGameData,
  type LegalTargetOptions
} from "./core";
import { measurementOutcomeUncertain, moveHasMeasurement } from "./measurement";
import { PROMOTION_CHOICES, toMoveChoice } from "./move-choice";
import type { QCLegalMoveSet, QCMoveChoice, QCMoveOption, QCSplitOption, QCMergeOption } from "./types";

/**
 * Build the complete set of legal moves for the current side to move: every
 * distinct move once. Its targets are qc-core's getLegalTargets,
 * getSplitTargets and getMergeTargets, the same generators isLegalMove
 * checks a move against.
 */
export function buildLegalMoveSet(
  gameData: QChessGameData,
  options?: LegalTargetOptions
): QCLegalMoveSet {
  const standard = buildStandardMoves(gameData, options);
  const splits = buildSplitMoves(gameData, options);
  const merges = buildMergeMoves(gameData, options);
  return legalMoveSet(standard, splits, merges);
}

/** A legal move set from its three lists, with its count and its choices. */
export function legalMoveSet(standard: QCMoveOption[], splits: QCSplitOption[], merges: QCMergeOption[]): QCLegalMoveSet {
  const choices: QCMoveChoice[] = [];
  for (const m of standard) {
    if (m.promotionChoices?.length) {
      for (const piece of m.promotionChoices) choices.push({ type: "standard", from: m.from, to: m.to, promotion: piece });
    } else {
      choices.push({ type: "standard", from: m.from, to: m.to });
    }
  }
  for (const m of splits) choices.push(toMoveChoice(m));
  for (const m of merges) choices.push(toMoveChoice(m));
  return { standard, splits, merges, count: standard.length + splits.length + merges.length, choices };
}

/** A square that holds a piece of the side the options let move. */
function isMovableSource(gameData: QChessGameData, square: number, options?: LegalTargetOptions): boolean {
  const { pieces, probabilities, ply } = gameData.board;
  const piece = pieces[square];
  if (piece === "." || isEmptyProbability(probabilities[square])) return false;
  return !!options?.ignoreTurnOrder || isCurrentTurnPiece(piece, ply, probabilities[square]);
}

function buildStandardMoves(
  gameData: QChessGameData,
  options?: LegalTargetOptions
): QCMoveOption[] {
  const moves: QCMoveOption[] = [];
  const pieces = gameData.board.pieces;

  for (let source = 0; source < 64; source++) {
    if (!isMovableSource(gameData, source, options)) continue;
    const piece = pieces[source];

    for (const target of getLegalTargets(gameData, source, options)) {
      const parsed = buildStandardMoveFromSquares(source, target, gameData);

      const move: QCMoveOption = {
        from: source,
        to: target,
        type: parsed.type,
        variant: parsed.variant,
        measures: moveHasMeasurement(parsed),
        outcomeUncertain: measurementOutcomeUncertain(gameData, parsed),
        piece,
        notation: `${indexToSquareName(source)}-${indexToSquareName(target)}`
      };

      if (reachesLastRank(piece, target)) {
        move.promotionChoices = [...PROMOTION_CHOICES];
      }

      moves.push(move);
    }
  }

  return moves;
}

/**
 * Every split, in both target orders where they differ. The share goes to the
 * first target, so with a target already holding amplitude b1^a3c3 and
 * b1^c3a3 are different moves. With both targets empty the standard split's
 * two orders are the same move (Table 1 at share 0.5), and it is listed once.
 */
function buildSplitMoves(
  gameData: QChessGameData,
  options?: LegalTargetOptions
): QCSplitOption[] {
  const splits: QCSplitOption[] = [];

  const push = (source: number, piece: string, targetA: number, targetB: number) => {
    const notation = `${indexToSquareName(source)}^${indexToSquareName(targetA)}${indexToSquareName(targetB)}`;
    const parsed = parseMoveString(notation, gameData);
    if (!parsed) return;
    splits.push({
      from: source,
      targetA,
      targetB,
      type: parsed.type as MoveType.SplitJump | MoveType.SplitSlide,
      piece,
      notation
    });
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

  return splits;
}

/**
 * Every merge, in both source orders. a3c3^b1 inverts the split b1^a3c3 and
 * c3a3^b1 inverts b1^c3a3; the probabilities alone cannot tell when the two
 * leave the same position, so both are always listed.
 */
function buildMergeMoves(
  gameData: QChessGameData,
  options?: LegalTargetOptions
): QCMergeOption[] {
  const merges: QCMergeOption[] = [];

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

  const push = (piece: string, sourceA: number, sourceB: number, target: number) => {
    const notation = `${indexToSquareName(sourceA)}${indexToSquareName(sourceB)}^${indexToSquareName(target)}`;
    const parsed = parseMoveString(notation, gameData);
    if (!parsed) return;
    merges.push({
      sourceA,
      sourceB,
      to: target,
      type: parsed.type as MoveType.MergeJump | MoveType.MergeSlide,
      piece,
      notation
    });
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

  return merges;
}
