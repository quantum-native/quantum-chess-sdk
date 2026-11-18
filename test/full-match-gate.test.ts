#!/usr/bin/env npx tsx
/**
 * RELEASE GATE: a full match against a two-ply search on the explorer must
 * run to completion without player_exception.
 *
 * The 0.2.3/0.2.4 releases shipped with green unit tests but crashed the
 * wasm engine in every real match (forced-fail measurement trap + nested
 * undo-frame rollback use-after-free — fixed in the monorepo engine for
 * 0.2.5). This test closes that coverage gap: it exercises the exact
 * search pattern (both measurement branches explored with apply/undo,
 * nested a ply deep) that unit tests never hit.
 *
 * Mirrors the monorepo pin: quantum-chess/web-native/packages/qc-sdk/
 * test/release-gate-full-match.test.ts.
 */
import { createGameRunner, type QCExplorer, type QCMoveChoice, type QCPlayer } from "../src/index";

// The value for `side` of a move: each outcome weighed by its pass
// probability, and below the top ply the opponent's best reply.
function value(explorer: QCExplorer, side: number, move: QCMoveChoice, plies: number): number {
  const p = explorer.chance(move)?.pass;
  if (p === undefined) return after(explorer, side, move, undefined, plies);
  return (p > 0 ? p * after(explorer, side, move, "m1", plies) : 0)
    + (p < 1 ? (1 - p) * after(explorer, side, move, "m0", plies) : 0);
}

function after(explorer: QCExplorer, side: number, move: QCMoveChoice, outcome: "m0" | "m1" | undefined, plies: number): number {
  if (!explorer.apply(move, { outcome }).success) return -Infinity;
  try {
    const replies = explorer.view.legalMoves.choices;
    if (plies === 1 || explorer.ending || replies.length === 0) return side * explorer.evaluate().score;
    let worst = Infinity;
    for (const reply of replies) worst = Math.min(worst, -value(explorer, -side, reply, plies - 1));
    return worst;
  } finally {
    explorer.undo();
  }
}

const search: QCPlayer = {
  name: "Two-ply search",
  control: "ai",
  async chooseMove(view, explorer) {
    const side = view.sideToMove === "white" ? 1 : -1;
    let best = view.legalMoves.choices[0], bestValue = -Infinity;
    for (const move of view.legalMoves.choices) {
      const v = value(explorer!, side, move, 2);
      if (v > bestValue) { best = move; bestValue = v; }
    }
    return best;
  },
};

async function main() {
  const runner = await createGameRunner();
  const firstLegal: QCPlayer = {
    name: "FirstLegal",
    control: "ai",
    async chooseMove(view) {
      return view.legalMoves.choices[0];
    },
  };

  const result = await runner.playMatch(firstLegal, search, { maxPly: 30 });
  console.log(
    `full match: result=${result.result} reason=${result.reason} plies=${result.totalPly}`
  );
  runner.dispose();

  if (result.reason === "player_exception") {
    console.log("FAIL: the search crashed (player_exception) — DO NOT RELEASE");
    process.exit(1);
  }
  console.log("full-match release gate: OK");
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
