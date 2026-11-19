/**
 * Build your own AI: a simple material-counting player.
 *
 * This shows the minimum needed to implement a QCPlayer.
 * The only required method is chooseMove().
 *
 * Usage:
 *   npx tsx examples/my-first-ai.ts
 */
import {
  createGameRunner,
  type QCPlayer,
  type QCEngineView,
  type QCExplorer,
  type QCClock,
  type QCMoveChoice,
} from "../src";
import { createReferenceBot } from "../src/node";

/** Piece values for material counting. */
const PIECE_VALUE: Record<string, number> = {
  P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0,
  p: -1, n: -3, b: -3, r: -5, q: -9, k: 0,
};

/**
 * A simple AI that picks the move leading to the best material balance.
 * Looks one move ahead: it takes valuable pieces and avoids losing its own,
 * weighing a measuring move by the odds of each of its outcomes.
 */
const materialAI: QCPlayer = {
  name: "Material Counter",
  author: "You",
  description: "Picks the move with the best immediate material outcome",

  async chooseMove(
    view: QCEngineView,
    explorer: QCExplorer | null,
    _clock: QCClock | null
  ): Promise<QCMoveChoice> {
    const { legalMoves, gameData, sideToMove } = view;
    const sign = sideToMove === "white" ? 1 : -1;

    // legalMoves holds every legal move as a move object, a promotion once per piece.
    let bestChoice: QCMoveChoice = legalMoves[0];
    let bestScore = -Infinity;

    for (const choice of legalMoves) {
      if (explorer) {
        // Score the position after the move. A measuring move (every capture)
        // has two outcomes, so weight each by the move's pass probability.
        const pass = explorer.chance(choice).measurementPassProbability;
        const outcomes = pass === undefined
          ? [{ outcome: undefined, weight: 1 }]
          : [{ outcome: "m1" as const, weight: pass }, { outcome: "m0" as const, weight: 1 - pass }];
        let score = 0;
        let refused = false;
        for (const { outcome, weight } of outcomes) {
          if (weight === 0) continue;
          // A refused move changed nothing; every applied move is paired with one undo().
          if (!explorer.apply(choice, outcome ? { outcome } : undefined).success) { refused = true; break; }
          score += weight * sign * explorer.evaluate().score; // score is from White's side
          explorer.undo();
        }
        if (!refused && score > bestScore) {
          bestScore = score;
          bestChoice = choice;
        }
      } else if (choice.type === "standard") {
        // No explorer, as when code outside a match asks for a move:
        // prefer the capture of the most valuable piece
        const victim = gameData.board.pieces[choice.to];
        const victimValue = Math.abs(PIECE_VALUE[victim] ?? 0);
        if (victimValue > bestScore) {
          bestScore = victimValue;
          bestChoice = choice;
        }
      }
    }

    return bestChoice;
  },
};

async function main() {
  const runner = await createGameRunner();

  // The reference bot, from the "./node" entry, searching one ply.
  const opponent = createReferenceBot({ depth: 1, name: "Reference bot" });

  console.log("Material Counter (white) vs the reference bot, depth 1 (black)\n");

  const result = await runner.playMatch(materialAI, opponent, {
    maxPly: 100,
    onEvent(event) {
      if (event.type === "move") {
        console.log(`  ply ${event.ply} (${event.color}): ${event.moveRecord.moveString}`);
      }
    },
  });

  const outcome = result.result ?? "no result";
  console.log(`\nResult: ${outcome} by ${result.reason} (${result.totalPly} plies)`);
  opponent.dispose(); // it runs its engine in a worker thread
  runner.dispose();
}

main().catch(console.error);
