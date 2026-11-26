import type {
  QCPlayer,
  QCEngineView,
  QCLegalMove,
  QCMoveChoice,
  QCGameResult
} from "../types";
import { unrefusedMoves } from "../move-choice";

/**
 * AI that picks a uniformly random legal move each turn, among the moves
 * the turn hasn't refused (all of them when it has refused every one).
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
    // random piece: its promotions stand together in the list, one per
    // piece, less any the turn refused.
    const legal = unrefusedMoves(view);
    const all: QCLegalMove[][] = [];
    for (let i = 0; i < legal.length; i++) {
      const m = legal[i];
      const last = all.at(-1)?.[0];
      if (m.type === "standard" && m.promotion !== undefined && last?.type === "standard" && last.promotion !== undefined && last.from === m.from && last.to === m.to) {
        all.at(-1)!.push(m);
      } else {
        all.push([m]);
      }
    }

    if (all.length === 0) {
      throw new Error("RandomPlayer: no legal moves available");
    }

    // Each promotion's piece is drawn first, in list order, then the move.
    const moves = all.map((group) => (group.length === 1 ? group[0] : group[Math.floor(Math.random() * group.length)]));
    return moves[Math.floor(Math.random() * moves.length)];
  }

  onGameOver(_result: QCGameResult): void {}
  dispose(): void {}
}
