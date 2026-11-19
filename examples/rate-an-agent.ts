/**
 * Rate a bot against the reference bot, the way the rating paper's
 * "Measuring and reporting a result" asks: openings from the strength run,
 * each played from both sides, a new search seed per game, a ply limit, and
 * the paired Elo with its interval. Writes the games to games.pgn.
 *
 * Usage (from a clone of this repository):
 *   npx tsx examples/rate-an-agent.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { SDK_SPEC, createGameRunner, eloFromMatches, positionPly, type PlayedMatch, type QCPlayer } from "../src";
import { REFERENCE_BOT_BUILD, createReferenceBot } from "../src/node";

/**
 * The bot to rate: two plies of lookahead. For each of its moves it finds the
 * opponent's best reply, and plays the move whose best reply leaves it best off.
 */
const myBot: QCPlayer = {
  name: "two-ply",
  async chooseMove(view, explorer) {
    const moves = view.legalMoves;
    if (!explorer) return moves[0];
    const sign = view.sideToMove === "white" ? 1 : -1;
    let best = moves[0];
    let bestScore = -Infinity;
    for (const move of moves) {
      if (!explorer.apply(move).success) continue;
      let score = Infinity;
      for (const reply of explorer.view.legalMoves) {
        if (!explorer.apply(reply).success) continue;
        score = Math.min(score, sign * explorer.evaluate().score);
        explorer.undo();
      }
      if (score === Infinity) score = sign * explorer.evaluate().score; // the move ended the game
      explorer.undo();
      if (score > bestScore) {
        bestScore = score;
        best = move;
      }
    }
    return best;
  },
};

const DEPTH = 2;   // the standard depth
const OPENINGS = 10; // the strength run used all 50
const PLY_LIMIT = 300; // plies of play after the opening
const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const { openings } = JSON.parse(
  readFileSync(new URL("../research/reference-bot/openings.json", import.meta.url), "utf8"),
) as { openings: { moves: string[] }[] };

const runner = await createGameRunner();
const matches: PlayedMatch[] = [];
let seed = 0;
let aborted = 0;
for (const opening of openings.slice(0, OPENINGS)) {
  for (const myBotIsWhite of [true, false]) {
    const reference = createReferenceBot({ depth: DEPTH, seed: ++seed });
    try {
      const match = await runner.playMatch(myBotIsWhite ? myBot : reference, myBotIsWhite ? reference : myBot, {
        start: `position fen ${START} moves ${opening.moves.join(" ")}`,
        // maxPly is a ply from the starting FEN, so the limit counts from the opening's end, ply 8.
        maxPly: positionPly({ startingFen: START, history: opening.moves }) + PLY_LIMIT,
      });
      if (match.reason === "abort") aborted++; // a failed game, which eloFromMatches refuses
      else matches.push(match);
      console.log(`game ${seed} of ${OPENINGS * 2}: ${match.result}, ${match.reason}`);
    } finally {
      reference.dispose();
    }
  }
}
runner.dispose();

const { counts, paired } = eloFromMatches(matches, myBot.name);
writeFileSync("games.pgn", matches.map((m) => m.pgn.trim()).join("\n\n") + "\n");
console.log({
  spec: SDK_SPEC,
  opponent: `reference bot ${REFERENCE_BOT_BUILD.build}, depth ${DEPTH}, search seeds 1 to ${seed}, one per game`,
  openings: `the first ${OPENINGS} of openings.json, each from both sides`,
  plyLimit: `${PLY_LIMIT} plies after the opening; a game it stopped counts as a draw`,
  ...counts,
  aborted,
  score: paired!.score,
  elo: `${paired!.elo.toFixed(0)} (95%: ${paired!.eloLow.toFixed(0)} to ${paired!.eloHigh.toFixed(0)}), over ${paired!.games / 2} seat-swapped pairs`,
});
