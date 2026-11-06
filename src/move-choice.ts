/**
 * Converting moves into apply()-able `QCMoveChoice`s, and the legality gate
 * the match runner applies to a player's choice.
 */

import { MoveType, indexToSquareName, parseMoveString, type QChessMove } from "./core";
import type { QCLegalMoveSet, QCMergeOption, QCMoveChoice, QCMoveOption, QCSplitOption } from "./types";

/**
 * Convert a legal-move entry from `view.legalMoves` into an apply()-able
 * `QCMoveChoice`. The move *options* carry engine metadata (MoveType,
 * variant, notation); this picks out the fields apply()/executeMove() need.
 *
 *   const move = view.legalMoves.standard[0];
 *   explorer.apply(toMoveChoice(move));
 *
 * A promotion must name its piece: pass one of `option.promotionChoices`
 * (e.g. `toMoveChoice(move, "q")`). Throws when a promotion gets no piece
 * or a piece it does not offer, and when a move that does not promote
 * gets one.
 */
export function toMoveChoice(
  option: QCMoveOption | QCSplitOption | QCMergeOption,
  promotion?: string,
): QCMoveChoice {
  const choices = "promotionChoices" in option ? option.promotionChoices : undefined;
  if (!choices) {
    if (promotion !== undefined) {
      throw new Error(`toMoveChoice: ${option.notation} does not promote, so it takes no promotion piece`);
    }
  } else if (promotion === undefined || !choices.includes(promotion.toLowerCase())) {
    throw new Error(`toMoveChoice: ${option.notation} promotes; pass one of ${choices.join(", ")}`);
  }
  if ("targetA" in option && "targetB" in option) {
    return { type: "split", from: option.from, targetA: option.targetA, targetB: option.targetB };
  }
  if ("sourceA" in option && "sourceB" in option) {
    return { type: "merge", sourceA: option.sourceA, sourceB: option.sourceB, to: option.to };
  }
  return {
    type: "standard",
    from: option.from,
    to: option.to,
    ...(promotion !== undefined ? { promotion: promotion.toLowerCase() } : {}),
  };
}

/**
 * The choice for a parsed move. Split target and merge source order is kept,
 * since it selects which square takes the partial iSwap; riders ride along.
 * The measurement outcome is not carried: the simulator decides outcomes.
 */
export function moveToChoice(move: QChessMove): QCMoveChoice {
  const riders = {
    ...(move.phaseQuarters ? { phaseQuarters: move.phaseQuarters } : {}),
    ...(move.splitShare !== undefined ? { splitShare: move.splitShare } : {}),
  };
  if (move.type === MoveType.SplitJump || move.type === MoveType.SplitSlide) {
    return { type: "split", from: move.square1, targetA: move.square2, targetB: move.square3, ...riders };
  }
  if (move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide) {
    return { type: "merge", sourceA: move.square1, sourceB: move.square2, to: move.square3, ...riders };
  }
  return {
    type: "standard",
    from: move.square1,
    to: move.square2,
    ...(move.promotionPiece ? { promotion: String.fromCharCode(move.promotionPiece).toLowerCase() } : {}),
    ...(move.phaseQuarters ? { phaseQuarters: move.phaseQuarters } : {}),
  };
}

/**
 * Read a move string by qc-core's grammar: "e2-e4", "e2e4", "e5xd6ep",
 * "e7-e8q", "b1^a3c3", "a3c3^b1", with ".m0"/".m1" then riders (".s<n>",
 * ".p<k>") after. Null for anything the grammar rejects.
 */
export function moveStringToChoice(moveString: string): QCMoveChoice | null {
  const move = parseMoveString(moveString);
  return move ? moveToChoice(move) : null;
}

/**
 * Whether the legal set holds this choice. Legality does not depend on the
 * order of a split's targets or a merge's sources, so either order passes,
 * and the choice's own order is what gets played. The set lists both orders
 * wherever they are different moves, and a split onto two empty squares once,
 * since its two orders are the same move. A promotion must name one of
 * the offered pieces, in either case (the engine cases it by the mover's
 * color), and a move that does not promote must name none.
 */
export function isLegalChoice(choice: QCMoveChoice, legalMoves: QCLegalMoveSet): boolean {
  switch (choice.type) {
    case "standard": {
      const option = legalMoves.standard.find((m) => m.from === choice.from && m.to === choice.to);
      if (!option) return false;
      if (!option.promotionChoices) return !choice.promotion;
      return !!choice.promotion && option.promotionChoices.includes(choice.promotion.toLowerCase());
    }
    case "split":
      return legalMoves.splits.some(
        (m) =>
          m.from === choice.from &&
          ((m.targetA === choice.targetA && m.targetB === choice.targetB) ||
           (m.targetA === choice.targetB && m.targetB === choice.targetA))
      );
    case "merge":
      return legalMoves.merges.some(
        (m) =>
          m.to === choice.to &&
          ((m.sourceA === choice.sourceA && m.sourceB === choice.sourceB) ||
           (m.sourceA === choice.sourceB && m.sourceB === choice.sourceA))
      );
  }
}

/**
 * Every move in the legal set as a move string, one per promotion piece:
 * "e2-e4", "e7-e8q", "b1^a3c3", "a3c3^b1". Split targets and merge sources
 * keep the set's order, so both orders appear wherever they differ.
 */
export function legalMoveStrings(legalMoves: QCLegalMoveSet): string[] {
  const sq = indexToSquareName;
  const out: string[] = [];
  for (const m of legalMoves.standard) {
    const base = `${sq(m.from)}-${sq(m.to)}`;
    if (m.promotionChoices) {
      for (const piece of m.promotionChoices) out.push(base + piece.toLowerCase());
    } else {
      out.push(base);
    }
  }
  for (const m of legalMoves.splits) out.push(`${sq(m.from)}^${sq(m.targetA)}${sq(m.targetB)}`);
  for (const m of legalMoves.merges) out.push(`${sq(m.sourceA)}${sq(m.sourceB)}^${sq(m.to)}`);
  return out;
}
