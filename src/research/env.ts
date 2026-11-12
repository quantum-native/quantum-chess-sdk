// A step-at-a-time environment over the rules engine, for reinforcement
// learning and search: reset, legal moves (as choices and as action indices),
// the exact odds of a move's measurement, step, undo, clone, and the
// game's record.
//
// Measurement is a chance event. chance() gives the odds before a move;
// step() lets the engine draw, as in a real game. An environment, like a
// match's owner, may fix an outcome (step's `outcome`) to explore a branch or
// replay a known game. That is a simulator facility: a game played on quantum
// hardware gets its outcomes from the hardware.

import {
  CLASSICAL_START_FEN,
  QC_RULES_VERSION,
  fenToGameData,
  parsePositionString,
  type EndingMeasurement,
  type QChessGameData,
  type QChessPosition,
  type RulesConfig,
} from "../core";
import {
  QuantumChessQuantumAdapterWasm,
  loadQCGameModule,
  type QuantumChessAdapter,
} from "../quantum";

import { QCEngine, ReplayRefusedError } from "../engine";
import { exactPassProbability } from "../outcome-odds";
import { isLegalChoice } from "../move-choice";
import { gameRecordPgn, pgnResultOf, type MatchRecordOptions } from "../record";
import { DEFAULT_RULES } from "../rules-presets";
import type { QCEngineView, QCForcedOutcome, QCGameResult, QCMoveChoice, QCMoveRecord, QCMoveRefusal } from "../types";
import { decodeAction, encodeAction, encodeObservation, legalActionIndices } from "./encoding";

export type QCEnvResult = "white_win" | "black_win" | "draw";

/** Why the game ended: the reasons a match result uses, for the endings the rules call, plus the env's ply cap. */
export type QCEnvEndReason = Extract<
  QCGameResult["reason"],
  "king_capture" | "measurement" | "annihilation" | "no_legal_move" | "fifty_move" | "repetition" | "max_ply"
>;

/**
 * Why the environment refused a call: one of the five move refusals, or
 * "bad_start" for a start position that doesn't read or whose moves don't
 * replay under the rules. The bridge sends the same word as its error code.
 */
export type QCEnvRefusal = QCMoveRefusal | "bad_start";

/** A call the environment refused. Nothing changed. `code` says which refusal it was. */
export class QCEnvError extends Error {
  override readonly name = "QCEnvError";
  constructor(readonly code: QCEnvRefusal, message: string) {
    super(message);
  }
}

export interface QCEnvOptions {
  /** Rules to play under. Default DEFAULT_RULES. */
  rules?: RulesConfig;
  /** Start position: a position string, a FEN, or a QChessPosition. Default the classical start. */
  start?: string | QChessPosition;
  /**
   * Plies after which a game is cut off (truncated, result "*"). Not a rule:
   * the rules have no ply limit. Default none.
   */
  maxPly?: number;
  /** Simulations to run on. Default: the engine shipped with the SDK. */
  quantumFactory?: () => QuantumChessAdapter;
}

/** The odds of a move's measurement, read from the state before the move. */
export interface QCChance {
  /** Chance the measurement passes and the move goes through. */
  pass: number;
}

export interface QCStepResult {
  /** The move as recorded, with its outcome (`.m1` or `.m0`) when it measured. */
  move: QCMoveRecord;
  /** Whether the move had a measurement, and if so whether it passed. */
  measured: boolean;
  passed?: boolean;
  /** The odds the measurement had, before it was drawn. Absent when the move doesn't measure. */
  passProbability?: number;
  /** The game ended by the rules. */
  terminated: boolean;
  /** The game was cut off by maxPly without ending. */
  truncated: boolean;
  result: QCEnvResult | null;
  reason: QCEnvEndReason | null;
  /** +1 if the side that moved has won, -1 if it has lost, 0 otherwise. */
  reward: number;
  /** The whole-board measurement of a fifty-move or repetition ending. */
  endingMeasurement?: EndingMeasurement[];
}

interface Ending {
  result: QCEnvResult;
  reason: QCEnvEndReason;
  /** Set for a measured ending: what to restore on undo. */
  measured?: { snapshot: unknown };
}

function toPosition(start: string | QChessPosition | undefined): QChessPosition {
  if (start === undefined) return { startingFen: CLASSICAL_START_FEN, history: [] };
  if (typeof start !== "string") return start;
  // A position string opens with "position" or, without that word, with "fen". Anything else is a FEN alone.
  const first = start.trim().split(/\s+/)[0];
  const parsed = parsePositionString(first === "position" || first === "fen" ? start : `fen ${start}`);
  if (!parsed) throw new QCEnvError("bad_start", `QCEnv: could not read the start position "${start}"`);
  return parsed;
}

export class QCEnv {
  private readonly rules: RulesConfig;
  private readonly maxPly: number;
  private readonly quantumFactory: () => QuantumChessAdapter;
  private start: QChessPosition;
  private quantum: QuantumChessAdapter;
  private engine: QCEngine;
  /** Moves in the engine's history that undo can't take back (the start's, or a clone's). */
  private undoFloor = 0;
  private ending: Ending | null = null;
  /** Endings by measurement that undo must take back, by move count. */
  private endings: (Ending | null)[] = [];
  private disposed = false;

  /** An environment on the engine shipped with the SDK. */
  static async create(options: Omit<QCEnvOptions, "quantumFactory"> = {}): Promise<QCEnv> {
    const mod = await loadQCGameModule();
    return new QCEnv({ ...options, quantumFactory: () => new QuantumChessQuantumAdapterWasm(mod) });
  }

  constructor(options: QCEnvOptions & { quantumFactory: () => QuantumChessAdapter }) {
    this.rules = options.rules ?? DEFAULT_RULES;
    this.maxPly = options.maxPly ?? Number.POSITIVE_INFINITY;
    this.quantumFactory = options.quantumFactory;
    this.start = toPosition(options.start);
    const built = this.build(this.start);
    this.quantum = built.quantum;
    this.engine = built.engine;
    this.adopt(built);
  }

  /**
   * Start over from the options' start, or from `start`. A start that
   * doesn't read, or whose moves don't replay under the rules (a history
   * that plays on past an ending included), is refused with the QCEnvError
   * "bad_start". The new position is built on a fresh simulation and
   * replaces the old one only once it is built, so a refused reset leaves
   * the environment exactly as it was.
   */
  reset(start?: string | QChessPosition): this {
    this.assertLive();
    const next = start !== undefined ? toPosition(start) : this.start;
    const built = this.build(next);
    this.quantum.dispose();
    this.start = next;
    this.quantum = built.quantum;
    this.engine = built.engine;
    this.adopt(built);
    return this;
  }

  /** The position as a player sees it, with its legal moves. Empty legal moves once the game is over. */
  get view(): QCEngineView {
    this.assertLive();
    const view = this.engine.getView();
    if (this.done) view.legalMoves = { standard: [], splits: [], merges: [], count: 0 };
    return view;
  }

  get gameData(): Readonly<QChessGameData> {
    return this.engine.getGameData();
  }

  get sideToMove(): "white" | "black" {
    return this.engine.getGameData().board.ply % 2 === 0 ? "white" : "black";
  }

  /** Plies played since the start position (setup moves and the start's history not counted). */
  get ply(): number {
    return this.engine.getMoveHistory().length - (this.start.history?.length ?? 0);
  }

  get done(): boolean {
    return this.ending !== null || this.ply >= this.maxPly;
  }

  get result(): QCEnvResult | null {
    return this.ending?.result ?? null;
  }

  get reason(): QCEnvEndReason | null {
    return this.ending?.reason ?? (this.ply >= this.maxPly ? "max_ply" : null);
  }

  /** The legal moves as action indices (see encoding.ts), ascending. Empty once the game is over. */
  legalActions(): Int32Array {
    return legalActionIndices(this.view.legalMoves);
  }

  /** The observation planes (see encoding.ts). */
  observe(out?: Float32Array): Float32Array {
    return encodeObservation(this.engine.getGameData(), out);
  }

  /**
   * The odds of a move's measurement, exact, from the state now; null when
   * the move doesn't measure. Splits and merges never measure. Refused, as
   * step refuses it, once the game is over and for a move that isn't legal:
   * a move that can't be played has no odds.
   */
  chance(move: QCMoveChoice | number): QCChance | null {
    this.assertLive();
    const choice = this.legalChoice("chance", move);
    const pass = exactPassProbability(this.engine.getGameData(), this.engine.getQuantum(), choice);
    return pass === undefined ? null : { pass };
  }

  /** The move as a choice, once the game is on and the move is legal under the ruleset; else the refusal. */
  private legalChoice(what: "step" | "chance", move: QCMoveChoice | number): QCMoveChoice {
    if (this.done) throw new QCEnvError("game_over", `QCEnv.${what}: the game is over; reset() or undo() first`);
    const named = typeof move === "number" ? `action ${move}` : JSON.stringify(move);
    let choice: QCMoveChoice;
    try {
      choice = typeof move === "number" ? decodeAction(move) : move;
    } catch {
      // An index outside the action space, or one of the promotion block's unused indices, names no move.
      throw new QCEnvError("illegal_move", `QCEnv.${what}: ${named} is not a legal move`);
    }
    if (!isLegalChoice(choice, this.engine.getView().legalMoves) || this.engine.rulesetRefusal(choice)) {
      throw new QCEnvError("illegal_move", `QCEnv.${what}: ${named} is not a legal move`);
    }
    return choice;
  }

  /**
   * Play a move. `outcome` fixes the measurement's outcome instead of letting
   * the engine draw it (simulator only).
   *
   * A refused step throws a QCEnvError and changes nothing. The refusals, in
   * the order they are checked: the game is over ("game_over"); the move
   * isn't legal under the ruleset, a rider the ruleset forbids included
   * ("illegal_move"); an outcome was given for a move that doesn't measure
   * ("no_measurement"); the outcome given can't happen ("impossible_outcome");
   * the move size limit refuses the move ("size_limit").
   */
  step(move: QCMoveChoice | number, options: { outcome?: QCForcedOutcome } = {}): QCStepResult {
    this.assertLive();
    const choice = this.legalChoice("step", move);
    const passProbability = exactPassProbability(this.engine.getGameData(), this.engine.getQuantum(), choice);
    if (options.outcome) {
      if (passProbability === undefined) {
        throw new QCEnvError("no_measurement", `QCEnv.step: outcome ${options.outcome} was given for a move that doesn't measure`);
      }
      if (options.outcome === "m1" ? passProbability === 0 : passProbability === 1) {
        throw new QCEnvError("impossible_outcome", `QCEnv.step: outcome ${options.outcome} cannot happen for this move`);
      }
      this.engine.setForceMeasurement(options.outcome, { refuseImpossible: true });
    }
    let executed;
    try {
      executed = this.engine.executeMove(choice);
    } finally {
      if (options.outcome) this.engine.setForceMeasurement("random");
    }
    if (!executed.success) {
      const code = executed.refusal === "size_limit" || executed.refusal === "impossible_outcome" ? executed.refusal : "illegal_move";
      throw new QCEnvError(code, `QCEnv.step: the engine refused the move: ${executed.error ?? "it is not legal"}`);
    }

    const mover = this.sideToMoveBefore(executed.gameData);
    let resolved: Ending | null;
    try {
      const ending = this.engine.gameEndingAfterMove(executed.moveRecord.capturedPiece ?? ".", true);
      resolved = ending ? this.resolve(ending) : null;
    } catch (e) {
      // The move is played and its ending isn't known. Take the move back, so
      // the engine and this environment's list of endings stay in step and
      // the game is as it was before the step.
      this.engine.undoMove();
      throw e;
    }
    this.ending = resolved;
    this.endings.push(this.ending);

    const result = this.ending?.result ?? null;
    const reward = result === null || result === "draw" ? 0 : result === `${mover}_win` ? 1 : -1;
    const endingMeasurement = this.engine.getGameData().position.endingMeasurement;
    return {
      move: executed.moveRecord,
      measured: executed.moveRecord.wasMeasurement,
      ...(executed.moveRecord.wasMeasurement ? { passed: executed.moveRecord.measurementPassed } : {}),
      ...(passProbability !== undefined ? { passProbability } : {}),
      terminated: this.ending !== null,
      truncated: this.ending === null && this.ply >= this.maxPly,
      result,
      reason: this.reason,
      reward,
      ...(this.ending?.measured && endingMeasurement ? { endingMeasurement: [...endingMeasurement] } : {}),
    };
  }

  /**
   * Take back the last move, quantum state included, and an ending's
   * measurement with it. The board comes back as it was; a probability can
   * differ in the last bits of a double, since the engine may restore the
   * state by applying the inverse gates. False at the start, or at the
   * position a clone was made at.
   */
  undo(): boolean {
    this.assertLive();
    if (this.engine.getMoveHistory().length <= this.undoFloor) return false;
    const last = this.endings.pop() ?? null;
    // The ending's measurement ran after the move, so its snapshot comes off
    // first. Rolling back the move's own frame would discard it too; this
    // releases the snapshot it took, so none is left unmatched.
    if (last?.measured) this.quantum.restoreBookkeeping(last.measured.snapshot);
    if (!this.engine.undoMove()) throw new Error("QCEnv.undo: the engine has no move to take back");
    this.ending = this.endings.at(-1) ?? null;
    return true;
  }

  /**
   * An independent environment at the same position, rebuilt by replaying
   * this game's record (outcomes and any measured ending included) on a
   * fresh simulation. The copy can't undo past the position it was made at.
   */
  clone(): QCEnv {
    this.assertLive();
    const copy = new QCEnv({ rules: this.rules, maxPly: this.maxPly, quantumFactory: this.quantumFactory, start: this.start });
    let built: Built;
    try {
      built = copy.build(this.position());
    } catch (e) {
      copy.dispose();
      throw e;
    }
    copy.quantum.dispose();
    copy.quantum = built.quantum;
    copy.engine = built.engine;
    copy.adopt(built);
    return copy;
  }

  /** The game so far as a position: the start, its setup moves, every move with its outcome, and a measured ending. */
  position(): QChessPosition {
    const gd = this.engine.getGameData();
    return {
      startingFen: this.start.startingFen,
      ...(this.start.setupMoves?.length ? { setupMoves: [...(gd.position.setupMoves ?? this.start.setupMoves)] } : {}),
      history: [...gd.position.history],
      ...(gd.position.endingMeasurement ? { endingMeasurement: [...gd.position.endingMeasurement] } : {}),
    };
  }

  /** The game as a PGN 1.0 record. A game not over is recorded with result "*". */
  record(players: { white?: string; black?: string } = {}, options: MatchRecordOptions = {}): string {
    const winner = this.result === "white_win" ? "white" : this.result === "black_win" ? "black" : "draw";
    return gameRecordPgn(
      {
        white: players.white ?? "White",
        black: players.black ?? "Black",
        rules: this.rules,
        start: this.start,
        moves: this.engine.getMoveHistory(),
        result: this.ending ? pgnResultOf(winner, this.ending.reason) : "*",
        ...(this.engine.getGameData().position.endingMeasurement
          ? { endingMeasurement: this.engine.getGameData().position.endingMeasurement }
          : {}),
      },
      options,
    );
  }

  /** The action index of a move (see encoding.ts). */
  static encodeAction(choice: QCMoveChoice): number {
    return encodeAction(choice);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.quantum.dispose();
  }

  // -------------------------------------------------------------------------

  private assertLive(): void {
    if (this.disposed) throw new Error("QCEnv: used after dispose()");
  }

  private sideToMoveBefore(after: QChessGameData): "white" | "black" {
    return after.board.ply % 2 === 1 ? "white" : "black";
  }

  /** Settle an ending the engine reports: run a measured ending's measurement, keeping what undo needs. */
  private resolve(ending: NonNullable<ReturnType<QCEngine["gameEndingAfterMove"]>>): Ending {
    if (ending.kind === "over") return { result: ending.result, reason: ending.reason };
    const snapshot = this.quantum.captureBookkeeping();
    try {
      return { result: this.engine.measureForEnding(), reason: ending.rule, measured: { snapshot } };
    } catch (e) {
      // Nothing will hold this snapshot, so it comes off here, as undo takes one off.
      this.quantum.restoreBookkeeping(snapshot);
      throw e;
    }
  }

  /**
   * A fresh simulation and engine at `position` (this env's start or a
   * position extending it), with the ending standing there. A recorded
   * ending measurement is applied after the history, so the ending keeps
   * the rule that made it (a repetition stays a repetition even when the
   * measurement then removes a king). Nothing on this env changes; on a
   * refusal the new simulation is disposed and the error thrown.
   */
  private build(position: QChessPosition): Built {
    if (!fenToGameData(position.startingFen)) {
      throw new QCEnvError("bad_start", `QCEnv: could not read the start position's FEN "${position.startingFen}"`);
    }
    const quantum = this.quantumFactory();
    try {
      const engine = new QCEngine(quantum, this.rules);
      const { endingMeasurement, ...moves } = position;
      try {
        engine.initializeFromPosition({ ...moves, rulesVersion: QC_RULES_VERSION });
      } catch (e) {
        if (e instanceof ReplayRefusedError) throw new QCEnvError("bad_start", `QCEnv: the start position doesn't replay: ${e.message}`);
        throw e;
      }
      const undoFloor = engine.getMoveHistory().length;
      const standing = engine.gameEndingAfterMove(engine.getMoveHistory().at(-1)?.capturedPiece ?? ".", true);
      if (endingMeasurement && standing?.kind !== "measure") {
        throw new QCEnvError("bad_start", "QCEnv: the position has an ending measurement, but its moves reach no measured ending");
      }
      let ending: Ending | null = null;
      if (standing?.kind === "over") ending = { result: standing.result, reason: standing.reason };
      // Undo can't go below the floor, so a standing measured ending keeps no snapshot.
      else if (standing?.kind === "measure") ending = { result: engine.measureForEnding(endingMeasurement), reason: standing.rule };
      return { quantum, engine, undoFloor, ending };
    } catch (e) {
      quantum.dispose();
      throw e;
    }
  }

  /** Take on a built position's bookkeeping; the caller has already swapped in its engine and simulation. */
  private adopt(built: Built): void {
    this.undoFloor = built.undoFloor;
    this.endings = [];
    this.ending = built.ending;
  }
}

interface Built {
  quantum: QuantumChessAdapter;
  engine: QCEngine;
  undoFloor: number;
  ending: Ending | null;
}
