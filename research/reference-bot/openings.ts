// The openings the strength run starts its games from, written to
// openings.json beside this file:
//
//   npx tsx research/reference-bot/openings.ts [--count 50] [--plies 8] [--seed 20261109]
//
// The reference bot is deterministic: given the same game it plays the same
// moves, and its engine seed changes nothing that shows. From one start
// position, two depths play the same game again and again until a
// measurement sends it elsewhere, so games from one start are not
// independent samples. Each pair of depths therefore plays every opening
// here twice, once from each side.
//
// An opening is --plies moves from the standard position, each chosen
// uniformly from the legal moves of every kind (standard, split, merge)
// that don't measure, by a fixed generator, so the file can be rebuilt
// from its seed. An opening is skipped when the game ends inside it, when
// the side to move after it could capture a square that holds the enemy
// king (a game decided before either bot moves), or when it repeats one
// already kept.

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { decodeAction } from "../../src/research/encoding";
import { createPositionExplorer } from "../../src/standalone";
import type { QCExplorer } from "../../src/types";

function flag(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const count = Number(flag("count", "50"));
const plies = Number(flag("plies", "8"));
const seed = Number(flag("seed", "20261109"));

function lcg(s: number) {
  let x = s >>> 0;
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

/** Whether the legal action measures; every action legalActions lists is legal, so chance never refuses it. */
function measures(explorer: QCExplorer, action: number): boolean {
  const chance = explorer.chance(action);
  if (!chance.success) throw new Error(`openings: chance refused legal action ${action} (${chance.refusal})`);
  return chance.measurementPassProbability !== undefined;
}

const rand = lcg(seed);
const kept: { id: number; moves: string[] }[] = [];
const seen = new Set<string>();
let tried = 0;
while (kept.length < count) {
  if (++tried > count * 100) throw new Error(`openings: only ${kept.length} of ${count} after ${tried - 1} tries`);
  const explorer = await createPositionExplorer(undefined, { ruleset: "split merge" });
  try {
    let ok = true;
    for (let i = 0; i < plies && ok; i++) {
      const quiet = Array.from(explorer.legalActions()).filter((a) => !measures(explorer, a));
      if (quiet.length === 0) ok = false;
      else {
        const played = explorer.apply(quiet[Math.floor(rand() * quiet.length)]!);
        if (!played.success) throw new Error(`openings: apply refused a legal quiet move (${played.refusal})`);
        // Any ending skips the opening, so a measured one needs no drawing.
        ok = played.ending === undefined;
      }
    }
    if (!ok) continue;
    const { gameData, sideToMove } = explorer.view;
    const board = gameData.board;
    const enemyKing = sideToMove === "white" ? "k" : "K";
    const kingHangs = Array.from(explorer.legalActions()).some((a) => {
      const m = decodeAction(a);
      return m.type === "standard" && board.pieces[m.to] === enemyKing && (board.probabilities[m.to] ?? 0) > 0;
    });
    if (kingHangs) continue;
    const moves = [...gameData.position.history];
    const key = moves.join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ id: kept.length + 1, moves });
  } finally {
    explorer.dispose();
  }
}

const out = resolve(new URL(".", import.meta.url).pathname, "openings.json");
const file = {
  about: "Openings for the reference bot's strength run; see openings.ts. Each is a move list from the standard position.",
  seed,
  plies,
  rule: "each ply uniform over the legal moves that don't measure; skipped if the game ends, the enemy king can be captured, or it repeats",
  tried,
};
// One opening per line, so a diff shows which changed.
const head = JSON.stringify(file, null, 2).slice(0, -2);
writeFileSync(out, `${head},\n  "openings": [\n${kept.map((o) => `    ${JSON.stringify(o)}`).join(",\n")}\n  ]\n}\n`);
console.log(`${kept.length} openings from ${tried} tries -> ${out}`);
