/**
 * Basic example: a game between the reference bot, searching two plies, and
 * a random player. The reference bot is Node only, from the "./node" entry.
 *
 * Usage:
 *   npx tsx examples/basic-ai.ts
 */
import { playMatch, RandomPlayer } from "../src";
import { createReferenceBot } from "../src/node";

async function main() {
  const bot = createReferenceBot({ name: "Reference bot" }); // depth 2 unless told otherwise

  const random = new RandomPlayer("Random");

  console.log("Starting game: Reference bot (white) vs Random (black)");

  const result = await playMatch(bot, random, {
    onEvent(event) {
      if (event.type === "move") {
        console.log(`  ply ${event.ply} (${event.color}): ${event.moveRecord.moveString}`);
      }
    },
  });

  const outcome = result.result ?? "no result";
  console.log(`\nResult: ${outcome} by ${result.reason} (${result.totalPly} plies)`);
  bot.dispose(); // it runs its engine in a worker thread
}

main().catch(console.error);
