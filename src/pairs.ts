// The joint occupancy and relative phase of every pair of squares in
// superposition: what a human player reads off the board's rings, handed to
// a program whole.

import { isSuperposed, type QChessGameData } from "./core";
import type { QuantumChessAdapter } from "./quantum";

import type { QCSquarePair } from "./types";

/** Every pair of superposed squares, a < b, read from the simulation now. */
export function readSquarePairs(gameData: Readonly<QChessGameData>, quantum: QuantumChessAdapter): QCSquarePair[] {
  const squares: number[] = [];
  for (let sq = 0; sq < 64; sq++) {
    if (isSuperposed(gameData.board.probabilities[sq] ?? 0)) squares.push(sq);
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
