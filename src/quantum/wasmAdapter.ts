// WASM-backed quantum adapter.
//
// Wraps the canonical chess-on-QF library (engines/quantum-chess-game,
// compiled to qc-game.wasm) behind the QuantumChessAdapter interface:
// move application, probability queries, undo frames, and the reads the
// board's overlays draw.
//
// Each instance owns one QCGame inside the loaded module, its own
// QuantumForge state independent of every other instance. Make a fresh
// one for a separate simulation and dispose() it when done.

import {
  isSuperposed,
  PROBABILITY_EPSILON,
  STANDARD_SPLIT_SHARE,
  splitShareToIswapFraction,
  type QChessGameData, type QChessMove,
} from "../core";

import type { JointOccupancy, QuantumMoveResult } from "./quantumChessAdapter";
import type {
  EntanglementVisualLink, RelativePhaseVisualLink,
} from "./visualTelemetry";

// ----------------------------------------------------------------------------
// Module loading. The qc-game.js is an emscripten MODULARIZE=1 build:
// importing it gives a factory that returns a Promise<Module>. We cache
// the resolved module per-process so multiple adapters share the same
// WASM instance (separate QCGame objects within it).
// ----------------------------------------------------------------------------

/**
 * Loaded qc-game WASM module. Consumers store this and pass it to
 * QuantumChessQuantumAdapterWasm's constructor (or call .create()
 * for one-shot load + construct).
 */
export interface QCGameModule {
  QCGame: new () => QCGameInstance;
  /** The simulator's cap on basis states in one entangled component. */
  maxStateSize(): number;
  // embind exposes enums as objects whose values have a .value member;
  // we map the canonical TS enum values onto C++ side directly so this
  // shape isn't actually needed at runtime — kept here for typing only.
  MoveType: Record<string, { value: number }>;
  MoveVariant: Record<string, { value: number }>;
}

interface QCGameInstance {
  initializeClassical(occupied: boolean[]): void;
  applyMove(
    type: number, variant: number,
    s1: number, s2: number, s3: number,
    doesMeasurement: boolean, measurementOutcome: number,
    phaseQuarters: number, iswapFraction: number,
  ): { applied: boolean; measured: boolean; measurementPassed: number };
  stateSizeBound(type: number, variant: number, s1: number, s2: number, s3: number): number;
  componentQudits(s: number): number;
  hasSquareProperty(s: number): boolean;
  isClassicallyOccupied(s: number): boolean;
  existenceProbability(s: number): number;
  pushFrame(): number;
  rollbackFrame(frameId: number): void;
  commitFrame(frameId: number): void;
  measureSquare(s: number, requested: number): number;
  jointProbabilities(squareA: number, squareB: number): {
    p00: number; p01: number; p10: number; p11: number;
  };
  offDiagonalAmplitude(squareA: number, squareB: number): { real: number; imag: number };
  delete(): void;
}

/**
 * Opaque undo frame: the ID of a frame on the C++ undo stack. Treat it
 * as a black box and pass it verbatim to rollbackFrame() or commitFrame().
 */
export type WasmUndoFrame = { frameId: number };

let modulePromise: Promise<QCGameModule> | null = null;

export type WasmLoader = () => Promise<{ default: (opts?: unknown) => Promise<QCGameModule> }>;

/**
 * Load the qc-game WASM module. The default loader assumes the SDK
 * is being consumed in an environment where the module sits at
 * ./wasm/qc-game.js relative to the importing file (the test setup).
 * Callers that bundle the SDK should supply their own loader so
 * bundlers can statically analyze the import path.
 */
export async function loadQCGameModule(loader?: WasmLoader): Promise<QCGameModule> {
  if (modulePromise) return modulePromise;
  const resolvedLoader: WasmLoader = loader
    ?? (() => import("./wasm/qc-game.js" as string));
  modulePromise = resolvedLoader().then(({ default: factory }) => factory());
  return modulePromise;
}

/**
 * Reset the cached module promise (test-only). Subsequent loadQCGameModule
 * calls will re-invoke the loader.
 */
export function resetCachedQCGameModule(): void {
  modulePromise = null;
}

// ----------------------------------------------------------------------------
// Adapter facade.
// ----------------------------------------------------------------------------

export class QuantumChessQuantumAdapterWasm {
  private readonly game: QCGameInstance;
  private readonly stateSizeCap: number;
  private disposed = false;

  /**
   * Construct an adapter bound to an already-loaded module. Use
   * `QuantumChessQuantumAdapterWasm.create()` to await module loading
   * and construct in one step.
   */
  constructor(module: QCGameModule) {
    this.game = new module.QCGame();
    this.stateSizeCap = module.maxStateSize();
  }

  /** Convenience: load the module + construct in one await. */
  static async create(loader?: WasmLoader): Promise<QuantumChessQuantumAdapterWasm> {
    const mod = await loadQCGameModule(loader);
    return new QuantumChessQuantumAdapterWasm(mod);
  }

  /** True after dispose() has been called. */
  get isDisposed(): boolean { return this.disposed; }

  /**
   * Release the underlying WASM QCGame. Safe to call multiple times.
   * After dispose, all other methods are no-ops or return defaults.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.game.delete();
  }

  /**
   * Initialize from a classical piece layout. Takes a
   * `pieces` array of 64 entries, "." for empty.
   */
  initializeClassical(pieces: string[]): void {
    if (this.disposed) return;
    const occupied = new Array<boolean>(64);
    for (let s = 0; s < 64; s++) occupied[s] = pieces[s] !== ".";
    this.game.initializeClassical(occupied);
  }

  /**
   * Apply a move. Translates QChessMove → C++ Move struct. The TS
   * MoveType / MoveVariant enums have explicit integer values that
   * match the C++ enum 1:1, so the cast is identity at runtime.
   */
  applyMove(move: QChessMove): QuantumMoveResult {
    if (this.disposed) return { applied: false, measured: false };
    const r = this.game.applyMove(
      move.type as unknown as number,
      move.variant as unknown as number,
      move.square1, move.square2, move.square3 ?? -1,
      move.doesMeasurement ?? false,
      move.measurementOutcome ?? 0,
      move.phaseQuarters ?? 0,
      splitShareToIswapFraction(move.splitShare ?? STANDARD_SPLIT_SHARE),
    );
    const passed: boolean | undefined =
      r.measurementPassed === -1 ? undefined : r.measurementPassed === 1;
    return {
      applied: r.applied,
      measured: r.measured,
      ...(passed !== undefined ? { measurementPassed: passed } : {}),
    };
  }

  /**
   * Upper bound on the basis states of the entangled component `move` would
   * leave behind: the product of every component it touches, doubled for a
   * split or merge. A move whose bound passes maxStateSize() is one the
   * simulator may refuse part way through.
   */
  stateSizeBound(move: QChessMove): number {
    if (this.disposed) return 1;
    return this.game.stateSizeBound(
      move.type as unknown as number,
      move.variant as unknown as number,
      move.square1, move.square2, move.square3 ?? -1,
    );
  }

  /** The simulator's cap on basis states in one entangled component. */
  maxStateSize(): number {
    return this.stateSizeCap;
  }

  componentQudits(square: number): number {
    if (this.disposed) return 0;
    return this.game.componentQudits(square);
  }

  // --- Measurement -----------------------------------------------------------

  /**
   * Measure a single square. Returns 0 (empty) or 1 (occupied). No
   * projection follows: the ending by measurement measures its squares
   * one after another with none between. `requested` forces 0 or 1; -1
   * draws.
   */
  measureSquare(square: number, requested = -1): number {
    if (this.disposed) return 0;
    return this.game.measureSquare(square, requested);
  }

  // --- Undo ------------------------------------------------------------------
  //
  // Each frame is one C++ undo frame (QCGame::pushFrame): it captures the
  // bookkeeping, records the gates applied after it, and copies the state
  // before its first projection. Only the frame ID crosses the bridge.
  //
  // A pushed frame only leaves the C++ undo stack via rollback or commit,
  // and while any frame is open the engine parks retired quantum
  // properties in its ancilla pool instead of destroying them, so a leaked
  // frame leaks memory.

  pushFrame(): WasmUndoFrame {
    if (this.disposed) return { frameId: 0 };
    return { frameId: this.game.pushFrame() };
  }

  rollbackFrame(frame: WasmUndoFrame): void {
    if (this.disposed) return;
    if (frame.frameId > 0) this.game.rollbackFrame(frame.frameId);
  }

  commitFrame(frame: WasmUndoFrame): void {
    if (this.disposed) return;
    if (frame.frameId > 0) this.game.commitFrame(frame.frameId);
  }

  // --- Queries ---------------------------------------------------------------

  getExistenceProbability(square: number): number {
    if (this.disposed) return 0;
    return this.game.existenceProbability(square);
  }

  hasSquareProperty(square: number): boolean {
    if (this.disposed) return false;
    return this.game.hasSquareProperty(square);
  }

  /** Squares whose probability is strictly between 0 and 1. */
  getSuperpositionSquares(): number[] {
    if (this.disposed) return [];
    const out: number[] = [];
    for (let s = 0; s < 64; s++) {
      if (!this.game.hasSquareProperty(s)) continue;
      const p = this.game.existenceProbability(s);
      if (isSuperposed(p)) out.push(s);
    }
    return out;
  }

  /**
   * Pairwise correlation between two squares. Returns mutual
   * information (`strength`) and the linear correlation coefficient
   * (P(A=1,B=1) - P(A=1)*P(B=1)).
   */
  jointProbabilities(squareA: number, squareB: number): JointOccupancy {
    if (this.disposed) throw new Error("jointProbabilities: the adapter has been disposed");
    const { p00, p01, p10, p11 } = this.game.jointProbabilities(squareA, squareB);
    return { p00, p01, p10, p11 };
  }

  computeCorrelation(squareA: number, squareB: number): { strength: number; correlation: number } {
    if (this.disposed) return { strength: 0, correlation: 0 };
    const j = this.game.jointProbabilities(squareA, squareB);
    const pA = j.p10 + j.p11;
    const pB = j.p01 + j.p11;
    const correlation = j.p11 - pA * pB;

    // Keeps log() off zero in the mutual-information sum; not a rule tolerance.
    // eslint-disable-next-line no-restricted-syntax
    const eps = 1e-12;
    let mi = 0;
    const pairs: [number, number, number][] = [
      [j.p00, 1 - pA, 1 - pB],
      [j.p01, 1 - pA, pB],
      [j.p10, pA,     1 - pB],
      [j.p11, pA,     pB],
    ];
    for (const [pj, pmA, pmB] of pairs) {
      if (pj > eps && pmA > eps && pmB > eps) {
        mi += pj * Math.log2(pj / (pmA * pmB));
      }
    }
    return { strength: mi, correlation };
  }

  /**
   * Pairs of squares in superposition whose mutual information is at least
   * `threshold` bits, strongest first. The board draws the default.
   */
  computeEntanglementLinks(threshold = 0.01): EntanglementVisualLink[] {
    if (this.disposed) return [];
    const sp = this.getSuperpositionSquares();
    const links: EntanglementVisualLink[] = [];
    for (let i = 0; i < sp.length; i++) {
      for (let j = i + 1; j < sp.length; j++) {
        const { strength, correlation } = this.computeCorrelation(sp[i], sp[j]);
        if (strength >= threshold) {
          links.push({ fromSquare: sp[i], toSquare: sp[j], strength, correlation });
        }
      }
    }
    return links.sort((a, b) => b.strength - a.strength);
  }

  computeRelativePhase(squareA: number, squareB: number): { radians: number; magnitude: number } | null {
    if (this.disposed) return null;
    const z = this.game.offDiagonalAmplitude(squareA, squareB);
    const magnitude = Math.sqrt(z.real * z.real + z.imag * z.imag);
    if (magnitude < PROBABILITY_EPSILON) return null;
    return { radians: Math.atan2(z.imag, z.real), magnitude };
  }

  computeRelativePhaseLinks(gameData: QChessGameData): RelativePhaseVisualLink[] {
    if (this.disposed) return [];
    const sp = this.getSuperpositionSquares();
    const byPiece = new Map<string, number[]>();
    for (const sq of sp) {
      const piece = gameData.board.pieces[sq];
      if (piece === ".") continue;
      const list = byPiece.get(piece) ?? [];
      list.push(sq);
      byPiece.set(piece, list);
    }
    const links: RelativePhaseVisualLink[] = [];
    for (const squares of byPiece.values()) {
      if (squares.length < 2) continue;
      for (let i = 0; i < squares.length; i++) {
        for (let j = i + 1; j < squares.length; j++) {
          const phase = this.computeRelativePhase(squares[i], squares[j]);
          if (phase) {
            links.push({
              fromSquare: squares[i],
              toSquare: squares[j],
              radians: phase.radians,
              confidence: phase.magnitude,
            });
          }
        }
      }
    }
    return links;
  }
}
