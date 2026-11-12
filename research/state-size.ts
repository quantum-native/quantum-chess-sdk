// Measure how large the move size limit's number gets in recorded play, so the
// sizes the SDK paper quotes come from a script anyone can run:
//
//   npx tsx research/state-size.ts
//
// Writes research/state-size/results.json. It takes several minutes.
//
// The number is the engine's own estimate, the one its limit tests before
// every move (the SDK paper, "The engine's move size limit"). The limit is the
// engine's backstop and no rule of the game, so the paper reports these numbers
// and doesn't define how they are computed.
//
// The script replays the reference bot's 600 recorded games (research/
// reference-bot/runs/<build>/games.pgn) with their recorded outcomes. At every
// position it computes the number for every legal move, and records:
//
// - the largest number among the moves the games played, and where;
// - the largest number among all legal moves, and where;
// - how many legal moves the limit refused.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseMoveString, parsePgnGames, pgnPosition } from "../src/core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "../src/quantum";

import { QCEngine } from "../src/engine";
import { legalMoveStrings, moveStringToChoice } from "../src/move-choice";
import { REFERENCE_BOT_BUILD } from "../src/reference-bot";
import { DEFAULT_RULES } from "../src/rules-presets";

const here = dirname(fileURLToPath(import.meta.url));
const mod = await loadQCGameModule();

/** The limit's number for a move string on the engine's position. */
function boundOf(engine: QCEngine, quantum: QuantumChessQuantumAdapterWasm, moveString: string): number {
  // A promotion letter is written in the mover's case.
  const whiteToMove = engine.getGameData().board.ply % 2 === 0;
  const spelled = moveString.replace(/^([a-h][1-8]-[a-h][18])([nbrqNBRQ])/, (_, squares: string, piece: string) =>
    squares + (whiteToMove ? piece.toUpperCase() : piece.toLowerCase()));
  const move = parseMoveString(spelled, engine.getGameData());
  if (!move) throw new Error(`state-size: "${moveString}" doesn't read on the position`);
  return quantum.stateSizeBound(move);
}

/** Play a move with its outcome fixed when it has one. */
function play(engine: QCEngine, moveString: string, outcome?: "m0" | "m1"): void {
  const choice = moveStringToChoice(moveString);
  if (!choice) throw new Error(`state-size: "${moveString}" is not a move`);
  if (outcome) engine.setForceMeasurement(outcome, { refuseImpossible: true });
  const result = engine.executeMove(choice);
  engine.setForceMeasurement("random");
  if (!result.success) throw new Error(`state-size: the engine refused ${moveString}: ${result.error ?? "illegal"}`);
  engine.commitUndoStack();
}

const build = REFERENCE_BOT_BUILD.build;
const pgnPath = resolve(here, "reference-bot", "runs", build, "games.pgn");
const games = parsePgnGames(readFileSync(pgnPath, "utf8"));
const limit = new QuantumChessQuantumAdapterWasm(mod).maxStateSize();

let positions = 0;
let legalMoves = 0;
let refused = 0;
const played = { largest: 0, at: "" };
const legal = { largest: 0, at: "" };

for (const [g, game] of games.entries()) {
  const position = pgnPosition(game);
  if (!position) throw new Error(`state-size: game ${g + 1} has no readable start`);
  const quantum = new QuantumChessQuantumAdapterWasm(mod);
  try {
    const engine = new QCEngine(quantum, DEFAULT_RULES);
    engine.initializeFromPosition({ startingFen: position.startingFen, ...(position.setupMoves ? { setupMoves: position.setupMoves } : {}), history: [] });
    for (const [i, ms] of position.history.entries()) {
      positions++;
      for (const candidate of legalMoveStrings(engine.getView().legalMoves)) {
        const bound = boundOf(engine, quantum, candidate);
        legalMoves++;
        if (bound > limit) refused++;
        if (bound > legal.largest) {
          legal.largest = bound;
          legal.at = `game ${g + 1}, ply ${i + 1}, ${candidate}`;
        }
      }
      const bare = ms.replace(/\.m[01]/, "");
      const bound = boundOf(engine, quantum, bare);
      if (bound > played.largest) {
        played.largest = bound;
        played.at = `game ${g + 1}, ply ${i + 1}, ${ms}`;
      }
      const mark = /\.m([01])/.exec(ms);
      play(engine, bare, mark ? (mark[1] === "1" ? "m1" : "m0") : undefined);
    }
  } finally {
    quantum.dispose();
  }
  if ((g + 1) % 50 === 0) console.log(`${g + 1} games: played ${played.largest}, legal ${legal.largest}, refused ${refused}`);
}

const out = resolve(here, "state-size", "results.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(
  out,
  JSON.stringify(
    {
      limit,
      run: `research/reference-bot/runs/${build}/games.pgn`,
      games: games.length,
      positions,
      legalMoves,
      refused,
      played,
      legal,
    },
    null,
    2,
  ) + "\n",
);
console.log(`wrote ${out}`);
