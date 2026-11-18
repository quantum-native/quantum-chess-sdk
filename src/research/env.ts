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
  parseMoveString,
  parsePgn,
  parsePositionString,
  pgnPosition,
  pgnRuleset,
  rulesFromRulesetSwitches,
  rulesetTagValue,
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
import { isLegalChoice, moveStringToChoice } from "../move-choice";
import { gameRecordPgn, pgnResultOf, type MatchRecordOptions } from "../record";
import { recordProblem } from "../record-check";
import { QCRefusalError, isRecordedEndingRefusal } from "../refusal";
import { rulesForRuleset } from "../rules-presets";
import type { QCChance, QCEngineView, QCForcedOutcome, QCGameResult, QCMoveChoice, QCMoveRecord } from "../types";
import { decodeAction, encodeAction, encodeObservation, legalActionIndices } from "./encoding";
import { legalMoveSet } from "../legal-moves";
import { startFenReads } from "../start-fen";
import { checkMaxPly } from "../max-ply";

/** A finished game's result, in the words QCGameResult uses. */
export type QCEnvResult = NonNullable<QCGameResult["result"]>;

/** Why the game ended: the reasons a match result uses, for the endings the rules call, plus the env's ply cap. */
export type QCEnvEndReason = Extract<
  QCGameResult["reason"],
  "king_capture" | "measurement" | "annihilation" | "no_legal_move" | "fifty_move" | "repetition" | "max_ply"
>;

export interface QCEnvOptions {
  /** The ruleset to play under, by name ("split merge", "", ...). Default "split merge", standard play. */
  ruleset?: string;
  /** Start position: a position string (a FEN alone is one) or a QChessPosition. Default the classical start. */
  start?: string | QChessPosition;
  /**
   * Plies played after which a game is cut off (truncated, result "*"). Not
   * a rule: the rules have no ply limit. A whole number of 1 or more; any
   * other value throws a RangeError. Default none.
   */
  maxPly?: number;
}

export type { QCChance } from "../types";

export interface QCStepResult {
  /**
   * The move's record: its canonical string, with its outcome (`.m1` or
   * `.m0`) when it measured, whether it measured and passed, and the pass
   * probability it had before it was drawn.
   */
  move: QCMoveRecord;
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

/** What QCEnv.step takes beside the move. */
export interface QCStepOptions {
  /** Fixes the move's measurement: "m1" passes, "m0" fails. */
  outcome?: QCForcedOutcome;
  /**
   * Fixes the outcomes of the ending by measurement the step reaches, in the
   * form the step returns as endingMeasurement: every square the ending
   * measures, in the order a1..h8, each 1 (occupied) or 0 (empty).
   */
  ending?: readonly EndingMeasurement[];
}

/** One move of a record, as QCEnv.fromRecord reads it. */
export interface QCRecordMove {
  choice: QCMoveChoice;
  /** Its action index, or null for a move with a rider, which the index doesn't hold. */
  action: number | null;
  /** The recorded outcome of a move that measured. */
  outcome?: QCForcedOutcome;
}

/** A record read by QCEnv.fromRecord. */
export interface QCRecord {
  /** An environment at the record's start (its FEN and setup moves), under its ruleset. */
  env: QCEnv;
  /** The record's game moves, in order. */
  moves: QCRecordMove[];
  /** The outcomes its QCEnding tag gives, or null when it has none. */
  ending: EndingMeasurement[] | null;
}

interface Ending {
  result: QCEnvResult;
  reason: QCEnvEndReason;
  /** Set for a measured ending: the undo frame its measurement ran in. */
  measured?: { frame: unknown };
}

function toPosition(start: string | QChessPosition | undefined): QChessPosition {
  if (start === undefined) return { startingFen: CLASSICAL_START_FEN, history: [] };
  if (typeof start !== "string") return start;
  const parsed = parsePositionString(start);
  if (!parsed) throw new QCRefusalError("bad_start", `QCEnv: could not read the start position "${start}"`);
  return parsed;
}

// The simulator copies its state into each undo frame and keeps retired
// properties while any frame is open, and every simulation in a process
// shares one 256 MB heap. An environment that kept a frame for every move
// ran out of memory in long games with many splits (one random game in
// twenty). So it holds at most UNDO_FRAMES: before a step that would pass
// them it closes them all, which costs nothing. Undo past that point
// rebuilds the game by replaying its record, re-stepping the last
// UNDO_FRAMES_AFTER_REBUILD moves with frames; the gap between the two
// keeps a shallow search at the game's tip from rebuilding again and again.
const UNDO_FRAMES = 16;
const UNDO_FRAMES_AFTER_REBUILD = 8;

export class QCEnv {
  private readonly ruleset: string;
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
  /** The move of each step above the undo floor, so a rebuild can play it again exactly. */
  private choices: QCMoveChoice[] = [];
  private disposed = false;

  /** An environment on the engine shipped with the SDK. */
  static async create(options: QCEnvOptions = {}): Promise<QCEnv> {
    const mod = await loadQCGameModule();
    return new QCEnv({ ...options, quantumFactory: () => new QuantumChessQuantumAdapterWasm(mod) });
  }

  /**
   * Read a PGN record: an environment at its start, under its ruleset, with
   * its moves and its ending measurement, so that stepping each move with
   * its outcome, and the last with the ending, plays the recorded game. A
   * record that isn't valid by the PGN format's rule is refused with the
   * QCRefusalError "bad_start".
   */
  static async fromRecord(pgn: string, options: Pick<QCEnvOptions, "maxPly"> = {}): Promise<QCRecord> {
    const mod = await loadQCGameModule();
    return readRecord(pgn, { ...options, quantumFactory: () => new QuantumChessQuantumAdapterWasm(mod) });
  }

  /** An environment on the engines `quantumFactory` makes, for the SDK's own code and tests. A program uses create or fromRecord. */
  constructor(options: QCEnvOptions & { quantumFactory: () => QuantumChessAdapter }) {
    this.ruleset = options.ruleset ?? "split merge";
    const rules = rulesForRuleset(this.ruleset);
    if (!rules) throw new Error(`QCEnv: "${this.ruleset}" is not a ruleset`);
    this.rules = rules;
    checkMaxPly(options.maxPly, "QCEnv");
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
   * that plays on past an ending included), is refused with the QCRefusalError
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
    if (this.done) view.legalMoves = legalMoveSet([], [], []);
    return view;
  }

  get gameData(): Readonly<QChessGameData> {
    return this.engine.getGameData();
  }

  get sideToMove(): "white" | "black" {
    return this.engine.getGameData().board.ply % 2 === 0 ? "white" : "black";
  }

  /**
   * Plies played since the start position (setup moves and the start's
   * history not counted), the count maxPly limits. The board's own ply
   * (gameData.board.ply, a move record's ply) counts from the FEN instead.
   */
  get pliesPlayed(): number {
    return this.engine.getMoveHistory().length - (this.start.history?.length ?? 0);
  }

  get done(): boolean {
    return this.ending !== null || this.pliesPlayed >= this.maxPly;
  }

  get result(): QCEnvResult | null {
    return this.ending?.result ?? null;
  }

  get reason(): QCEnvEndReason | null {
    return this.ending?.reason ?? (this.pliesPlayed >= this.maxPly ? "max_ply" : null);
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
    if (this.done) throw new QCRefusalError("game_over", `QCEnv.${what}: the game is over; reset() or undo() first`);
    const named = typeof move === "number" ? `action ${move}` : JSON.stringify(move);
    let choice: QCMoveChoice;
    try {
      choice = typeof move === "number" ? decodeAction(move) : move;
    } catch {
      // An index outside the action space, or one of the promotion block's unused indices, names no move.
      throw new QCRefusalError("illegal_move", `QCEnv.${what}: ${named} is not a legal move`);
    }
    if (!isLegalChoice(choice, this.engine.getView().legalMoves) || this.engine.rulesetRefusal(choice)) {
      throw new QCRefusalError("illegal_move", `QCEnv.${what}: ${named} is not a legal move`);
    }
    return choice;
  }

  /**
   * Play a move. `outcome` fixes the measurement's outcome instead of letting
   * the engine draw it (simulator only).
   *
   * A refused step throws a QCRefusalError and changes nothing. The refusals, in
   * the order they are checked: the game is over ("game_over"); the move
   * isn't legal under the ruleset, a rider the ruleset forbids included
   * ("illegal_move"); an outcome was given for a move that doesn't measure
   * ("no_measurement"); the outcome given can't happen ("impossible_outcome");
   * the move size limit refuses the move ("size_limit"). Then, once the move
   * is played, the `ending` given: the step doesn't end the game by
   * measurement ("no_measurement"), or the list isn't one the ending can
   * give, naming other squares or an outcome that can't happen
   * ("impossible_outcome"). That refusal takes the move back.
   */
  step(move: QCMoveChoice | number, options: QCStepOptions = {}): QCStepResult {
    this.assertLive();
    const choice = this.legalChoice("step", move);
    const passProbability = exactPassProbability(this.engine.getGameData(), this.engine.getQuantum(), choice);
    if (options.outcome) {
      if (passProbability === undefined) {
        throw new QCRefusalError("no_measurement", `QCEnv.step: outcome ${options.outcome} was given for a move that doesn't measure`);
      }
      if (options.outcome === "m1" ? passProbability === 0 : passProbability === 1) {
        throw new QCRefusalError("impossible_outcome", `QCEnv.step: outcome ${options.outcome} cannot happen for this move`);
      }
      this.engine.setForceMeasurement(options.outcome, { refuseImpossible: true });
    }
    if (this.engine.undoDepth >= UNDO_FRAMES) this.engine.commitUndoStack();
    let executed;
    try {
      executed = this.engine.executeMove(choice);
    } finally {
      if (options.outcome) this.engine.setForceMeasurement("random");
    }
    if (!executed.success) {
      const code = executed.refusal === "size_limit" || executed.refusal === "impossible_outcome" ? executed.refusal : "illegal_move";
      throw new QCRefusalError(code, `QCEnv.step: the engine refused the move: ${executed.error ?? "it is not legal"}`);
    }

    // The engine's record has no pass probability. The record is the one the
    // history holds, so the step's result and the history both carry the one
    // read before the move, as a match's do.
    const record = executed.moveRecord;
    if (record.wasMeasurement && passProbability !== undefined) record.measurementPassProbability = passProbability;
    const mover = this.sideToMoveBefore(executed.gameData);
    let resolved: Ending | null;
    try {
      const ending = this.engine.gameEndingAfterMove(executed.moveRecord.capturedPiece ?? ".");
      if (options.ending && ending?.kind !== "measure") {
        throw new QCRefusalError("no_measurement", "QCEnv.step: an ending was given, and the step doesn't end the game by measurement");
      }
      resolved = ending ? this.resolve(ending, options.ending) : null;
    } catch (e) {
      // The move is played and its ending isn't known, or the ending given
      // is refused. Take the move back, so the engine and this environment's
      // list of endings stay in step and the game is as it was before the step.
      this.engine.undoMove();
      if (isRecordedEndingRefusal(e)) {
        throw new QCRefusalError("impossible_outcome", `QCEnv.step: the ending given isn't one this ending can have: ${e.message}`);
      }
      throw e;
    }
    this.ending = resolved;
    this.endings.push(this.ending);
    this.choices.push(choice);

    const result = this.ending?.result ?? null;
    const reward = result === null || result === "draw" ? 0 : result === `${mover}_win` ? 1 : -1;
    const endingMeasurement = this.engine.getGameData().position.endingMeasurement;
    return {
      move: record,
      terminated: this.ending !== null,
      truncated: this.ending === null && this.pliesPlayed >= this.maxPly,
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
    const played = this.engine.getMoveHistory().length;
    if (played <= this.undoFloor) return false;
    if (this.engine.undoDepth === 0) {
      // The move's frame was closed: rebuild without it.
      this.rebuild(played - 1);
      this.endings.pop();
      this.choices.pop();
      this.ending = this.endings.at(-1) ?? null;
      return true;
    }
    const last = this.endings.pop() ?? null;
    // The ending's measurement ran after the move, so its frame comes off
    // first. Rolling back the move's own frame would discard it too; this
    // closes the frame it pushed, so none is left unmatched.
    if (last?.measured) this.quantum.rollbackFrame(last.measured.frame);
    if (!this.engine.undoMove()) throw new Error("QCEnv.undo: the engine has no move to take back");
    this.choices.pop();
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
    const copy = new QCEnv({ ruleset: this.ruleset, ...(Number.isFinite(this.maxPly) ? { maxPly: this.maxPly } : {}), quantumFactory: this.quantumFactory, start: this.start });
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

  /**
   * The game as a PGN 1.0 record. A game not over is recorded with result "*".
   * A player name or a header value (the Event tag included) that holds a line
   * break throws a RangeError, since the record keeps one tag to a line.
   * Quotes and backslashes in them are escaped.
   */
  record(players: { white?: string; black?: string } = {}, options: MatchRecordOptions = {}): string {
    for (const [what, value] of [
      ["white", players.white],
      ["black", players.black],
      ...Object.entries(options.headers ?? {}),
    ] as [string, unknown][]) {
      if (typeof value === "string" && /[\r\n]/.test(value)) throw new RangeError(`QCEnv.record: ${what} must not hold a line break`);
    }
    return gameRecordPgn(
      {
        white: players.white ?? "White",
        black: players.black ?? "Black",
        rules: this.rules,
        start: this.start,
        moves: this.engine.getMoveHistory(),
        result: this.ending ? pgnResultOf(this.ending.result, this.ending.reason) : "*",
        ...(this.engine.getGameData().position.endingMeasurement
          ? { endingMeasurement: this.engine.getGameData().position.endingMeasurement }
          : {}),
      },
      options,
    );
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

  /**
   * Settle an ending the engine reports: run a measured ending's measurement,
   * to the outcomes `given` when there are some, keeping what undo needs.
   */
  private resolve(ending: NonNullable<ReturnType<QCEngine["gameEndingAfterMove"]>>, given?: readonly EndingMeasurement[]): Ending {
    if (ending.kind === "over") return { result: ending.result, reason: ending.reason };
    const frame = this.quantum.pushFrame();
    try {
      return { result: this.engine.measureForEnding(given), reason: ending.rule, measured: { frame } };
    } catch (e) {
      // Nothing will hold this frame, so it comes off here, as undo takes one off.
      this.quantum.rollbackFrame(frame);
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
    if (!startFenReads(position.startingFen)) {
      throw new QCRefusalError("bad_start", `QCEnv: could not read the start position's FEN "${position.startingFen}"`);
    }
    const quantum = this.quantumFactory();
    try {
      const engine = new QCEngine(quantum, this.rules);
      const { endingMeasurement, ...moves } = position;
      try {
        engine.initializeFromPosition({ ...moves, rulesVersion: QC_RULES_VERSION });
      } catch (e) {
        if (e instanceof ReplayRefusedError) throw new QCRefusalError("bad_start", `QCEnv: the start position doesn't replay: ${e.message}`);
        throw e;
      }
      const undoFloor = engine.getMoveHistory().length;
      const standing = engine.gameEndingAfterMove(engine.getMoveHistory().at(-1)?.capturedPiece ?? ".");
      if (endingMeasurement && standing?.kind !== "measure") {
        throw new QCRefusalError("bad_start", "QCEnv: the position has an ending measurement, but its moves reach no measured ending");
      }
      let ending: Ending | null = null;
      if (standing?.kind === "over") ending = { result: standing.result, reason: standing.reason };
      // Undo can't go below the floor, so a standing measured ending keeps no frame.
      else if (standing?.kind === "measure") {
        try {
          ending = { result: engine.measureForEnding(endingMeasurement), reason: standing.rule };
        } catch (e) {
          if (isRecordedEndingRefusal(e)) throw new QCRefusalError("bad_start", `QCEnv: the start's ending measurement doesn't fit its position: ${e.message}`);
          throw e;
        }
      }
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
    this.choices = [];
    this.ending = built.ending;
  }

  /**
   * Put the game back at its first `length` moves on a fresh simulation: the
   * record's moves with their outcomes replayed, then the last few stepped
   * again with frames, so undo can take them back. The moves keep the pass
   * probabilities their steps read. The game up to `length` didn't end, so
   * no ending is measured. On a failure the environment is as it was.
   */
  private rebuild(length: number): void {
    const records = this.engine.getMoveHistory().slice(0, length);
    const framed = Math.min(UNDO_FRAMES_AFTER_REBUILD, length - this.undoFloor);
    const { endingMeasurement: _ended, history, ...start } = this.position();
    const built = this.build({ ...start, history: history.slice(0, length - framed) });
    try {
      for (let i = length - framed; i < length; i++) {
        const record = records[i]!;
        const outcome = record.wasMeasurement ? (record.measurementPassed ? "m1" : "m0") : undefined;
        if (outcome) built.engine.setForceMeasurement(outcome, { refuseImpossible: true });
        let replayed;
        try {
          replayed = built.engine.executeMove(this.choices[i - this.undoFloor]!);
        } finally {
          if (outcome) built.engine.setForceMeasurement("random");
        }
        if (!replayed.success) throw new Error(`QCEnv.undo: replaying ${record.moveString} to rebuild the game failed: ${replayed.error ?? "refused"}`);
      }
      const rebuilt = built.engine.getMoveHistory();
      records.forEach((r, i) => {
        if (r.measurementPassProbability !== undefined) rebuilt[i]!.measurementPassProbability = r.measurementPassProbability;
      });
    } catch (e) {
      built.quantum.dispose();
      throw e;
    }
    this.quantum.dispose();
    this.quantum = built.quantum;
    this.engine = built.engine;
  }
}

interface Built {
  quantum: QuantumChessAdapter;
  engine: QCEngine;
  undoFloor: number;
  ending: Ending | null;
}

/**
 * QCEnv.fromRecord on a given simulation: what the bridge's record.read
 * runs. The check uses one simulation and the environment another.
 */
export function readRecord(pgn: string, options: Pick<QCEnvOptions, "maxPly"> & { quantumFactory: () => QuantumChessAdapter }): QCRecord {
  checkMaxPly(options.maxPly, "QCEnv.fromRecord");
  const checking = options.quantumFactory();
  let problem: string | null;
  try {
    problem = recordProblem(pgn, checking);
  } finally {
    checking.dispose();
  }
  if (problem !== null) throw new QCRefusalError("bad_start", `QCEnv.fromRecord: the record isn't valid: ${problem}`);
  // A valid record parses, has a position and names its ruleset.
  const game = parsePgn(pgn)!;
  const position = pgnPosition(game)!;
  const ruleset = rulesetTagValue(rulesFromRulesetSwitches(pgnRuleset(game)!));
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
  const env = new QCEnv({
    quantumFactory: options.quantumFactory,
    ruleset,
    start: { startingFen: position.startingFen, ...(position.setupMoves ? { setupMoves: position.setupMoves } : {}), history: [] },
    ...(options.maxPly !== undefined ? { maxPly: options.maxPly } : {}),
  });
  return { env, moves, ending: position.endingMeasurement ? [...position.endingMeasurement] : null };
}
