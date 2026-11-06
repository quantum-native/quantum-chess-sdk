// Common interface for chess-on-QF adapters.
//
// Both the legacy port-backed QuantumChessQuantumAdapter (adapter.ts)
// and the WASM-backed QuantumChessQuantumAdapterWasm (wasmAdapter.ts)
// satisfy this surface. Consumers should type their dependency
// against this interface instead of either concrete class — that
// way the adapter implementation is swappable without changing
// call sites.
//
// The snapshot / record types are opaque (`unknown`) — each
// implementation chooses its own shape (the WASM facade returns a
// frame ID), and the consumer passes the value back verbatim on rollback.

import type { QChessGameData, QChessMove, QuantumMoveResult } from "../core";

import type { EntanglementVisualLink, RelativePhaseVisualLink } from "./visualTelemetry";

/** P(A, B) over the four occupancies of two squares; 0 empty, 1 occupied. */
export interface JointOccupancy {
  p00: number;
  p01: number;
  p10: number;
  p11: number;
}

export interface QuantumChessAdapter {
  // Lifecycle.
  initializeClassical(pieces: string[]): void;
  isFullyClassical(): boolean;
  hasSquareProperty(square: number): boolean;
  /** Release any underlying simulation state. Idempotent. */
  dispose(): void;

  // Move execution + queries.
  applyMove(move: QChessMove): QuantumMoveResult;
  /**
   * Upper bound on the basis states of the entangled component `move` would
   * leave behind. Compare with maxStateSize() before applying the move.
   */
  stateSizeBound(move: QChessMove): number;
  /** The simulator's cap on basis states in one entangled component. */
  maxStateSize(): number;
  getExistenceProbability(square: number): number;
  /** Sum of all squares' existence probabilities. Used to detect collapsed states. */
  getTotalProbability(): number;
  /**
   * Measure one square, with no projection after it. `requested` (0 or 1)
   * forces that outcome; -1, the default, draws it. An outcome whose chance
   * is at or below PROBABILITY_EPSILON gives the other one either way.
   */
  measureSquare(square: number, requested?: number): number;

  // Undo.
  captureBookkeeping(): unknown;
  restoreBookkeeping(snapshot: unknown): void;
  /**
   * Discard a snapshot without rolling back — the move it guards is now
   * permanent. Every captureBookkeeping() must be matched by exactly one
   * restoreBookkeeping() or commitBookkeeping(); an unmatched snapshot
   * keeps the simulation's undo state alive forever.
   */
  commitBookkeeping(snapshot: unknown): void;
  startRecording(): void;
  stopRecording(): unknown;
  undoRecordedOps(ops: unknown): void;

  // Reads of the state a player sees: what the board's rings draw.
  /**
   * The joint occupancy of two squares: p00 both empty, p01 only B occupied,
   * p10 only A occupied, p11 both. The four sum to 1.
   */
  jointProbabilities(squareA: number, squareB: number): JointOccupancy;
  /**
   * The relative phase between A occupied with B empty and A empty with B
   * occupied: the angle and magnitude of that off-diagonal entry of the two
   * squares' reduced density matrix. Null when the magnitude is below 1e-6
   * (no coherence to read) or either square is classical.
   */
  computeRelativePhase(squareA: number, squareB: number): { radians: number; magnitude: number } | null;

  // Visualization (overlays). Implementations may return empty arrays
  // when the underlying state has no superposition to summarize.
  computeEntanglementLinks(gameData: QChessGameData, threshold?: number): EntanglementVisualLink[];
  computeRelativePhaseLinks(gameData: QChessGameData): RelativePhaseVisualLink[];
}
