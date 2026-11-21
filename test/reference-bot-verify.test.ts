#!/usr/bin/env npx tsx
/**
 * research/reference-bot/verify.ts on the shipped strength run.
 *
 * Two of the run's games, depth 3 against 2 and depth 1 against 4, each with
 * splits and measurements, replay move for move on new reference bots with
 * their recorded outcomes, and no split or merge in them breaks the quantum
 * cutoff. The check can fail: a record cut short differs from what the bot
 * plays, and a cutoff of 0 is broken by the first split.
 *
 * The full check, all 600 games, is
 *   npx tsx research/reference-bot/verify.ts research/reference-bot/runs/6482cf39
 */
import { fileURLToPath } from "node:url";

import { readRun, recordMoves, verifyGames, type RunGame } from "../research/reference-bot/verify";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}

const run = readRun(fileURLToPath(new URL("../research/reference-bot/runs/6482cf39/", import.meta.url)));
const games = [324, 219].map((round) => run.games.find((g) => g.round === round)!);
assert(games.every(Boolean), "rounds 324 and 219 are in the run");

// The same record less its last move: the bot plays on where the record stops.
const last = recordMoves(games[0]!.pgn).at(-1)!;
const cut: RunGame = { ...games[0]!, pgn: games[0]!.pgn.replace(new RegExp(` ${last.replace(/[.^]/g, "\\$&")} (1-0|0-1)$`), " *") };
assert(cut.pgn !== games[0]!.pgn, "the cut record drops the last move");

const [a, b, shortened] = await verifyGames([...games, cut], run.plyCap, { workers: 3 });
for (const [c, round] of [[a!, 324], [b!, 219]] as const) {
  assert(c.plies > 8, `round ${round} replays more than its opening (${c.plies} plies)`);
  assert(c.differs === null, `round ${round} replays move for move: ${JSON.stringify(c.differs)}`);
  assert(c.cutoffBreaks.length === 0, `round ${round} keeps to the cutoff: ${JSON.stringify(c.cutoffBreaks)}`);
  assert(c.error === undefined, `round ${round} replays without error: ${c.error}`);
}
// The cut move's outcome went with it, so the engine draws that one.
assert(shortened!.differs?.ply === a!.plies - 1 && shortened!.differs?.recorded === null, `the cut record differs at its last ply: ${JSON.stringify(shortened!.differs)}`);
assert(shortened!.differs?.replayed?.replace(/\.m[01]$/, "") === last.replace(/\.m[01]$/, ""), "the bot plays the cut move where the record stops");

const [strict] = await verifyGames(games.slice(0, 1), run.plyCap, { workers: 1, cutoff: 0 });
assert(strict!.differs === null, "a cutoff of 0 changes no recorded move");
assert(strict!.cutoffBreaks.length > 0, "a cutoff of 0 is broken by the game's splits");
assert(strict!.cutoffBreaks.every((x) => x.ply >= 8 && /\^/.test(x.move) && x.superposed > 0), "each break names a split or merge after the opening");

console.log(`\nreference-bot-verify: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
