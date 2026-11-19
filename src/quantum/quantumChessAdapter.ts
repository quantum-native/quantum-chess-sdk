// The quantum adapter the engine, the SDK and the app play through.
//
// QuantumChessQuantumAdapterWasm (wasmAdapter.ts), over the qc-game
// engine, is the one real implementation; the web app's classical test
// fake (apps/web/src/test-support/fakes.ts) is the only other. Consumers
// type their dependency against this interface rather than the class, so
// a test can hand the engine a fake.
//
// Undo handles are opaque (`unknown`): each implementation chooses its
// own shape (the wasm facade returns a frame ID), and the consumer passes
// the value back verbatim.

import type { QChessGameData, QChessMove } from "../core";

import type { EntanglementVisualLink, RelativePhaseVisualLink } from "./visualTelemetry";

/** What applying one move did. Returned by QuantumChessAdapter.applyMove. */
export interface QuantumMoveResult {
  applied: boolean;
  measured: boolean;
  measurementPassed?: boolean;
}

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
  /**
   * The qudits of the entangled component holding the square's piece, 0 for
   * a square with none. Each of the component's basis states stores one value
   * per qudit, so its size times this is what the component costs in memory.
   */
  componentQudits(square: number): number;
  getExistenceProbability(square: number): number;
  /**
   * Measure one square, with no projection after it. `requested` (0 or 1)
   * forces that outcome; -1, the default, draws it. An outcome whose chance
   * is at or below PROBABILITY_EPSILON gives the other one either way.
   */
  measureSquare(square: number, requested?: number): number;

  // Undo. One frame guards one move (or one measurement to take back).
  /**
   * Open an undo frame. From here the simulator records every gate, copies
   * the state before the first projection, and keeps the bookkeeping it had,
   * so rolling the frame back restores the position exactly, measured or
   * not. Every pushFrame() is matched by exactly one rollbackFrame() or
   * commitFrame(); an unmatched frame keeps the simulation's undo state, and
   * the retired quantum properties it pins, alive forever.
   *
   * Frames nest. Rolling back or committing a frame does the same to every
   * frame opened after it.
   */
  pushFrame(): unknown;
  /** Put back everything since `frame` was pushed, and close it. */
  rollbackFrame(frame: unknown): void;
  /** Close `frame` without rolling back: what it guards is now permanent. */
  commitFrame(frame: unknown): void;

  // Reads of the state a player sees: what the board's rings draw.
  /**
   * The joint occupancy of two squares: p00 both empty, p01 only B occupied,
   * p10 only A occupied, p11 both. The four sum to 1.
   */
  jointProbabilities(squareA: number, squareB: number): JointOccupancy;
  /**
   * The relative phase between A occupied with B empty and A empty with B
   * occupied: the angle and magnitude of that off-diagonal entry of the two
   * squares' reduced density matrix. Null when the magnitude is below PROBABILITY_EPSILON
   * (no coherence to read) or either square is classical.
   */
  computeRelativePhase(squareA: number, squareB: number): { radians: number; magnitude: number } | null;

  // Visualization (overlays). Implementations may return empty arrays
  // when the underlying state has no superposition to summarize.
  computeEntanglementLinks(): EntanglementVisualLink[];
  computeRelativePhaseLinks(gameData: QChessGameData): RelativePhaseVisualLink[];
}
