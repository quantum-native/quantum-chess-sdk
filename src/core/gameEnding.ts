/**
 * gameEnding.ts — Whether a move ended the game, and how.
 *
 * The one answer the match runner, the online relay and the correspondence
 * server all use, so an ending added here reaches every way a game is played.
 * In order:
 *
 *   1. A king is gone (captured, or measured away): that side loses. Both
 *      kings gone is a draw.
 *   2. The fifty-move or repetition rule: the whole board is measured and the
 *      kings left decide. Measuring needs the simulator, so this returns the
 *      rule and the caller, the one party that owns the simulator, measures
 *      (measureWholeBoard, measuredEndingResult).
 *   3. The side to move has no legal move: a draw.
 *
 * Board state only: nothing here touches the simulator.
 */

import { isEmptyProbability } from "./board";
import { detectKingCapture, isCurrentTurnPiece } from "./execution";
import { measuredEndingRuleReached, type MeasuredEndingRule } from "./measuredEnding";
import { getLegalTargets, getMergeTargets, getSplitTargets, type LegalTargetOptions } from "./rules";
import type { QChessGameData } from "./types";

export type GameEnding =
  | { kind: "over"; result: "white_win" | "black_win"; reason: "king_capture" | "measurement" }
  | { kind: "over"; result: "draw"; reason: "annihilation" | "no_legal_move" }
  | { kind: "measure"; rule: MeasuredEndingRule };

/**
 * The name the app's stored games and its wire messages use for an ending.
 * The rules call the two endings "king capture" and "no legal move", and so
 * do the engine and the SDK. Games stored before Rules 1.0, and clients
 * already installed, know them as "checkmate" and "stalemate", so whatever
 * stores a reason or sends one to a client goes through here. Every other
 * reason is the same in both.
 */
export function storedEndReason(reason: string): string {
  return STORED_END_REASONS[reason] ?? reason;
}

export const STORED_END_REASONS: Readonly<Record<string, string>> = {
  king_capture: "checkmate",
  no_legal_move: "stalemate",
};

export interface GameEndingOptions {
  /** The legal-move options the game plays under (turn order, split and merge gates). */
  legal: LegalTargetOptions;
  /**
   * False in a sandbox that has the win condition off: no king ending and no
   * measured ending. The no-legal-move draw still applies.
   */
  winConditions?: boolean;
}

/**
 * Whether the side to move (or, ignoring turn order, either side) has any
 * legal move: a standard move, a split, or a merge.
 */
export function hasLegalMove(gameData: QChessGameData, options: LegalTargetOptions): boolean {
  const { pieces, probabilities, ply } = gameData.board;
  const bySymbol = new Map<string, number[]>();
  for (let sq = 0; sq < 64; sq++) {
    const piece = pieces[sq];
    if (piece === "." || isEmptyProbability(probabilities[sq])) continue;
    if (!options.ignoreTurnOrder && !isCurrentTurnPiece(piece, ply, probabilities[sq])) continue;
    if (getLegalTargets(gameData, sq, options).length > 0) return true;
    if (getSplitTargets(gameData, sq, options).length >= 2) return true;
    if (piece.toLowerCase() !== "p") {
      const seen = bySymbol.get(piece) ?? [];
      for (const other of seen) {
        if (getMergeTargets(gameData, other, sq, options).length > 0) return true;
      }
      seen.push(sq);
      bySymbol.set(piece, seen);
    }
  }
  return false;
}

/**
 * How the game ends after a move, or null if it goes on.
 *
 * `capturedPiece` is what stood on the move's target before it ('.' for an
 * empty square). It tells a capture of the king ("king_capture") from a king
 * measured away elsewhere ("measurement").
 */
export function gameEndingAfterMove(
  after: QChessGameData,
  capturedPiece: string,
  options: GameEndingOptions,
): GameEnding | null {
  if (options.winConditions !== false) {
    const kings = detectKingCapture(after);
    if (kings === "draw") return { kind: "over", result: "draw", reason: "annihilation" };
    if (kings) {
      return { kind: "over", result: kings, reason: capturedPiece.toLowerCase() === "k" ? "king_capture" : "measurement" };
    }
    const rule = measuredEndingRuleReached(after);
    if (rule) return { kind: "measure", rule };
  }
  if (!hasLegalMove(after, options.legal)) return { kind: "over", result: "draw", reason: "no_legal_move" };
  return null;
}
