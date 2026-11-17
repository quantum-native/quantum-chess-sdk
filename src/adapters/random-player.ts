import type {
  QCPlayer,
  QCEngineView,
  QCMoveChoice,
  QCGameResult
} from "../types";
import { legalChoices } from "../move-choice";

/**
 * AI that picks a uniformly random legal move each turn.
 * Useful as a baseline opponent for stress testing and benchmarking.
 */
export class RandomPlayer implements QCPlayer {
  readonly name: string;
  readonly control = "ai" as const;
  readonly author = "Quantum Chess";
  readonly description = "Picks a random legal move each turn.";
  readonly quantumEnabled: boolean;

  constructor(name: string = "Random", options?: { quantumEnabled?: boolean }) {
    this.name = name;
    this.quantumEnabled = options?.quantumEnabled ?? true;
  }

  async chooseMove(view: QCEngineView): Promise<QCMoveChoice> {
    // A promoting pawn becomes a random piece too.
    const all = legalChoices(view.legalMoves, (choices) => choices[Math.floor(Math.random() * choices.length)]);

    if (all.length === 0) {
      throw new Error("RandomPlayer: no legal moves available");
    }

    return all[Math.floor(Math.random() * all.length)];
  }

  onGameOver(_result: QCGameResult): void {}
  dispose(): void {}
}
