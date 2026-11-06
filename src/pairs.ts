// The joint occupancy and relative phase of every pair of squares in
// superposition: what a human player reads off the board's rings, handed to
// a program whole.

import type { QChessGameData } from "./core";
import type { QuantumChessAdapter } from "./quantum";

import type { QCEngineView, QCSquarePair } from "./types";

/** Every pair of superposed squares, a < b, read from the simulation now. */
export function readSquarePairs(gameData: Readonly<QChessGameData>, quantum: QuantumChessAdapter): QCSquarePair[] {
  const squares: number[] = [];
  for (let sq = 0; sq < 64; sq++) {
    const p = gameData.board.probabilities[sq] ?? 0;
    if (p > 0 && p < 1) squares.push(sq);
  }
  const pairs: QCSquarePair[] = [];
  for (let i = 0; i < squares.length; i++) {
    for (let j = i + 1; j < squares.length; j++) {
      const a = squares[i];
      const b = squares[j];
      pairs.push({ a, b, ...quantum.jointProbabilities(a, b), phase: quantum.computeRelativePhase(a, b) });
    }
  }
  return pairs;
}

/**
 * A view with its `pairs` read on first access. `current` names the game
 * data the engine holds now; the engine replaces that object on every move,
 * undo and measurement, so a view whose game data is no longer current
 * refuses to read a state it doesn't describe.
 */
export function viewWithPairs(
  view: Omit<QCEngineView, "pairs">,
  quantum: QuantumChessAdapter,
  current: () => Readonly<QChessGameData>,
): QCEngineView {
  let pairs: readonly QCSquarePair[] | null = null;
  return Object.defineProperty(view, "pairs", {
    enumerable: true,
    get(): readonly QCSquarePair[] {
      if (pairs === null) {
        if (current() !== view.gameData) {
          throw new Error("view.pairs: the position has changed since this view was made; take a new view");
        }
        pairs = Object.freeze(readSquarePairs(view.gameData, quantum));
      }
      return pairs;
    },
  }) as QCEngineView;
}
