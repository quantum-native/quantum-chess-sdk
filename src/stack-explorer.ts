/**
 * StackExplorer v3: Isolated-simulation do/undo explorer for AI search.
 *
 * Each search gets its OWN engine + adapter + QuantumSimulation.
 * No shared state with the main game or other players.
 *
 * - Every move goes through engine.executeMove + undoMove, so the board and
 *   the simulation always move together.
 * - Undo restores the quantum state exactly, including across measurements
 *   (see QCEngine.undoMove), so both branches of a measurement are searched
 *   from the same position.
 * - Dispose the simulation when the search is done.
 */

import {
  detectKingCapture,
  isEmptyProbability,
  isFullProbability,
  type QChessGameData,
  type QChessPosition,
  type RulesConfig,
} from "./core";
import type { QuantumChessAdapter } from "./quantum";
import { QCEngine } from "./engine";
import { exactPassProbability } from "./outcome-odds";
import { viewWithPairs } from "./pairs";
import type {
  QCExplorer,
  QCExplorerResult,
  QCEngineView,
  QCMoveChoice,
  QCPositionEval,
  QCSample,
  QCLegalMoveSet
} from "./types";

export type QuantumAdapterFactory = () => QuantumChessAdapter;

const PIECE_VALUES: Record<string, number> = {
  P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0,
  p: -1, n: -3, b: -3, r: -5, q: -9, k: 0
};

// ---------------------------------------------------------------------------
// Undo entry
// ---------------------------------------------------------------------------

/**
 * The engine owns both halves of the undo (board state and quantum state), so
 * an entry only has to carry what the engine doesn't: the legal-move cache
 * this explorer threw away when the move was applied.
 */
interface UndoEntry {
  cachedLegalMoves: QCLegalMoveSet | null;
}

// ---------------------------------------------------------------------------
// StackExplorer
// ---------------------------------------------------------------------------

export class StackExplorer implements QCExplorer {
  private readonly engine: QCEngine;
  private readonly rules: RulesConfig;
  private readonly adapterFactory: QuantumAdapterFactory;
  /** Destroys this explorer's isolated simulation. */
  private readonly _dispose: () => void;
  readonly depth: number;

  private undoStack: UndoEntry[] = [];
  private _cachedLegalMoves: QCLegalMoveSet | null = null;

  constructor(
    engine: QCEngine,
    rules: RulesConfig,
    adapterFactory: QuantumAdapterFactory,
    depth: number,
    dispose: () => void
  ) {
    this.engine = engine;
    this.rules = rules;
    this.adapterFactory = adapterFactory;
    this.depth = depth;
    this._dispose = dispose;
  }

  /** Destroy the search simulation. Call after chooseMove returns. */
  dispose(): void {
    this._dispose();
  }

  /** How many applied moves are still undoable. One per `success: true` apply(). */
  get undoDepth(): number {
    return this.undoStack.length;
  }

  // -----------------------------------------------------------------------
  // QCExplorer interface
  // -----------------------------------------------------------------------

  /**
   * The engine's own legal move set, built under this game's ruleset, so the
   * explorer never offers a split or merge that apply() would refuse.
   */
  private legalMoves(): QCLegalMoveSet {
    if (!this._cachedLegalMoves) {
      this._cachedLegalMoves = this.engine.getView().legalMoves;
    }
    return this._cachedLegalMoves;
  }

  get view(): QCEngineView {
    const legalMoves = this.legalMoves();
    const gd = this.engine.getGameData();
    return viewWithPairs({
      gameData: gd,
      sideToMove: gd.board.ply % 2 === 0 ? "white" : "black",
      legalMoves,
      moveHistory: [],
      quantumEnabled: this.rules.quantumEnabled,
      rules: this.rules
    }, this.engine.getQuantum(), () => this.engine.getGameData());
  }

  evaluate(): QCPositionEval {
    const gd = this.engine.getGameData();
    let materialBalance = 0;
    for (let sq = 0; sq < 64; sq++) {
      const piece = gd.board.pieces[sq];
      const prob = gd.board.probabilities[sq];
      if (piece === "." || isEmptyProbability(prob)) continue;
      materialBalance += (PIECE_VALUES[piece] ?? 0) * prob;
    }
    const kingCapture = detectKingCapture(gd);
    const legalMoves = this.legalMoves();
    return {
      score: kingCapture === "white_win" ? 10000
           : kingCapture === "black_win" ? -10000
           : kingCapture === "draw" ? 0
           : materialBalance,
      materialBalance,
      isCheckmate: kingCapture !== null,
      isStalemate: kingCapture === null && legalMoves.count === 0
    };
  }

  /**
   * Collapse the current quantum state into `count` classical boards.
   * Each sample replays the position into a fresh simulation and measures
   * every superposed square in turn. Measuring one square collapses whatever
   * it is entangled with, so the boards follow the joint distribution (a split
   * piece lands on exactly one of its squares) rather than each square's own
   * odds. Every simulation is disposed before this returns.
   */
  sample(count: number): QCSample[] {
    const position = this.engine.getGameData().position;
    const samples: QCSample[] = [];
    for (let i = 0; i < count; i++) {
      const quantum = this.adapterFactory();
      try {
        const engine = replayEngine(quantum, this.rules, position);
        const pieces = [...engine.getGameData().board.pieces];
        for (let sq = 0; sq < pieces.length; sq++) {
          if (pieces[sq] === ".") continue;
          const p = quantum.getExistenceProbability(sq);
          const absent = isEmptyProbability(p) || (!isFullProbability(p) && quantum.measureSquare(sq) === 0);
          if (absent) pieces[sq] = ".";
        }
        samples.push({ pieces, weight: 1 / count });
      } finally {
        quantum.dispose();
      }
    }
    return samples;
  }

  fork(count: number = 2): QCExplorer[] {
    const forks: QCExplorer[] = [];
    for (let i = 0; i < count; i++) {
      const adapter = this.adapterFactory();
      const engine = replayEngine(adapter, this.rules, this.engine.getGameData().position);
      forks.push(new StackExplorer(engine, this.rules, this.adapterFactory, this.depth, () => adapter.dispose()));
    }
    return forks;
  }

  /**
   * Apply a move in-place. Every `success: true` result pushes exactly one
   * undo entry, so the caller pairs it with exactly one undo().
   * A `success: false` result changes nothing and must NOT be undone.
   *
   * Every move goes through the engine, which moves the board and the
   * simulation together. Updating the board here for "obviously classical"
   * moves would be quicker, but it desynchronises the two: the board looks
   * right until the next move reaches the engine, which re-reads the board
   * from a simulation that never saw the move.
   *
   * Moves that measure are applied like any other. The outcome is random
   * unless `options.forceMeasurement` picks a branch; either way the result
   * carries `measurementPassProbability`, the probability the move would
   * have gone through, so a search can weight both branches.
   */
  apply(
    choice: QCMoveChoice,
    options?: { forceMeasurement?: "pass" | "fail" }
  ): QCExplorerResult {
    const savedLegalMoves = this._cachedLegalMoves;
    this._cachedLegalMoves = null;

    // Read the pass probability off the pre-move state — once the move has
    // run, the superposition it describes is gone.
    const passProbability = exactPassProbability(this.engine.getGameData(), this.engine.getQuantum(), choice);

    if (options?.forceMeasurement) {
      this.engine.setForceMeasurement(options.forceMeasurement === "pass" ? "m1" : "m0");
    }

    const result = this.engine.executeMove(choice);

    if (options?.forceMeasurement) {
      this.engine.setForceMeasurement("random");
    }

    if (!result.success) {
      this._cachedLegalMoves = savedLegalMoves;
      return { success: false, explorer: this, measured: false };
    }

    this.undoStack.push({ cachedLegalMoves: savedLegalMoves });
    return {
      success: true,
      explorer: this,
      measured: result.moveRecord.wasMeasurement,
      measurementPassed: result.moveRecord.measurementPassed,
      ...(passProbability !== undefined ? { measurementPassProbability: passProbability } : {})
    };
  }

  undo(): void {
    const entry = this.undoStack.pop();
    if (!entry) return;
    this._cachedLegalMoves = entry.cachedLegalMoves;
    this.engine.undoMove();
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a StackExplorer with its own isolated QuantumSimulation.
 * The search engine replays the game history into the isolated sim,
 * then searches via do/undo. No shared state with the game engine.
 *
 * The returned explorer has a dispose() method — call it after
 * chooseMove returns to destroy the simulation.
 */
export function createStackExplorer(
  engine: QCEngine,
  _startingData: QChessGameData,
  adapterFactory: QuantumAdapterFactory
): QCExplorer {
  return buildStackExplorer(engine.getGameData().position, engine.getView().rules, adapterFactory);
}

function buildStackExplorer(
  position: QChessPosition,
  rules: RulesConfig,
  adapterFactory: QuantumAdapterFactory
): StackExplorer {
  const searchAdapter = adapterFactory();
  const searchEngine = replayEngine(searchAdapter, rules, position);
  return new StackExplorer(searchEngine, rules, adapterFactory, 0, () => searchAdapter.dispose());
}

/**
 * An engine on `quantum` at `position`, for search. The position is one the
 * game's own engine already played, so its history may hold moves out of
 * turn from a sandbox with turn order off; the replay takes them, and new
 * moves keep turn order.
 */
function replayEngine(quantum: QuantumChessAdapter, rules: RulesConfig, position: QChessPosition): QCEngine {
  const engine = new QCEngine(quantum, rules);
  engine.acceptHistoryOutOfTurn();
  engine.initializeFromPosition(position);
  return engine;
}

// ---------------------------------------------------------------------------
// LazyStackExplorer
// ---------------------------------------------------------------------------

/**
 * A StackExplorer built on first use. Building one replays the whole game
 * into a fresh simulation, and the match runner hands an explorer to every
 * AI on every turn; most AIs (the aqaqaq engine, worker and remote players)
 * never touch it, and the replay was charged to their clock anyway (D6).
 *
 * The position is copied when the wrapper is made, so it is the position
 * the player was asked about even if the game moves on before first use.
 * Results that name the inner explorer name this wrapper instead, so a
 * search's `result.explorer === explorer` check still pairs its undos.
 */
export class LazyStackExplorer implements QCExplorer {
  readonly depth = 0;
  private inner: StackExplorer | null = null;
  private disposed = false;

  constructor(
    private readonly position: QChessPosition,
    private readonly rules: RulesConfig,
    private readonly adapterFactory: QuantumAdapterFactory
  ) {}

  /** Whether anything has touched the explorer, so its replay has run. */
  get built(): boolean {
    return this.inner !== null;
  }

  private real(): StackExplorer {
    if (this.disposed) throw new Error("LazyStackExplorer used after dispose()");
    this.inner ??= buildStackExplorer(this.position, this.rules, this.adapterFactory);
    return this.inner;
  }

  get view(): QCEngineView {
    return this.real().view;
  }

  apply(choice: QCMoveChoice, options?: { forceMeasurement?: "pass" | "fail" }): QCExplorerResult {
    const inner = this.real();
    const result = inner.apply(choice, options);
    return result.explorer === inner ? { ...result, explorer: this } : result;
  }

  undo(): void {
    this.real().undo();
  }

  fork(count?: number): QCExplorer[] {
    return this.real().fork(count);
  }

  evaluate(): QCPositionEval {
    return this.real().evaluate();
  }

  sample(count: number): QCSample[] {
    return this.real().sample(count);
  }

  dispose(): void {
    this.disposed = true;
    this.inner?.dispose();
    this.inner = null;
  }
}

/**
 * An explorer at the engine's current position that replays nothing until
 * a player first uses it. `rules` is the game's rules (the view's).
 */
export function createLazyStackExplorer(
  engine: QCEngine,
  rules: RulesConfig,
  adapterFactory: QuantumAdapterFactory
): LazyStackExplorer {
  const p = engine.getGameData().position;
  const position: QChessPosition = {
    ...p,
    history: [...p.history],
    ...(p.setupMoves ? { setupMoves: [...p.setupMoves] } : {})
  };
  return new LazyStackExplorer(position, rules, adapterFactory);
}
