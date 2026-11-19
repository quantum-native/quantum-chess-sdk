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
  playMatch,
  type QCPlayer,
  type QCEngineView,
  type QCExplorer,
  type QCClock,
  type QCMoveChoice,
} from "../src";
import { createReferenceBot } from "../src/node";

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
    explorer: QCExplorer,
    _clock: QCClock | null
  ): Promise<QCMoveChoice> {
    const { legalMoves, sideToMove } = view;
    const sign = sideToMove === "white" ? 1 : -1;

    // legalMoves holds every legal move as a move object, a promotion once per piece.
    let bestChoice: QCMoveChoice = legalMoves[0];
    let bestScore = -Infinity;

    for (const choice of legalMoves) {
      // Score the position after the move. A measuring move (every capture)
      // has two outcomes, so weight each by the move's pass probability.
      const pass = explorer.chance(choice);
      const outcomes = pass === undefined
        ? [{ outcome: undefined, weight: 1 }]
        : [{ outcome: "m1" as const, weight: pass }, { outcome: "m0" as const, weight: 1 - pass }];
      let score = 0;
      let refused = false;
      for (const { outcome, weight } of outcomes) {
        if (weight === 0) continue;
        // A refused move changed nothing; every applied move is paired with one undo().
        if (!explorer.apply(choice, outcome ? { outcome } : undefined).success) { refused = true; break; }
        score += weight * sign * explorer.evaluate(); // evaluate() scores from White's side
        explorer.undo();
      }
      if (!refused && score > bestScore) {
        bestScore = score;
        bestChoice = choice;
      }
    }

    return bestChoice;
  },
};

async function main() {
  // The reference bot, from the "./node" entry, searching one ply.
  const opponent = createReferenceBot({ depth: 1, name: "Reference bot" });

  console.log("Material Counter (white) vs the reference bot, depth 1 (black)\n");

  const result = await playMatch(materialAI, opponent, {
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
}

main().catch(console.error);
