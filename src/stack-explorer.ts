/**
 * The explorer: a scratch copy of a game on its own simulation, for a
 * search's lookahead and for whole episodes.
 *
 * Each explorer gets its OWN engine + adapter + QuantumSimulation, with no
 * shared state with the game or other players.
 *
 * - Every move goes through engine.executeMove + undoMove, so the board and
 *   the simulation always move together.
 * - Undo restores the quantum state exactly, including across measurements
 *   (see QCEngine.undoMove), so both branches of a measurement are searched
 *   from the same position.
 * - A move that ends the game ends it here too, by the same rule the match
 *   applies (QCEngine.gameEndingAfterMove). A fifty-move or repetition
 *   ending is a chance node: the explorer gives its exact odds, and draws
 *   its measurement only when apply is asked to (an episode), so a search
 *   stays deterministic.
 * - The view's history is the game's, then the moves applied here, each
 *   measuring move with its pass probability.
 * - Dispose the simulation when the search is done.
 */

import {
  CLASSICAL_START_FEN,
  QC_RULES_VERSION,
  detectKingCapture,
  isEmptyProbability,
  isFullProbability,
  isSuperposed,
  MoveType,
  MoveVariant,
  parseMoveString,
  parsePgn,
  parsePositionString,
  pgnPosition,
  pgnRuleset,
  positionPly,
  rulesFromRulesetSwitches,
  rulesetTagValue,
  type EndingMeasurement,
  type GameEnding,
  type QChessGameData,
  type QChessMove,
  type QChessPosition,
  type RulesConfig,
} from "./core";
import type { QuantumChessAdapter } from "./quantum";
import { QCEngine, ReplayRefusedError } from "./engine";
import { checkMaxPly } from "./max-ply";
import { isLegalChoice, moveStringToChoice } from "./move-choice";
import { exactPassProbability } from "./outcome-odds";
import { viewWithPairs } from "./pairs";
import { gameRecordPgn, pgnResultOf, type MatchRecordOptions } from "./record";
import { recordProblem } from "./record-check";
import { QCRefusalError, isRecordedEndingRefusal } from "./refusal";
import { decodeAction, encodeAction, encodeObservation, legalActionIndices } from "./research/encoding";
import { startFenReads } from "./start-fen";
import type {
  QCApplyOptions,
  QCChanceResult,
  QCExplorer,
  QCExplorerEnding,
  QCExplorerResult,
  QCForcedOutcome,
  QCEngineView,
  QCMoveChoice,
  QCMoveRecord,
  QCMoveRefusal,
  QCPositionEval,
  QCSample,
  QCLegalMove
} from "./types";
import { NO_LEGAL_MOVES } from "./legal-moves";

export type QuantumAdapterFactory = () => QuantumChessAdapter;

const PIECE_VALUES: Record<string, number> = {
  P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0,
  p: -1, n: -3, b: -3, r: -5, q: -9, k: 0
};

// The simulator copies the whole quantum state into each undo frame, every
// entangled group on the board, and every simulation in a process shares
// one 256 MB heap. The move size limit counts a group's basis states, not
// its memory: each basis state holds a value per qudit, and while frames
// are held a group keeps the qudits its moves used. Late in a long game one
// group of 45,000 basis states over 84 qudits costs about 50 MB a copy.
// Holding 64 frames, random games past ply 250 ran the heap out part way
// through a move (test/long-run-memory.test.ts), and 15 frames of that
// group did too (2026-11-18).
//
// So the explorer weighs the state it is about to copy: per group, its
// basis states times its qudits, about 13 bytes each. It closes every frame
// before a move (which costs nothing then) once it holds FRAME_CAP, or once
// the frames held, each taken as heavy as the heaviest weighed among them,
// would pass FRAME_BUDGET. A state that heavy on its own keeps one frame,
// the one its move needs. Weighing costs a few microseconds, so it is done
// after a move that touched a group of BIG_MOVE basis states or more, after
// every move while the last weight was past FRAME_BUDGET / FRAME_CAP (below
// that even FRAME_CAP frames fit), and every WEIGH_EVERY frames otherwise.
// A search shallower than WEIGH_EVERY moves in a light position weighs once.
// These are measured margins, not bounds: the explorer can't see a frame's
// bytes, and two separate groups of the same size and qudits count once.
//
// Undo past closed frames rebuilds the game from its record, playing the
// last REBUILD_FRAMES moves again with frames, under the same budget, so
// that a search at the game's tip doesn't rebuild again at once.
export const FRAME_CAP = 64;
/** Qudit-basis-states, about 50 MB. */
export const FRAME_BUDGET = 4_000_000;
export const REBUILD_FRAMES = 16;
const WEIGH_EVERY = 8;
const BIG_MOVE = 256;

const SELF_JUMP: QChessMove = {
  type: MoveType.Jump, variant: MoveVariant.Basic, square1: 0, square2: 0, square3: -1,
  doesMeasurement: false, measurementOutcome: 0, promotionPiece: 0,
};

/** The weight of the state's copy in a frame: per entangled group, its basis states times its qudits. */
function stateWeight(gameData: QChessGameData, quantum: QuantumChessAdapter): number {
  const probs = gameData.board.probabilities;
  const groups = new Set<number>();
  let weight = 0;
  for (let sq = 0; sq < 64; sq++) {
    if (!isSuperposed(probs[sq] ?? 0)) continue;
    // A jump from a square to itself touches that square's group alone.
    const size = quantum.stateSizeBound({ ...SELF_JUMP, square1: sq, square2: sq });
    const qudits = quantum.componentQudits(sq);
    // The squares of one group all read its size and qudits.
    const key = size * 4096 + qudits;
    if (groups.has(key)) continue;
    groups.add(key);
    weight += size * qudits;
  }
  return weight;
}

// ---------------------------------------------------------------------------
// Undo entry
// ---------------------------------------------------------------------------

/**
 * The engine owns both halves of a move's undo (board state and quantum
 * state), so an entry only has to carry what the engine doesn't: the
 * legal-move cache this explorer threw away when the move was applied, and
 * the frame of an ending's measurement drawn after it.
 */
interface UndoEntry {
  cachedLegalMoves: readonly QCLegalMove[] | null;
  endingFrame?: unknown;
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

/** A decided ending's entry: the result with certainty. */
function decidedEnding(reason: QCExplorerEnding["reason"], result: NonNullable<QCExplorerEnding["result"]>): QCExplorerEnding {
  return {
    reason,
    odds: { white_win: result === "white_win" ? 1 : 0, black_win: result === "black_win" ? 1 : 0, draw: result === "draw" ? 1 : 0 },
    result,
  };
}

/** How `engine`'s game ends after a move that took `capturedPiece`, with no measurement drawn. */
function endingOf(engine: QCEngine, capturedPiece: string): QCExplorerEnding | null {
  const e: GameEnding | null = engine.gameEndingAfterMove(capturedPiece);
  if (!e) return null;
  if (e.kind === "measure") return { reason: e.rule, odds: measuredEndingOdds(engine.getGameData(), engine.getQuantum()) };
  return decidedEnding(e.reason, e.result);
}

/**
 * The ending outcomes to measure `ending` with: `given` when the caller
 * gave them, and the empty list when the ending measures no square because
 * nothing is in superposition, so the kings on the board decide it, as a
 * record of it has no QCEnding (Quantum Chess PGN, Sec. 2). Otherwise
 * undefined: the ending keeps its odds and no result.
 */
function endingOutcomes<T>(engine: QCEngine, ending: QCExplorerEnding | null, given: T | undefined): T | readonly EndingMeasurement[] | undefined {
  if (given !== undefined || !ending || ending.result !== undefined) return given;
  return engine.getGameData().board.probabilities.some(isSuperposed) ? undefined : [];
}

// chance()'s replies that carry no number, made once: a search asks for
// every move's chance, and most moves measure nothing.
const CHANCE_NO_MEASUREMENT: QCChanceResult = Object.freeze({ success: true });
const CHANCE_GAME_OVER: QCChanceResult = Object.freeze({ success: false, refusal: "game_over" });
const CHANCE_ILLEGAL: QCChanceResult = Object.freeze({ success: false, refusal: "illegal_move" });

// ---------------------------------------------------------------------------
// Building a position
// ---------------------------------------------------------------------------

interface Built {
  quantum: QuantumChessAdapter;
  engine: QCEngine;
  ending: QCExplorerEnding | null;
}

/**
 * Where a position comes from. A game's own position ("game") is one an
 * engine already played: its history may hold moves out of turn from a
 * sandbox with turn order off, and the replay takes them. A caller's
 * position ("caller") is checked as the rules check a record, and one that
 * doesn't read or doesn't replay is refused with bad_start.
 */
type PositionSource = "game" | "caller";

/**
 * A fresh simulation and engine at `position`, with the ending standing
 * there. A recorded ending measurement is applied after the history, so the
 * ending keeps the rule that made it (a repetition stays a repetition even
 * when the measurement then removes a king), and its odds are read before
 * it. On a refusal the new simulation is disposed and the error thrown.
 */
function buildPosition(position: QChessPosition, rules: RulesConfig, quantumFactory: QuantumAdapterFactory, source: PositionSource): Built {
  if (source === "caller" && !startFenReads(position.startingFen)) {
    throw new QCRefusalError("bad_start", `could not read the start position's FEN "${position.startingFen}"`);
  }
  const quantum = quantumFactory();
  try {
    const engine = new QCEngine(quantum, rules);
    // A game's own position replays as played: its moves were checked when
    // they were played, so a rules version it carries asks for nothing more.
    const { endingMeasurement, rulesVersion: _checked, ...moves } = position;
    if (source === "game") {
      engine.acceptHistoryOutOfTurn();
      engine.initializeFromPosition(moves);
    } else {
      try {
        engine.initializeFromPosition({ ...moves, rulesVersion: QC_RULES_VERSION });
      } catch (e) {
        if (e instanceof ReplayRefusedError) throw new QCRefusalError("bad_start", `the start position doesn't replay: ${e.message}`);
        throw e;
      }
      // Checked once, the start is a position the engine has played, as a
      // game's is: its fork, a rebuild or a sample replays it as played, and
      // the view shows it in the one shape every explorer's position has.
      delete engine.getGameData().position.rulesVersion;
    }
    let ending = endingOf(engine, engine.getMoveHistory().at(-1)?.capturedPiece ?? ".");
    const outcomes = endingOutcomes(engine, ending, endingMeasurement);
    if (outcomes) {
      if (ending?.result !== undefined || !ending) {
        throw new QCRefusalError("bad_start", "the position has an ending measurement, but its moves reach no ending by measurement");
      }
      try {
        ending = { ...ending, result: engine.measureForEnding(outcomes) };
      } catch (e) {
        if (isRecordedEndingRefusal(e)) throw new QCRefusalError("bad_start", `the start's ending measurement doesn't fit its position: ${e.message}`);
        throw e;
      }
    }
    return { quantum, engine, ending };
  } catch (e) {
    quantum.dispose();
    throw e;
  }
}

// ---------------------------------------------------------------------------
// StackExplorer
// ---------------------------------------------------------------------------

export class StackExplorer implements QCExplorer {
  private engine: QCEngine;
  private quantum: QuantumChessAdapter;
  private readonly rules: RulesConfig;
  private readonly adapterFactory: QuantumAdapterFactory;
  /** The ply limit, a ply from the starting FEN: the game is truncated once the position's ply reaches it. */
  private readonly maxPly: number;
  /**
   * The records of the moves played before this explorer was made. The
   * game's own when the maker has them: a replay doesn't recompute a
   * measuring move's pass probability, and the game's records carry it.
   */
  private readonly earlier: readonly QCMoveRecord[];

  private undoStack: UndoEntry[] = [];
  /** The weight of the state the next frame copies, as last weighed; null before the first weighing. */
  private weight: number | null = null;
  /** The heaviest weight among the frames held; 0 when none is. */
  private heaviestFrame = 0;
  private _cachedLegalMoves: readonly QCLegalMove[] | null = null;
  private _ending: QCExplorerEnding | null;
  private disposed = false;

  constructor(
    built: Built,
    rules: RulesConfig,
    adapterFactory: QuantumAdapterFactory,
    gameHistory: readonly QCMoveRecord[] | null,
    maxPly: number = Number.POSITIVE_INFINITY
  ) {
    this.engine = built.engine;
    this.quantum = built.quantum;
    this.rules = rules;
    this.adapterFactory = adapterFactory;
    this.maxPly = maxPly;
    const replayed = this.engine.getMoveHistory();
    this.earlier = gameHistory && gameHistory.length === replayed.length ? [...gameHistory] : [...replayed];
    // A position handed to search can already be over (the game's last move ended it).
    this._ending = built.ending;
  }

  get ending(): QCExplorerEnding | null {
    return this._ending;
  }

  get truncated(): boolean {
    return this._ending === null && this.ply >= this.maxPly;
  }

  /** Destroy the simulation. Call after chooseMove returns. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.quantum.dispose();
  }

  /** The position's ply from the starting FEN: the board's, read without building anything. */
  get ply(): number {
    return this.engine.getGameData().board.ply;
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
  private legalMoves(): readonly QCLegalMove[] {
    if (this._ending || this.truncated) return NO_LEGAL_MOVES;
    return this.movesHere();
  }

  /** The legal moves while the game goes on, built once per position. */
  private movesHere(): readonly QCLegalMove[] {
    return (this._cachedLegalMoves ??= this.engine.getView().legalMoves);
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

  legalActions(): Int32Array {
    return legalActionIndices(this.legalMoves());
  }

  observe(out?: Float32Array): Float32Array {
    return encodeObservation(this.engine.getGameData(), out);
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
      const { quantum, engine } = buildPosition(position, this.rules, this.adapterFactory, "game");
      try {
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

  fork(): QCExplorer {
    return buildStackExplorer(
      this.engine.getGameData().position, this.rules, this.adapterFactory, "game", this.history(), this.maxPly
    );
  }

  /** The move as a move object, or null when an action index names no move. */
  private choiceOf(move: QCMoveChoice | number): QCMoveChoice | null {
    if (typeof move !== "number") return move;
    try {
      return decodeAction(move);
    } catch {
      // An index outside the action space, or one of the promotion block's unused indices, names no move.
      return null;
    }
  }

  /** Whether the ruleset allows the move and it is in the legal set. Its callers have refused a game that is over. */
  private isLegal(choice: QCMoveChoice): boolean {
    return isLegalChoice(choice, this.movesHere()) && !this.engine.rulesetRefusal(choice);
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
   * The refusals, in the order they are checked: the game is over or the
   * ply limit reached (game_over); the move isn't legal under the ruleset,
   * a rider the ruleset forbids included (illegal_move); an outcome was
   * given for a move that doesn't measure (no_measurement); the outcome
   * given can't happen (impossible_outcome); the move size limit refuses the
   * move (size_limit). Then, once the move is played, an ending list given
   * for a move that doesn't end the game by measurement (no_measurement), or
   * one the ending can't give (impossible_outcome); that refusal takes the
   * move back. Ending numbers that can't draw the ending throw a RangeError
   * (EndingNumbersError) instead, and nothing is played.
   */
  apply(move: QCMoveChoice | number, options?: QCApplyOptions): QCExplorerResult {
    if (this._ending || this.truncated) return refused("game_over");
    const choice = this.choiceOf(move);
    if (!choice) return refused("illegal_move");
    const forced = options?.outcome;
    // An illegal move is refused as illegal before its outcome is looked at.
    // Without a fixed outcome the engine's own legality check below is the
    // only one needed, and a search that applies moves without reading the
    // legal list pays for no list.
    if (forced && !this.isLegal(choice)) return refused("illegal_move");

    // Read the pass probability off the pre-move state — once the move has
    // run, the superposition it describes is gone.
    const passProbability = exactPassProbability(this.engine.getGameData(), this.engine.getQuantum(), choice);

    if (forced) {
      if (passProbability === undefined) return refused("no_measurement");
      if (forced === "m1" ? passProbability === 0 : passProbability === 1) return refused("impossible_outcome", passProbability);
    }

    this.makeRoomForFrame(this.engine, this.quantum);
    const savedLegalMoves = this._cachedLegalMoves;
    this._cachedLegalMoves = null;
    const result = this.execute(choice, forced);

    if (!result.success) {
      this._cachedLegalMoves = savedLegalMoves;
      const refusal = result.refusal === "size_limit" || result.refusal === "impossible_outcome" ? result.refusal : "illegal_move";
      return refused(refusal, refusal === "illegal_move" ? undefined : passProbability);
    }

    this.weighAfterMove(this.engine, this.quantum);
    // The history's record carries the probability, as a match's does.
    const record = result.moveRecord;
    if (record.wasMeasurement && passProbability !== undefined) record.measurementPassProbability = passProbability;

    let ending = endingOf(this.engine, record.capturedPiece ?? ".");
    const given = endingOutcomes(this.engine, ending, options?.endingMeasurement);
    let endingFrame: unknown;
    if (given !== undefined && ending && ending.result === undefined) {
      try {
        endingFrame = this.quantum.pushFrame();
        // Numbers that can't draw the ending throw here, before a square is
        // measured; the move comes off below. On a move that ends nothing
        // they are never read.
        ending = { ...ending, result: this.engine.measureForEnding(given === "random" ? undefined : given) };
      } catch (e) {
        // Nothing will hold this frame, so it comes off here, and the move with it.
        if (endingFrame !== undefined) this.quantum.rollbackFrame(endingFrame);
        this.takeBack(savedLegalMoves);
        if (isRecordedEndingRefusal(e)) return refused("impossible_outcome", passProbability);
        throw e;
      }
    } else if (Array.isArray(given)) {
      this.takeBack(savedLegalMoves);
      return refused("no_measurement", passProbability);
    }

    this.undoStack.push(endingFrame === undefined ? { cachedLegalMoves: savedLegalMoves } : { cachedLegalMoves: savedLegalMoves, endingFrame });
    this._ending = ending;
    return {
      success: true,
      moveString: record.moveString,
      wasMeasurement: record.wasMeasurement,
      measurementPassed: record.measurementPassed,
      ...(passProbability !== undefined ? { measurementPassProbability: passProbability } : {}),
      ...(ending ? { ending } : {})
    };
  }

  /** The engine plays the choice, its measurement fixed to `forced` when given. */
  private execute(choice: QCMoveChoice, forced: QCForcedOutcome | undefined) {
    if (!forced) return this.engine.executeMove(choice);
    this.engine.setForceMeasurement(forced, { refuseImpossible: true });
    try {
      return this.engine.executeMove(choice);
    } finally {
      this.engine.setForceMeasurement("random");
    }
  }

  /** Undo a move apply played and then refused, so nothing changed. */
  private takeBack(savedLegalMoves: readonly QCLegalMove[] | null): void {
    this.engine.undoMove();
    this._cachedLegalMoves = savedLegalMoves;
  }

  /**
   * The move's pass probability now, without playing it. Refused, as apply
   * is, with game_over once the game has ended here or the ply limit is
   * reached, and illegal_move for a move that isn't legal under the ruleset.
   */
  chance(move: QCMoveChoice | number): QCChanceResult {
    if (this._ending || this.truncated) return CHANCE_GAME_OVER;
    const choice = this.choiceOf(move);
    if (!choice || !this.isLegal(choice)) return CHANCE_ILLEGAL;
    const pass = exactPassProbability(this.engine.getGameData(), this.engine.getQuantum(), choice);
    return pass === undefined ? CHANCE_NO_MEASUREMENT : { success: true, measurementPassProbability: pass };
  }

  undo(): boolean {
    const entry = this.undoStack.at(-1);
    if (!entry) return false;
    if (this.engine.undoDepth === 0) {
      // The move's frame was closed: rebuild without it.
      this.rebuild(this.engine.getMoveHistory().length - 1);
    } else {
      // The ending's measurement ran after the move, so its frame comes off
      // first. Rolling back the move's own frame would discard it too; this
      // closes the frame it pushed, so none is left unmatched.
      if (entry.endingFrame !== undefined) this.quantum.rollbackFrame(entry.endingFrame);
      // The engine before this stack: if its undo throws, the stack still matches it.
      this.engine.undoMove();
    }
    this.undoStack.pop();
    // The position undo returns to was copied into a frame no heavier than the heaviest held.
    this.weight = Math.max(this.weight ?? 0, this.heaviestFrame);
    if (this.engine.undoDepth === 0) this.heaviestFrame = 0;
    this._cachedLegalMoves = entry.cachedLegalMoves;
    // A move is applied only while the game goes on, so the position before it had no ending.
    this._ending = null;
    return true;
  }

  /** Close every frame before a move whose frame would pass FRAME_CAP or FRAME_BUDGET. */
  private makeRoomForFrame(engine: QCEngine, quantum: QuantumChessAdapter): void {
    const depth = engine.undoDepth;
    this.weight ??= stateWeight(engine.getGameData(), quantum);
    const heaviest = Math.max(this.heaviestFrame, this.weight);
    if (depth < FRAME_CAP && (depth + 1) * heaviest <= FRAME_BUDGET) {
      this.heaviestFrame = heaviest;
      return;
    }
    engine.commitUndoStack();
    this.heaviestFrame = this.weight;
  }

  /** Weigh the position a move left, when the move or the last weight says it may have grown. */
  private weighAfterMove(engine: QCEngine, quantum: QuantumChessAdapter): void {
    if (engine.lastMoveSizeBound >= BIG_MOVE || (this.weight ?? 0) * FRAME_CAP > FRAME_BUDGET || engine.undoDepth % WEIGH_EVERY === 0) {
      this.weight = stateWeight(engine.getGameData(), quantum);
    }
  }

  /**
   * Put the game back at its first `length` moves on a fresh simulation:
   * the history's moves with their outcomes replayed, then the last few
   * played again with frames, so undo can take them back. Each move keeps
   * the record its apply made, the pass probability it read included. The game up to `length`
   * didn't end, so no ending is measured. On a failure the explorer is as
   * it was.
   */
  private rebuild(length: number): void {
    const records = this.engine.getMoveHistory().slice(0, length);
    const framed = Math.min(REBUILD_FRAMES, length - this.earlier.length);
    const { endingMeasurement: _ended, history, ...start } = this.engine.getGameData().position;
    const built = buildPosition({ ...start, history: history.slice(0, length - framed) }, this.rules, this.adapterFactory, "game");
    const weighed = { weight: this.weight, heaviestFrame: this.heaviestFrame };
    this.weight = null;
    this.heaviestFrame = 0;
    try {
      for (let i = length - framed; i < length; i++) {
        const record = records[i]!;
        this.makeRoomForFrame(built.engine, built.quantum);
        const outcome = record.wasMeasurement ? (record.measurementPassed ? "m1" : "m0") : undefined;
        if (outcome) built.engine.setForceMeasurement(outcome, { refuseImpossible: true });
        let replayed;
        try {
          replayed = built.engine.executeMove(moveStringToChoice(record.moveString)!);
        } finally {
          if (outcome) built.engine.setForceMeasurement("random");
        }
        if (!replayed.success) throw new Error(`explorer.undo: replaying ${record.moveString} to rebuild the game failed: ${replayed.error ?? "refused"}`);
        this.weighAfterMove(built.engine, built.quantum);
      }
      const rebuilt = built.engine.getMoveHistory();
      // A replay's records lack what only playing the move fills in.
      records.forEach((r, i) => Object.assign(rebuilt[i]!, r));
    } catch (e) {
      built.quantum.dispose();
      Object.assign(this, weighed);
      throw e;
    }
    this.quantum.dispose();
    this.quantum = built.quantum;
    this.engine = built.engine;
  }

  /**
   * The game's PGN record. A game that ended by measurement without the
   * measurement drawn has no record: the format requires its outcomes, so
   * that is refused with no_measurement.
   */
  record(players: { white?: string; black?: string } = {}, options: MatchRecordOptions = {}): string {
    const position = this.engine.getGameData().position;
    const result = this._ending?.result;
    if (this._ending && result === undefined) {
      throw new QCRefusalError(
        "no_measurement",
        `the game ended by ${this._ending.reason === "fifty_move" ? "the fifty-move rule" : "repetition"} and its measurement wasn't drawn; apply its last move with endingMeasurement to record it`,
      );
    }
    return gameRecordPgn(
      {
        white: players.white ?? "White",
        black: players.black ?? "Black",
        rules: this.rules,
        start: { startingFen: position.startingFen, ...(position.setupMoves ? { setupMoves: position.setupMoves } : {}) },
        moves: this.history(),
        result: result ? pgnResultOf(result, this._ending!.reason) : "*",
        ...(position.endingMeasurement ? { endingMeasurement: position.endingMeasurement } : {}),
      },
      options,
    );
  }
}

function refused(refusal: QCMoveRefusal, passProbability?: number): QCExplorerResult {
  return {
    success: false,
    refusal,
    wasMeasurement: false,
    ...(passProbability !== undefined ? { measurementPassProbability: passProbability } : {}),
  };
}

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

/**
 * An explorer at the engine's current position, on its own simulation. The
 * explorer replays the game history into it, then searches via do/undo.
 * Dispose it after chooseMove returns to destroy the simulation.
 */
export function createStackExplorer(
  engine: QCEngine,
  adapterFactory: QuantumAdapterFactory
): QCExplorer {
  return buildStackExplorer(engine.getGameData().position, engine.getView().rules, adapterFactory, "game", engine.getMoveHistory());
}

function buildStackExplorer(
  position: QChessPosition,
  rules: RulesConfig,
  adapterFactory: QuantumAdapterFactory,
  source: PositionSource,
  gameHistory: readonly QCMoveRecord[] | null = null,
  maxPly?: number
): StackExplorer {
  return new StackExplorer(buildPosition(position, rules, adapterFactory, source), rules, adapterFactory, gameHistory, maxPly);
}

/** A position as a QChessPosition, or a position string (a FEN alone is one). */
export type PositionInput = string | QChessPosition;

/**
 * A position string is read as the rules write one, and a FEN alone as the
 * classical position it describes, with no moves. That is never a quantum
 * position: a FEN can't say a piece is partly there, and a quantum start is
 * written as a position string with its setup moves.
 */
export function readPosition(input: PositionInput | undefined): QChessPosition {
  if (input === undefined) return { startingFen: CLASSICAL_START_FEN, history: [] };
  if (typeof input !== "string") return input;
  const parsed = parsePositionString(input);
  if (parsed) return parsed;
  throw new QCRefusalError(
    "bad_start",
    `could not read the position "${input}"; expected a FEN or "position fen <fen> [setup ...] [moves ...]"`,
  );
}

/**
 * An explorer at a caller's position under `rules`. A position that doesn't
 * read, or whose moves don't replay under the rules (a history that plays on
 * past an ending included), throws the QCRefusalError "bad_start".
 */
export function createExplorerAt(
  position: PositionInput | undefined,
  rules: RulesConfig,
  adapterFactory: QuantumAdapterFactory,
  maxPly?: number
): QCExplorer {
  checkMaxPly(maxPly, "createPositionExplorer");
  return buildStackExplorer(readPosition(position), rules, adapterFactory, "caller", null, maxPly);
}

/** One move of a record, as readRecord gives it. */
export interface QCRecordMove {
  choice: QCMoveChoice;
  /** Its action index, or null for a move with a rider, which the index doesn't hold. */
  action: number | null;
  /** The recorded outcome of a move that measured. */
  outcome?: QCForcedOutcome;
}

/** A record read by readRecord. */
export interface QCRecord {
  /** An explorer at the record's start (its FEN and setup moves), under its ruleset. */
  explorer: QCExplorer;
  /** The record's game moves, in order. */
  moves: QCRecordMove[];
  /** The outcomes its QCEnding tag gives, or null when it has none. */
  endingMeasurement: EndingMeasurement[] | null;
}

/**
 * Read a PGN record on simulations `quantumFactory` makes: an explorer at
 * its start, under its ruleset, with its moves and its ending measurement,
 * so that applying each move with its outcome, and the last with its
 * endingMeasurement, plays the recorded game. A record that isn't valid by the PGN
 * format's rule throws the QCRefusalError "bad_start". The check uses one
 * simulation and the explorer another.
 */
export function readRecordOn(pgn: string, quantumFactory: QuantumAdapterFactory, maxPly?: number): QCRecord {
  checkMaxPly(maxPly, "readRecord");
  const checking = quantumFactory();
  let problem: string | null;
  try {
    problem = recordProblem(pgn, checking);
  } finally {
    checking.dispose();
  }
  if (problem !== null) throw new QCRefusalError("bad_start", `the record isn't valid: ${problem}`);
  // A valid record parses, has a position and names its ruleset.
  const game = parsePgn(pgn)!;
  const position = pgnPosition(game)!;
  const rules = rulesFromRulesetSwitches(pgnRuleset(game)!);
  const moves = position.history.map((text): QCRecordMove => {
    const parsed = parseMoveString(text)!;
    const choice = moveStringToChoice(text)!;
    let action: number | null;
    try {
      action = encodeAction(choice);
    } catch {
      action = null;
    }
    return {
      choice,
      action,
      ...(parsed.doesMeasurement ? { outcome: parsed.measurementOutcome === 1 ? "m1" as const : "m0" as const } : {}),
    };
  });
  const start = { startingFen: position.startingFen, ...(position.setupMoves ? { setupMoves: position.setupMoves } : {}), history: [] };
  const explorer = buildStackExplorer(start, rules, quantumFactory, "caller", null, maxPly);
  return { explorer, moves, endingMeasurement: position.endingMeasurement ? [...position.endingMeasurement] : null };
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
    private readonly gameHistory: readonly QCMoveRecord[] | null = null,
    /** The position's ply, which the wrapper gives without building the explorer. */
    private readonly startPly: number = positionPly(position)
  ) {}

  /** The position's ply from the starting FEN; unbuilt, the position the wrapper was made at. */
  get ply(): number {
    return this.inner?.ply ?? this.startPly;
  }

  /** Whether anything has touched the explorer, so its replay has run. */
  get built(): boolean {
    return this.inner !== null;
  }

  private real(): StackExplorer {
    if (this.disposed) throw new Error("LazyStackExplorer used after dispose()");
    this.inner ??= buildStackExplorer(this.position, this.rules, this.adapterFactory, "game", this.gameHistory);
    return this.inner;
  }

  get view(): QCEngineView {
    return this.real().view;
  }

  get ending(): QCExplorerEnding | null {
    return this.real().ending;
  }

  get truncated(): boolean {
    return this.real().truncated;
  }

  apply(move: QCMoveChoice | number, options?: QCApplyOptions): QCExplorerResult {
    return this.real().apply(move, options);
  }

  chance(move: QCMoveChoice | number): QCChanceResult {
    return this.real().chance(move);
  }

  undo(): boolean {
    return this.real().undo();
  }

  fork(): QCExplorer {
    return this.real().fork();
  }

  legalActions(): Int32Array {
    return this.real().legalActions();
  }

  observe(out?: Float32Array): Float32Array {
    return this.real().observe(out);
  }

  evaluate(): QCPositionEval {
    return this.real().evaluate();
  }

  sample(count: number): QCSample[] {
    return this.real().sample(count);
  }

  record(players?: { white?: string; black?: string }, options?: MatchRecordOptions): string {
    return this.real().record(players, options);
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
  return new LazyStackExplorer(position, rules, adapterFactory, [...engine.getMoveHistory()], engine.getGameData().board.ply);
}
