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
 * - A move that ends the game ends it here too, by the same rule the match
 *   applies (QCEngine.gameEndingAfterMove). A fifty-move or repetition
 *   ending is a chance node: the explorer gives its exact odds and does not
 *   draw the measurement, so search stays deterministic.
 * - The view's history is the game's, then the moves applied here, each
 *   measuring move with its pass probability.
 * - Dispose the simulation when the search is done.
 */

import {
  detectKingCapture,
  isEmptyProbability,
  isFullProbability,
  type GameEnding,
  type QChessGameData,
  type QChessPosition,
  type RulesConfig,
  rulesetTagValue,
} from "./core";
import type { QuantumChessAdapter } from "./quantum";
import { QCEngine } from "./engine";
import { isLegalChoice } from "./move-choice";
import { exactPassProbability } from "./outcome-odds";
import { viewWithPairs } from "./pairs";
import { QCRefusalError } from "./refusal";
import type {
  QCChance,
  QCExplorer,
  QCExplorerEnding,
  QCExplorerResult,
  QCForcedOutcome,
  QCEngineView,
  QCMoveChoice,
  QCMoveRecord,
  QCPositionEval,
  QCSample,
  QCLegalMoveSet
} from "./types";
import { legalMoveSet } from "./legal-moves";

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

/**
 * Exact chances of each result when the board is measured whole, as the
 * fifty-move and repetition rules end a game: a side wins when its king
 * survives and the other's doesn't, and otherwise it is a draw. A king is
 * one piece, so its squares are never occupied together and its chance of
 * surviving is the sum of theirs; both survive with the sum of the joint
 * occupancies of a white-king square and a black-king square.
 */
export function measuredEndingOdds(gameData: Readonly<QChessGameData>, quantum: QuantumChessAdapter): QCExplorerEnding["odds"] {
  const white: number[] = [];
  const black: number[] = [];
  const { pieces, probabilities } = gameData.board;
  for (let sq = 0; sq < 64; sq++) {
    if (isEmptyProbability(probabilities[sq])) continue;
    if (pieces[sq] === "K") white.push(sq);
    else if (pieces[sq] === "k") black.push(sq);
  }
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  const pWhite = clamp(white.reduce((a, sq) => a + probabilities[sq], 0));
  const pBlack = clamp(black.reduce((a, sq) => a + probabilities[sq], 0));
  let pBoth = 0;
  for (const w of white) {
    for (const b of black) {
      pBoth += isFullProbability(probabilities[w]) ? probabilities[b]
        : isFullProbability(probabilities[b]) ? probabilities[w]
        : quantum.jointProbabilities(w, b).p11;
    }
  }
  pBoth = clamp(Math.min(pBoth, pWhite, pBlack));
  const whiteWin = pWhite - pBoth;
  const blackWin = pBlack - pBoth;
  return { white_win: whiteWin, black_win: blackWin, draw: clamp(1 - whiteWin - blackWin) };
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
  /**
   * The records of the moves played before this explorer was made. The
   * game's own when the maker has them: a replay doesn't recompute a
   * measuring move's pass probability, and the game's records carry it.
   */
  private readonly earlier: readonly QCMoveRecord[];

  private undoStack: UndoEntry[] = [];
  private _cachedLegalMoves: QCLegalMoveSet | null = null;
  private _ending: QCExplorerEnding | null = null;

  constructor(
    engine: QCEngine,
    rules: RulesConfig,
    adapterFactory: QuantumAdapterFactory,
    gameHistory: readonly QCMoveRecord[] | null,
    dispose: () => void
  ) {
    this.engine = engine;
    this.rules = rules;
    this.adapterFactory = adapterFactory;
    const replayed = engine.getMoveHistory();
    this.earlier = gameHistory && gameHistory.length === replayed.length ? [...gameHistory] : [...replayed];
    this._dispose = dispose;
    // A position handed to search can already be over (the game's last move ended it).
    this._ending = this.endingNow(engine.getMoveHistory().at(-1)?.capturedPiece ?? ".");
  }

  get ending(): QCExplorerEnding | null {
    return this._ending;
  }

  private endingNow(capturedPiece: string): QCExplorerEnding | null {
    const e: GameEnding | null = this.engine.gameEndingAfterMove(capturedPiece);
    if (!e) return null;
    if (e.kind === "measure") {
      return { reason: e.rule, odds: measuredEndingOdds(this.engine.getGameData(), this.engine.getQuantum()) };
    }
    return {
      reason: e.reason,
      odds: { white_win: e.result === "white_win" ? 1 : 0, black_win: e.result === "black_win" ? 1 : 0, draw: e.result === "draw" ? 1 : 0 },
    };
  }

  /** Destroy the search simulation. Call after chooseMove returns. */
  dispose(): void {
    this._dispose();
  }

  /** The moves applied and not undone. One per `success: true` apply(). */
  get depth(): number {
    return this.undoStack.length;
  }

  /** The game's history up to here: the moves before the explorer was made, then the ones applied on it. */
  private history(): QCMoveRecord[] {
    return [...this.earlier, ...this.engine.getMoveHistory().slice(this.earlier.length)];
  }

  // -----------------------------------------------------------------------
  // QCExplorer interface
  // -----------------------------------------------------------------------

  /**
   * The engine's own legal move set, built under this game's ruleset, so the
   * explorer never offers a split or merge that apply() would refuse.
   */
  private legalMoves(): QCLegalMoveSet {
    if (this._ending) return legalMoveSet([], [], []);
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
      moveHistory: this.history(),
      ruleset: rulesetTagValue(this.rules),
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
    const ending = this._ending;
    if (ending) {
      return {
        score: 10000 * (ending.odds.white_win - ending.odds.black_win),
        materialBalance,
        ending
      };
    }
    const kingCapture = detectKingCapture(gd);
    return {
      score: kingCapture === "white_win" ? 10000
           : kingCapture === "black_win" ? -10000
           : kingCapture === "draw" ? 0
           : materialBalance,
      materialBalance,
      ending: null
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
    const forks: StackExplorer[] = [];
    const position = this.engine.getGameData().position;
    try {
      for (let i = 0; i < count; i++) {
        forks.push(buildStackExplorer(position, this.rules, this.adapterFactory, this.history()));
      }
    } catch (error) {
      // The caller never sees the forks already built, so nobody else can release them.
      for (const f of forks) f.dispose();
      throw error;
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
   * unless `options.outcome` picks a branch; either way the result
   * carries `measurementPassProbability`, the probability the move would
   * have gone through, so a search can weight both branches.
   *
   * A move is refused in the five cases QCEnv.step refuses one, and the
   * result's `refusal` names the case. An outcome the position can't give is
   * one of them: before 1.0 the explorer played the other outcome and said
   * the move succeeded, so a search scored a branch that can't happen.
   */
  apply(
    choice: QCMoveChoice,
    options?: { outcome?: QCForcedOutcome }
  ): QCExplorerResult {
    const refused = (refusal: NonNullable<QCExplorerResult["refusal"]>, passProbability?: number): QCExplorerResult => ({
      success: false,
      refusal,
      wasMeasurement: false,
      ...(passProbability !== undefined ? { measurementPassProbability: passProbability } : {}),
    });
    if (this._ending) return refused("game_over");
    const forced = options?.outcome;
    // The refusals come in QCEnv.step's order: an illegal move is refused as
    // illegal before its outcome is looked at. Without a fixed outcome the
    // engine's own legality check below is the only one needed, and a search
    // that applies moves without reading the legal list pays for no list.
    if (forced && (!isLegalChoice(choice, this.legalMoves()) || this.engine.rulesetRefusal(choice))) return refused("illegal_move");

    // Read the pass probability off the pre-move state — once the move has
    // run, the superposition it describes is gone.
    const passProbability = exactPassProbability(this.engine.getGameData(), this.engine.getQuantum(), choice);

    if (forced) {
      if (passProbability === undefined) return refused("no_measurement");
      if (forced === "m1" ? passProbability === 0 : passProbability === 1) return refused("impossible_outcome", passProbability);
    }

    const savedLegalMoves = this._cachedLegalMoves;
    this._cachedLegalMoves = null;
    if (forced) this.engine.setForceMeasurement(forced, { refuseImpossible: true });
    let result;
    try {
      result = this.engine.executeMove(choice);
    } finally {
      if (forced) this.engine.setForceMeasurement("random");
    }

    if (!result.success) {
      this._cachedLegalMoves = savedLegalMoves;
      const refusal = result.refusal === "size_limit" || result.refusal === "impossible_outcome" ? result.refusal : "illegal_move";
      return refused(refusal, refusal === "illegal_move" ? undefined : passProbability);
    }

    // The history's record carries the probability, as a match's does.
    if (result.moveRecord.wasMeasurement && passProbability !== undefined) {
      result.moveRecord.measurementPassProbability = passProbability;
    }
    this.undoStack.push({ cachedLegalMoves: savedLegalMoves });
    this._ending = this.endingNow(result.moveRecord.capturedPiece ?? ".");
    return {
      success: true,
      wasMeasurement: result.moveRecord.wasMeasurement,
      measurementPassed: result.moveRecord.measurementPassed,
      ...(passProbability !== undefined ? { measurementPassProbability: passProbability } : {}),
      ...(this._ending ? { ending: this._ending } : {})
    };
  }

  /**
   * The move's pass probability now, as QCEnv.chance gives it, or null when
   * the move doesn't measure. Refused as QCEnv.chance is, with a thrown
   * QCRefusalError: game_over once the game has ended here, illegal_move for
   * a move that isn't legal under the ruleset. Nothing changes either way.
   */
  chance(choice: QCMoveChoice): QCChance | null {
    if (this._ending) throw new QCRefusalError("game_over", "explorer.chance: the game is over here");
    if (!isLegalChoice(choice, this.legalMoves()) || this.engine.rulesetRefusal(choice)) {
      throw new QCRefusalError("illegal_move", `explorer.chance: ${JSON.stringify(choice)} is not a legal move`);
    }
    const pass = exactPassProbability(this.engine.getGameData(), this.engine.getQuantum(), choice);
    return pass === undefined ? null : { pass };
  }

  undo(): boolean {
    const entry = this.undoStack.at(-1);
    if (!entry) return false;
    // The engine first: if its undo throws, this stack still matches it.
    this.engine.undoMove();
    this.undoStack.pop();
    this._cachedLegalMoves = entry.cachedLegalMoves;
    // A move is applied only while the game goes on, so the position before it had no ending.
    this._ending = null;
    return true;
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
  adapterFactory: QuantumAdapterFactory
): QCExplorer {
  return buildStackExplorer(engine.getGameData().position, engine.getView().rules, adapterFactory, engine.getMoveHistory());
}

function buildStackExplorer(
  position: QChessPosition,
  rules: RulesConfig,
  adapterFactory: QuantumAdapterFactory,
  gameHistory: readonly QCMoveRecord[] | null = null
): StackExplorer {
  const searchAdapter = adapterFactory();
  let searchEngine: QCEngine;
  try {
    searchEngine = replayEngine(searchAdapter, rules, position);
  } catch (error) {
    // No explorer exists to own the simulation, so it is released here.
    searchAdapter.dispose();
    throw error;
  }
  return new StackExplorer(searchEngine, rules, adapterFactory, gameHistory, () => searchAdapter.dispose());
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
 */
export class LazyStackExplorer implements QCExplorer {
  private inner: StackExplorer | null = null;
  private disposed = false;

  constructor(
    private readonly position: QChessPosition,
    private readonly rules: RulesConfig,
    private readonly adapterFactory: QuantumAdapterFactory,
    private readonly gameHistory: readonly QCMoveRecord[] | null = null
  ) {}

  /** The moves applied and not undone: none until something has used the explorer. */
  get depth(): number {
    return this.inner?.depth ?? 0;
  }

  /** Whether anything has touched the explorer, so its replay has run. */
  get built(): boolean {
    return this.inner !== null;
  }

  private real(): StackExplorer {
    if (this.disposed) throw new Error("LazyStackExplorer used after dispose()");
    this.inner ??= buildStackExplorer(this.position, this.rules, this.adapterFactory, this.gameHistory);
    return this.inner;
  }

  get view(): QCEngineView {
    return this.real().view;
  }

  get ending(): QCExplorerEnding | null {
    return this.real().ending;
  }

  apply(choice: QCMoveChoice, options?: { outcome?: QCForcedOutcome }): QCExplorerResult {
    return this.real().apply(choice, options);
  }

  chance(choice: QCMoveChoice): QCChance | null {
    return this.real().chance(choice);
  }

  undo(): boolean {
    return this.real().undo();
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
  // The records are copied with the position: the game moves on, and the
  // explorer stays at the position the player was asked about.
  return new LazyStackExplorer(position, rules, adapterFactory, [...engine.getMoveHistory()]);
}
