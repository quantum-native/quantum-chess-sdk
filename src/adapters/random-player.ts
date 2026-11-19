import type {
  QCPlayer,
  QCEngineView,
  QCMoveChoice,
  QCGameResult
} from "../types";
import { PROMOTION_CHOICES } from "../legal-moves";

/**
 * AI that picks a uniformly random legal move each turn.
 * Useful as a baseline opponent for stress testing and benchmarking.
 */
export class RandomPlayer implements QCPlayer {
  readonly name: string;
  readonly author = "Quantum Chess";
  readonly description = "Picks a random legal move each turn.";
  readonly quantumEnabled: boolean;

  constructor(name: string = "Random", options?: { quantumEnabled?: boolean }) {
    this.name = name;
    this.quantumEnabled = options?.quantumEnabled ?? true;
  }

  async chooseMove(view: QCEngineView): Promise<QCMoveChoice> {
    // Each pair of squares is one move, and a promoting pawn becomes a
    // random piece: its promotions stand together in the list, one per piece.
    const legal = view.legalMoves;
    const all: QCMoveChoice[] = [];
    for (let i = 0; i < legal.length; i++) {
      const m = legal[i];
      if (m.type === "standard" && m.promotion !== undefined) {
        all.push(legal[i + Math.floor(Math.random() * PROMOTION_CHOICES.length)]);
        i += PROMOTION_CHOICES.length - 1;
      } else {
        all.push(m);
      }
    }

    if (all.length === 0) {
      throw new Error("RandomPlayer: no legal moves available");
    }

    return all[Math.floor(Math.random() * all.length)];
  }

  onGameOver(_result: QCGameResult): void {}
  dispose(): void {}
}
