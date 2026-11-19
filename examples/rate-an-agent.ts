/**
 * Rate a bot against the reference bot, the way the rating paper's
 * "Measuring and reporting a result" asks, with one call to
 * rateAgainstReferenceBot: the 50 shipped openings, each played from both
 * sides, a new depth-2 bot and search seed per game, a ply limit 300 plies
 * after the opening, and the paired Elo with its interval. Writes every
 * game's record to games.pgn.
 *
 * Usage (from a clone of this repository):
 *   npx tsx examples/rate-an-agent.ts      the full run, 100 games
 *   npx tsx examples/rate-an-agent.ts 5    a trial on the first 5 openings, 10 games
 */
import { writeFileSync } from "node:fs";
import type { QCPlayer } from "../src";
import { rateAgainstReferenceBot } from "../src/node";

/**
 * The bot to rate: two plies of lookahead. For each of its moves it finds the
 * opponent's best reply, and plays the move whose best reply leaves it best off.
 */
const myBot: QCPlayer = {
  name: "two-ply",
  async chooseMove(view, explorer) {
    const moves = view.legalMoves;
    const sign = view.sideToMove === "white" ? 1 : -1;
    let best = moves[0];
    let bestScore = -Infinity;
    for (const move of moves) {
      if (!explorer.apply(move).success) continue;
      let score = Infinity;
      for (const reply of explorer.view.legalMoves) {
        if (!explorer.apply(reply).success) continue;
        score = Math.min(score, sign * explorer.evaluate());
        explorer.undo();
      }
      if (score === Infinity) score = sign * explorer.evaluate(); // the move ended the game
      explorer.undo();
      if (score > bestScore) {
        bestScore = score;
        best = move;
      }
    }
    return best;
  },
};

const openings = process.argv[2] === undefined ? undefined : Number(process.argv[2]);
const rating = await rateAgainstReferenceBot(myBot, {
  openings,
  onMatch: (match, played, total) =>
    console.log(`game ${played} of ${total}: opening ${match.opening}, ${match.playerColor}, ${match.result}, ${match.reason}`),
});

writeFileSync("games.pgn", rating.matches.map((m) => m.pgn.trim()).join("\n\n") + "\n");
const { report, counts, aborted, paired } = rating;
console.log({
  ...report,
  ...counts,
  aborted,
  score: paired?.score,
  elo: paired && `${paired.elo.toFixed(0)} (95%: ${paired.eloLow.toFixed(0)} to ${paired.eloHigh.toFixed(0)}), over ${paired.games / 2} seat-swapped pairs`,
});
