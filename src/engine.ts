import {
  cloneGameData,
  createClassicalStartGameData,
  detectKingCapture,
  fenToGameData,
  indexToSquareName,
  lettersInMoversCase,
  promotionInMoversCase,
  isWhitePiece,
  type QChessPosition,
  parseMoveString,
  boardAfterQuantumMove,
  isLegalMove,
  legalTargetOptions,
  replayChecksLegality,
  type QChessGameData,
  type QChessMove,
  type RulesConfig,
  type LegalTargetOptions,
  MoveType,
  slidePathSquares,
  formatRiderSuffix,
  isWholeQuarterPhase,
  normalizePhaseQuarters,
  normalizeSplitShare,
  isSpellableSplitShare,
  SPLIT_SHARE_SCALE,
  measureWholeBoard,
  measuredEndingResult,
  gameEndingAfterMove as endingAfterMove,
  hasLegalMove as positionHasLegalMove,
  type GameEnding,
  measuredEndingRuleReached,
  repetitionKey,
  isEmptyProbability,
  isFullProbability,
  totalPieceCount,
  type MeasuredEndingRule,
  type EndingMeasurement,
  moveSizeLimitMessage
} from "./core";
import type { QuantumChessAdapter, QuantumMoveResult } from "./quantum";
import { buildLegalMoveSet } from "./legal-moves";
import { moveToChoice } from "./move-choice";
import { viewWithPairs } from "./pairs";
import type {
  QCEngineView,
  QCMoveChoice,
  QCMoveRecord,
  QCMoveExecutionResult
} from "./types";

export type MeasurementForceMode = "random" | "m0" | "m1";


// ---------------------------------------------------------------------------
// Helpers (moved from apps/web/src/engine/actions.ts)
// ---------------------------------------------------------------------------

/**
 * A copy of `gameData` carrying the quantum adapter's current existence
 * probabilities. Deliberately not in place: the engine's current game data
 * is the object the previous move event handed out, and the app reads it as
 * the pre-move board while a move's animation plays. Writing post-move
 * probabilities into it produced a board with pre-move pieces and post-move
 * probabilities, and the measurement animation dropped the eye from a
 * superposed piece the capture had just collapsed off its path.
 */
/**
 * A simulator throw as text. The game library's C++ exceptions reach JS as
 * the bare number of the exception's address.
 */
function thrownText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "number" ? `WebAssembly exception ${err}` : `exception ${String(err)}`;
}

function applyMeasurementForcing(move: QChessMove, mode: MeasurementForceMode): void {
  if (mode === "random") {
    move.doesMeasurement = false;
  } else {
    move.doesMeasurement = true;
    move.measurementOutcome = mode === "m1" ? 1 : 0;
  }
}

/** A live choice's phase and share. A live move string spells neither; a recorded one carries both. */
interface ChoiceRiders {
  phaseQuarters?: number;
  splitShare?: number;
}

/**
 * The one legality gate, for play and replay alike: the move `moveString`
 * names on `gameData`, or null when the reader refuses it (a piece letter,
 * x, w, ep or promotion letter the board contradicts) or the rules do not
 * make it legal there under `options`. Which riders a mode allows is the
 * caller's to check (rulesetRefusal for play).
 */
function legalMoveOn(
  gameData: QChessGameData,
  moveString: string,
  options: LegalTargetOptions,
  { riders }: { riders?: ChoiceRiders } = {}
): QChessMove | null {
  const move = parseMoveString(moveString, gameData);
  if (!move) return null;
  if (riders?.phaseQuarters) move.phaseQuarters = riders.phaseQuarters;
  if (riders?.splitShare !== undefined) move.splitShare = riders.splitShare;
  return isLegalMove(gameData, move, options) ? move : null;
}

/**
 * The move `moveString` names on `gameData` when each of its source squares
 * holds a piece, or null. The unchecked replay of a record that does not say
 * its rules version (QCEngine.replayOneMove).
 */
function readOnBoard(gameData: QChessGameData, moveString: string): QChessMove | null {
  const move = parseMoveString(moveString, gameData);
  if (!move) return null;
  const isMerge = move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide;
  const isSplit = move.type === MoveType.SplitJump || move.type === MoveType.SplitSlide;
  // A move's squares are distinct; the simulator throws on one named twice.
  const squares = isMerge || isSplit ? [move.square1, move.square2, move.square3] : [move.square1, move.square2];
  if (new Set(squares).size !== squares.length) return null;
  const sources = isMerge ? [move.square1, move.square2] : [move.square1];
  const { pieces, probabilities } = gameData.board;
  return sources.every((s) => pieces[s] !== "." && !isEmptyProbability(probabilities[s])) ? move : null;
}

/**
 * What a standard move takes when it plays: the piece on its target, or the
 * pawn an en passant removes; undefined when it takes nothing. A split or a
 * merge never captures. Live play and replay both record it, so an ending
 * reads a king taken by a replayed move as a capture.
 */
function capturedPieceOf(gameData: QChessGameData, move: QChessMove): string | undefined {
  if (
    move.type === MoveType.SplitJump || move.type === MoveType.SplitSlide ||
    move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide
  ) return undefined;
  const { pieces, probabilities } = gameData.board;
  if (!isEmptyProbability(probabilities[move.square2])) return pieces[move.square2];
  if (move.type === MoveType.PawnEnPassant) return isWhitePiece(pieces[move.square1]) ? "p" : "P";
  return undefined;
}

/**
 * A recorded move initializeFromPosition refused: the record holds a move
 * that is not legal where it stands, comes after the game ended, carries a
 * rider the mode forbids, or records a measurement that is not the one
 * played. The quantum module is unharmed (the next initializeFromPosition
 * starts it over); a caller that keeps one module across games (the
 * correspondence server) can tell this from an engine fault.
 */
export class ReplayRefusedError extends Error {
  constructor(
    readonly kind: "setup" | "history",
    readonly moveString: string,
    readonly ply: number,
    readonly reason = "it is not a legal move there"
  ) {
    super(`QCEngine: cannot replay ${kind} move "${moveString}" at ply ${ply}: ${reason}`);
    this.name = "ReplayRefusedError";
  }
}

/** Turn order ignored and every move kind allowed: the options a setup move is checked under. */
const SETUP_LEGAL_OPTIONS: LegalTargetOptions = legalTargetOptions(true);

// ---------------------------------------------------------------------------
// QCEngine
// ---------------------------------------------------------------------------

/**
 * Facade over qc-core (rules, game state) and qc-quantum (QuantumForge adapter).
 * Owns game state and quantum state. Provides legal moves, move execution, and
 * game-level queries. One instance per game.
 */
// ---------------------------------------------------------------------------
// Undo support
// ---------------------------------------------------------------------------

interface EngineUndoEntry {
  gameData: QChessGameData;           // full gameData before the move
  moveHistoryLength: number;          // moveHistory.length before the move
  // Opaque per-adapter snapshot returned by captureBookkeeping; the
  // engine just stores it and passes it back to restoreBookkeeping
  // verbatim. The WASM adapter returns a frame ID.
  adapterBookkeeping: unknown;
  /** Recorded quantum operations for reverse undo. Opaque per-adapter. */
  recordedOps?: unknown;
}

export class QCEngine {
  private gameData: QChessGameData;
  private readonly quantum: QuantumChessAdapter;
  private readonly rules: RulesConfig;
  private readonly moveHistory: QCMoveRecord[] = [];
  private forceMeasurement: MeasurementForceMode = "random";
  /** Whether a forced outcome the position cannot produce refuses the move. */
  private refuseImpossibleForcing = false;
  private _ignoreTurnOrder = false;
  /**
   * Whether a replayed history may hold game moves out of turn: turn order
   * has been off at some time in this engine's game, or the engine replays a
   * position another engine played (acceptHistoryOutOfTurn).
   */
  private historyMayBeOutOfTurn = false;

  /** Undo stack. Each executeMove pushes an entry. */
  private undoStack: EngineUndoEntry[] = [];

  constructor(quantum: QuantumChessAdapter, rules: RulesConfig) {
    this.quantum = quantum;
    this.rules = rules;
    this.gameData = createClassicalStartGameData();
  }

  // -------------------------------------------------------------------------
  // Initialization
  // -------------------------------------------------------------------------

  /**
   * Initialize from game data. If the game data has a move history,
   * replays from the classical starting position to correctly reconstruct
   * quantum state. Otherwise initializes classically from the snapshot.
   */
  /**
   * Initialize from a position. This is the single entry point for all initialization.
   *
   * Two-phase replay:
   * 1. Setup moves (position.setupMoves) — build quantum state. After replay,
   *    ply resets to the FEN's value, en passant clears, fifty-move counter resets.
   *    Castling rights from setup are preserved.
   * 2. Game moves (position.history) — normal gameplay replay with ply tracking.
   *
   * The FEN's active color determines whose turn it is at game start,
   * regardless of how many setup moves there are.
   */
  initializeFromPosition(position: QChessPosition): void {
    const classicalStart = fenToGameData(position.startingFen);
    if (!classicalStart) {
      throw new Error(`QCEngine: invalid startingFen "${position.startingFen}"`);
    }

    this.undoStack = [];

    this.quantum.initializeClassical(classicalStart.board.pieces);
    let gameData = cloneGameData(classicalStart);
    gameData.position = {
      startingFen: position.startingFen,
      ...(position.setupMoves?.length ? { setupMoves: [...position.setupMoves] } : {}),
      history: [],
      ...(position.rulesVersion !== undefined ? { rulesVersion: position.rulesVersion } : {})
    };
    this.moveHistory.length = 0;
    const checked = replayChecksLegality(position.rulesVersion);

    // Phase 1: Replay setup moves (quantum state construction).
    // These build superposition/entanglement but are not game moves. They
    // are replayed as history so each comes back as the move played (an
    // unchecked record gets the outcome drawn where the recorded one could
    // not happen or none was written), and the setup list says what was
    // played.
    if (position.setupMoves?.length) {
      const playedSetup: string[] = [];
      for (const ms of position.setupMoves) {
        gameData = this.replayOneMove(gameData, ms, "setup", checked);
        playedSetup.push(gameData.position.history[gameData.position.history.length - 1]);
      }
      gameData.position.setupMoves = playedSetup;

      // Reset game-level state after setup. The FEN's ply (basePly) determines
      // whose turn it is at game start. Castling rights survive setup.
      const basePly = classicalStart.board.ply;
      gameData.board.ply = basePly;
      gameData.board.enPassantSquare = -1;
      gameData.board.fiftyCount = 0;
      gameData.board.fiftyPieceCount = totalPieceCount(gameData.board.probabilities);
      gameData.board.repetitionPositions = [repetitionKey(gameData.board)];

      // Setup moves are not part of game history
      gameData.position.history = [];
      this.moveHistory.length = 0;
    }

    // Phase 2: Replay game history (normal gameplay). A checked record ends
    // where the game did: a king gone, or the fifty-move or repetition rule
    // reached, at the start (after any setup moves) or after a move (rules
    // 1.0, End of the game). A lab line may play on past an ending with the
    // win conditions off, so it is not held to this.
    const endsWhereTheGameDid = checked && !this.historyMayBeOutOfTurn;
    position.history.forEach((ms, i) => {
      if (endsWhereTheGameDid && (detectKingCapture(gameData) || measuredEndingRuleReached(gameData))) {
        const reason = i === 0 ? "the game ended at the start" : "the game ended on the move before it";
        throw new ReplayRefusedError("history", ms, gameData.board.ply, reason);
      }
      gameData = this.replayOneMove(gameData, ms, "history", checked);
    });

    // Phase 3: the measured ending, forced to its recorded outcomes. The
    // record holds one only when the history reaches the fifty-move or
    // repetition rule, and it measures exactly the squares in superposition
    // there; anything else is not this game's ending. A king capture is
    // checked first (rules 1.0, End of the game), so a game that ends with
    // one has no measured ending even when its last move reaches a rule.
    if (position.endingMeasurement) {
      if (detectKingCapture(gameData)) {
        throw new Error("QCEngine: the record has an ending measurement, but a king capture ended the game first");
      }
      if (!measuredEndingRuleReached(gameData)) {
        throw new Error("QCEngine: the record has an ending measurement, but its moves reach no measured ending");
      }
      gameData = measureWholeBoard(gameData, this.quantum, position.endingMeasurement, checked);
    }

    this.gameData = gameData;
  }

  /**
   * Replay one recorded move on the current game data and quantum adapter,
   * and add it to position.history and moveHistory as played. Setup moves
   * come through here too; initializeFromPosition moves them out of the
   * history afterwards.
   *
   * When `checked` (a record from rules 1.0 on), the move must be legal
   * where it stands, through the same gate a live move goes through. A game
   * move is checked under this game's rules and turn order (a sandbox with
   * turn order off sets that before replaying; see replayLegalOptions).
   * A setup move is any move the rules define, by either side, whatever the
   * mode allows (rules 1.0, Notation). Replaying a move the rules refuse
   * would give a board no game reaches, and skipping it would leave the
   * board out of step with the record for every move after it, so either
   * one throws.
   *
   * Unchecked (a record that does not say its rules version), the move only
   * has to read on its board: each source square holds a piece, and the
   * reader refuses a piece letter, x, w, ep or promotion letter the board
   * contradicts. A letterless promotion leaves the pawn on its last rank
   * (qc-core boardAfterQuantumMove).
   */
  private replayOneMove(gameData: QChessGameData, ms: string, kind: "setup" | "history", checked: boolean): QChessGameData {
    const options = kind === "setup" ? SETUP_LEGAL_OPTIONS : this.replayLegalOptions();
    // A record writes its piece and promotion letters in the mover's case
    // (rules 1.0, Notation and Promotion). A checked record that does not is
    // refused; an unchecked one is read with the letters put right, and kept
    // that way below.
    const text = lettersInMoversCase(gameData, ms);
    if (checked && text.trim() !== ms.trim()) {
      const which = promotionInMoversCase(gameData, ms).trim() !== ms.trim() ? "promotion" : "piece";
      throw new ReplayRefusedError(kind, ms, gameData.board.ply, `its ${which} letter is not in the mover's case`);
    }
    const move = checked ? legalMoveOn(gameData, text, options) : readOnBoard(gameData, text);
    if (!move) throw new ReplayRefusedError(kind, ms, gameData.board.ply);
    // A game move's riders must be ones this game's mode allows; a setup
    // move may carry any the rules define.
    const refusal = checked && kind === "history" ? this.rulesetRefusal(moveToChoice(move)) : null;
    if (refusal) throw new ReplayRefusedError(kind, ms, gameData.board.ply, refusal);

    const captured = capturedPieceOf(gameData, move);
    const quantumResult = this.quantum.applyMove(move);
    // A checked record says what was played: .m exactly on a move that
    // measured, with an outcome that could happen there (rules 1.0, A
    // move's own measurement). The simulator has run the move by now, so a
    // refusal leaves it out of step; initializeFromPosition's callers start
    // over from the starting position after any throw.
    if (checked) {
      const outcomeOff = quantumResult.measured && (quantumResult.applied ? 1 : 0) !== move.measurementOutcome;
      if (quantumResult.measured !== move.doesMeasurement || outcomeOff) {
        const reason = !move.doesMeasurement
          ? "the move measures, and the record gives no outcome"
          : !quantumResult.measured
            ? "the record gives an outcome to a move that measures nothing"
            : `the recorded outcome .m${move.measurementOutcome} could not happen there`;
        throw new ReplayRefusedError(kind, ms, gameData.board.ply, reason);
      }
    }
    const nextData = boardAfterQuantumMove(gameData, move, quantumResult.applied, this.quantum);

    // An unchecked record is rewritten to carry .m exactly on a move that
    // measured, with the outcome played, so it says what was played, not
    // what was asked. A recorded outcome whose chance is at or below
    // PROBABILITY_EPSILON gives the other one, a measuring move recorded
    // without .m gets the outcome drawn, and a .m on a move that does not
    // measure is dropped. A checked record already reads this way. The mark
    // goes before the phase rider, the grammar's order.
    const mark = quantumResult.measured ? (quantumResult.applied ? ".m1" : ".m0") : "";
    const played = text.trim().replace(/\.m[01]/, "").replace(/(\.p\d+)?$/, `${mark}$1`);
    nextData.position.history = [...gameData.position.history, played];
    this.moveHistory.push(quantumResult.applied
      ? {
          moveString: played, notation: played,
          ply: gameData.board.ply,
          wasBlocked: false,
          wasMeasurement: quantumResult.measured,
          measurementPassed: quantumResult.measured ? true : undefined,
          ...(captured ? { capturedPiece: captured } : {})
        }
      : {
          moveString: played, notation: played,
          ply: gameData.board.ply,
          wasBlocked: true, wasMeasurement: true, measurementPassed: false
        });

    return nextData;
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /** Build a read-only view of the current game state with all legal moves. */
  getView(ignoreTurnOrder?: boolean): QCEngineView {
    const opts: LegalTargetOptions = legalTargetOptions(ignoreTurnOrder, this.rules);
    return viewWithPairs({
      gameData: this.gameData,
      sideToMove: this.gameData.board.ply % 2 === 0 ? "white" : "black",
      legalMoves: buildLegalMoveSet(this.gameData, opts),
      moveHistory: this.moveHistory,
      quantumEnabled: this.rules.quantumEnabled,
      rules: this.rules
    }, this.quantum, () => this.gameData);
  }

  /** Get current game data (mutable -- use with care). */
  getGameData(): QChessGameData {
    return this.gameData;
  }

  /** Get a clone of the current game data. */
  cloneGameData(): QChessGameData {
    return cloneGameData(this.gameData);
  }

  /** Get the quantum adapter. */
  getQuantum(): QuantumChessAdapter {
    return this.quantum;
  }

  /** Get the move history. */
  getMoveHistory(): readonly QCMoveRecord[] {
    return this.moveHistory;
  }

  /** Get move history as raw move strings (for replay). */
  getMoveStrings(): string[] {
    return this.moveHistory.map((r) => r.moveString);
  }

  /** Check for king capture ("draw" = mutual annihilation). */
  checkWinCondition(): "white_win" | "black_win" | "draw" | null {
    return detectKingCapture(this.gameData);
  }

  /** Whether the side to move has any legal move, under this game's rules and turn order. */
  hasLegalMove(): boolean {
    return positionHasLegalMove(this.gameData, this.legalOptions());
  }

  /**
   * How the game ends after the move just played, or null if it goes on: the
   * one ending check every way a game is played shares (qc-core
   * gameEnding.ts). `capturedPiece` is what stood on the move's target.
   * A "measure" ending is the caller's to run with measureForEnding.
   */
  gameEndingAfterMove(capturedPiece: string, winConditions = true): GameEnding | null {
    return endingAfterMove(this.gameData, capturedPiece, { legal: this.legalOptions(), winConditions });
  }

  /** The fifty-move or repetition rule, if the position has reached one. */
  measuredEndingRule(): MeasuredEndingRule | null {
    return measuredEndingRuleReached(this.gameData);
  }

  /**
   * End the game the way the fifty-move and repetition rules do: measure
   * every square in superposition, then read the winner off the kings left.
   * The outcomes are random, so only the party that decides the game may
   * call this, never a client whose server decides it.
   */
  measureForEnding(recorded?: readonly EndingMeasurement[]): "white_win" | "black_win" | "draw" {
    // A position replayed with its recorded ending is measured already.
    if (!this.gameData.position.endingMeasurement) {
      // Recorded outcomes are a record's, so they are held to it: one the
      // position can't give is refused, not redrawn.
      this.gameData = recorded
        ? measureWholeBoard(this.gameData, this.quantum, recorded, true)
        : measureWholeBoard(this.gameData, this.quantum);
    }
    return measuredEndingResult(this.gameData);
  }

  /**
   * Force every measurement's outcome. The engine forces an outcome only
   * when the position can produce it; otherwise it draws, which always
   * gives the other outcome. `refuseImpossible` refuses the move instead,
   * leaving the position as it was: the sandbox's rule. Recorded and
   * server-decided outcomes, puzzles and search keep the draw.
   */
  setForceMeasurement(mode: MeasurementForceMode, options: { refuseImpossible?: boolean } = {}): void {
    this.forceMeasurement = mode;
    this.refuseImpossibleForcing = mode !== "random" && options.refuseImpossible === true;
  }

  /** Turn order and the split/merge gates, as the legal move set applies them. */
  private legalOptions(): LegalTargetOptions {
    return legalTargetOptions(this._ignoreTurnOrder, this.rules);
  }

  setIgnoreTurnOrder(ignore: boolean): void {
    this._ignoreTurnOrder = ignore;
    if (ignore) this.historyMayBeOutOfTurn = true;
  }

  /**
   * Let replays take game moves out of turn, leaving turn order on for new
   * moves. For an engine that replays a copy of a position another engine
   * already played (a search explorer, its forks and samples), which may come
   * from a sandbox game with turn order off.
   */
  acceptHistoryOutOfTurn(): void {
    this.historyMayBeOutOfTurn = true;
  }

  /**
   * The options a replayed game move is checked under. Once turn order has
   * been off, the history may hold moves out of turn that were legal when
   * played, so a replay ignores turn order even after a sandbox turns it
   * back on.
   */
  private replayLegalOptions(): LegalTargetOptions {
    return legalTargetOptions(this._ignoreTurnOrder || this.historyMayBeOutOfTurn, this.rules);
  }

  // -------------------------------------------------------------------------
  // Move execution
  // -------------------------------------------------------------------------

  /**
   * Apply a move through the quantum adapter. Returns null when the sandbox
   * forced an outcome the position cannot produce: the engine drew the
   * other one, which collapses the state, and then ran the projection over
   * the whole board. executeMove undoes the move through the adapter, whose
   * frames copy the state before a projection, so nothing changes.
   */
  private applyQuantumMove(move: QChessMove): QuantumMoveResult | null {
    const isForced = this.forceMeasurement !== "random";
    if (isForced) applyMeasurementForcing(move, this.forceMeasurement);

    const result = this.quantum.applyMove(move);

    if (
      this.refuseImpossibleForcing && move.doesMeasurement && result.measured &&
      result.measurementPassed !== undefined && (result.measurementPassed ? 1 : 0) !== move.measurementOutcome
    ) {
      return null;
    }

    return result;
  }

  /**
   * Execute a move choice against the current game state.
   * This is the primary move execution method used by QCMatchRunner.
   */
  executeMove(choice: QCMoveChoice): QCMoveExecutionResult {
    const ruleError = this.rulesetRefusal(choice);
    if (ruleError) {
      return {
        success: false,
        gameData: this.gameData,
        moveRecord: { moveString: "", notation: "", ply: this.gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: "",
        error: ruleError,
        refusal: "ruleset"
      };
    }

    // Save undo entry BEFORE executing — always capture bookkeeping
    // and record quantum operations for reverse undo.
    const undoEntry: EngineUndoEntry = {
      gameData: cloneGameData(this.gameData),
      moveHistoryLength: this.moveHistory.length,
      adapterBookkeeping: this.quantum.captureBookkeeping(),
    };

    // Start recording quantum operations for undo
    this.quantum.startRecording();

    const phaseQuarters = normalizePhaseQuarters(choice.phaseQuarters);
    let result: QCMoveExecutionResult;
    try {
      switch (choice.type) {
        case "standard":
          result = this.executeStandardMove(choice.from, choice.to, choice.promotion, phaseQuarters);
          break;
        case "split":
          result = this.executeSplitMove(
            choice.from, choice.targetA, choice.targetB, phaseQuarters, normalizeSplitShare(choice.splitShare)
          );
          break;
        case "merge":
          result = this.executeMergeMove(
            choice.sourceA, choice.sourceB, choice.to, phaseQuarters, normalizeSplitShare(choice.splitShare)
          );
          break;
      }
    } catch (err) {
      // The simulator threw part way through the move. The move size limit
      // refuses every move whose state could pass the simulator's cap, so
      // this is a defect; it stays an error. Undo what the move did first:
      // left as it was, the simulator holds a move the game never played,
      // and the next move runs on it. A WebAssembly exception reaches here
      // as a bare number, so it is wrapped in an Error. The undo can throw
      // too (it ran out of the memory the move had, game 403 of the
      // reference bot's strength run, 2026-11-10), and its throw would
      // otherwise reach the caller as a bare number with no word of the
      // move.
      try {
        this.quantum.undoRecordedOps(this.quantum.stopRecording());
        this.quantum.restoreBookkeeping(undoEntry.adapterBookkeeping);
      } catch (undoErr) {
        throw new Error(
          `QCEngine.executeMove: the simulator failed part way through the move (${thrownText(err)}), and undoing it failed too (${thrownText(undoErr)}); the simulator no longer holds the game's position`,
          { cause: undoErr },
        );
      }
      this.gameData = undoEntry.gameData;
      this.moveHistory.length = undoEntry.moveHistoryLength;
      if (err instanceof Error) throw err;
      throw new Error(`QCEngine.executeMove: the simulator failed part way through the move (${thrownText(err)}); the move was undone`, { cause: err });
    }

    const recordedOps = this.quantum.stopRecording();
    if (result.success) {
      undoEntry.recordedOps = recordedOps;
      this.undoStack.push(undoEntry);
    } else {
      // Move failed — reverse any partial operations, then release the
      // bookkeeping snapshot too. Undoing only the recorded ops leaves the
      // snapshot unmatched, and an unmatched snapshot is never released by
      // the adapter: a search that rejects many moves would leak one per
      // rejection. We don't peek inside either handle (their shapes are
      // adapter-specific); the adapter is responsible for handling the
      // "nothing to undo" case as a no-op. A move refused for an impossible
      // forced outcome comes here too: it drew the other outcome and ran the
      // projection after it, and the adapter's frames undo both exactly,
      // since they copy the state before a projection.
      this.quantum.undoRecordedOps(recordedOps);
      this.quantum.restoreBookkeeping(undoEntry.adapterBookkeeping);
    }
    return result;
  }

  /**
   * Undo the last move, restoring the quantum state exactly.
   * Returns true if undo succeeded, false if nothing to undo.
   *
   * The adapter reverses the move in place. Gates are replayed backwards,
   * which is exact because unitaries invert. A projection has no inverse
   * (a measurement, or the projection after every move that settles a
   * square within PROBABILITY_EPSILON of empty or full), so the adapter
   * copies the state before the move's first projection and puts the copy
   * back on undo; see QCGame's undo frames.
   */
  undoMove(): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;

    // We trust the adapter's undoRecordedOps to no-op when nothing
    // needs undoing; the shape of entry.recordedOps is opaque to us.
    if (entry.recordedOps !== undefined) {
      try {
        this.quantum.undoRecordedOps(entry.recordedOps);
      } catch (err) {
        throw new Error(
          `QCEngine.undoMove: the simulator failed undoing the move (${thrownText(err)}); it no longer holds the game's position`,
          { cause: err },
        );
      }
    }

    // Restore adapter bookkeeping (per-square quantum property slots, etc.).
    // A throw from the simulator is a bare number, so it gets the same words
    // as a failed undo of the gates.
    try {
      this.quantum.restoreBookkeeping(entry.adapterBookkeeping);
    } catch (err) {
      throw new Error(
        `QCEngine.undoMove: the simulator failed undoing the move (${thrownText(err)}); it no longer holds the game's position`,
        { cause: err },
      );
    }

    // Restore engine state
    this.gameData = entry.gameData;
    this.moveHistory.length = entry.moveHistoryLength;

    return true;
  }

  /** Number of moves that can be undone. */
  get undoDepth(): number {
    return this.undoStack.length;
  }

  /**
   * Make every executed move permanent: release the adapter's undo state
   * and drop the stack. Call this once a move can no longer be taken back
   * (a committed game move). Without it the adapter's undo state grows for
   * the whole game, and the retired quantum properties it pins grow with it.
   *
   * Committing the oldest entry releases every entry above it, so one call
   * covers the whole stack.
   */
  commitUndoStack(): void {
    const oldest = this.undoStack[0];
    if (oldest) this.quantum.commitBookkeeping(oldest.adapterBookkeeping);
    this.undoStack = [];
  }

  /**
   * Why the active ruleset forbids a choice, or null when it allows it: a
   * phase rotation or a share the ruleset has no switch for, or a split or
   * merge under a ruleset without them. Such a choice is not a legal move.
   * The legal move set is gated on the move kinds the same way; the riders
   * are on the choice alone, so the match and the environment ask here, and
   * executeMove refuses again for callers that skip them.
   */
  rulesetRefusal(choice: QCMoveChoice): string | null {
    const phaseQuarters = normalizePhaseQuarters(choice.phaseQuarters);
    if (phaseQuarters && !(this.rules.quantumEnabled && this.rules.allowPhaseRotation)) {
      return "Phase rotation is not allowed by the active ruleset.";
    }
    if (phaseQuarters && !isWholeQuarterPhase(phaseQuarters) && !this.rules.phaseAnyAngle) {
      return "The active ruleset only allows phase rotations in quarter turns.";
    }
    if (
      (choice.type === "split" || choice.type === "merge") &&
      choice.splitShare !== undefined &&
      !isSpellableSplitShare(choice.splitShare)
    ) {
      return `Split strength is the share sent to the first square, a whole percent from 1 to ${SPLIT_SHARE_SCALE - 1}.`;
    }
    if (
      (choice.type === "split" || choice.type === "merge") &&
      normalizeSplitShare(choice.splitShare) !== undefined &&
      !this.rules.allowSplitStrength
    ) {
      return "Split strength is not allowed by the active ruleset.";
    }
    if (choice.type === "split" && !(this.rules.quantumEnabled && this.rules.allowSplit)) {
      return "Split moves are not allowed by the active ruleset.";
    }
    if (choice.type === "merge" && !(this.rules.quantumEnabled && this.rules.allowMerge)) {
      return "Merge moves are not allowed by the active ruleset.";
    }
    return null;
  }

  /**
   * Refuse a move the simulator might not finish: its bound on the entangled
   * state during the move is past the simulator's cap. This is the game's
   * safeguard, not a rule (see qc-core moveSizeLimit.ts).
   */
  private stateSizeRefusal(move: QChessMove): string | null {
    const cap = this.quantum.maxStateSize();
    if (this.quantum.stateSizeBound(move) <= cap) return null;
    return moveSizeLimitMessage(cap);
  }

  private executeStandardMove(
    source: number,
    target: number,
    promotionPiece?: string,
    phaseQuarters = 0
  ): QCMoveExecutionResult {
    const gameData = this.gameData;
    const movingPiece = gameData.board.pieces[source];
    const moverWasSuperposed = !isFullProbability(gameData.board.probabilities[source]);
    const promoSuffix = promotionPiece
      ? (movingPiece === movingPiece.toUpperCase() ? promotionPiece.toUpperCase() : promotionPiece.toLowerCase())
      : "";
    const squares = `${indexToSquareName(source)}-${indexToSquareName(target)}`;
    const move = legalMoveOn(gameData, `${squares}${promoSuffix}`, this.legalOptions(), { riders: { phaseQuarters } });
    // The reader decides en passant from the board; the record marks the
    // move it made. An en passant never promotes, so ep and a letter never meet.
    const isEnPassant = move?.type === MoveType.PawnEnPassant;
    const moveString = `${squares}${isEnPassant ? "ep" : ""}${promoSuffix}`;

    if (!move) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: ""
      };
    }

    // A legal slide can only have superposed occupants strictly between
    // source and target (a full piece there makes it illegal), so occupancy
    // on the path means the exclusion measurement had something to
    // interrogate.
    const pathHadSuperposedPiece =
      move.type === MoveType.Slide &&
      slidePathSquares(source, target).some((sq) => {
        const p = gameData.board.probabilities[sq];
        return !isEmptyProbability(p) && !isFullProbability(p);
      });

    const sizeRefusal = this.stateSizeRefusal(move);
    if (sizeRefusal) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: "",
        error: sizeRefusal,
        refusal: "size_limit"
      };
    }

    const quantumResult = this.applyQuantumMove(move);
    if (!quantumResult) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: "",
        error: `Forced measurement m${move.measurementOutcome} is impossible here. Change the forced outcome and try again.`,
        refusal: "impossible_outcome"
      };
    }

    let measurementText = "";
    if (quantumResult.measured) {
      measurementText = quantumResult.applied
        ? "Measured \u2713 \u2192 move applied"
        : "Measured \u2717 \u2192 no-op turn";
    }

    if (!quantumResult.applied) {
      if (quantumResult.measured) {
        const next = boardAfterQuantumMove(gameData, move, false, this.quantum);
        // A failed move is written as played, riders and all (rules 1.0,
        // Notation): its phase changes nothing on outcome 0, but the record
        // names the move the player made.
        const failedNotation = `${moveString}.m0${formatRiderSuffix(move)}`;
        next.position.history = [...gameData.position.history, failedNotation];

        const record: QCMoveRecord = {
          moveString: failedNotation,
          notation: failedNotation,
          ply: gameData.board.ply,
          wasBlocked: true,
          wasMeasurement: true,
          measurementPassed: false,
          moverWasSuperposed,
          probabilitiesAfter: [...next.board.probabilities]
        };
        this.gameData = next;
        this.moveHistory.push(record);
        return { success: true, gameData: next, moveRecord: record, measurementText };
      }
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText
      };
    }

    const nextData = boardAfterQuantumMove(gameData, move, true, this.quantum);

    const appliedNotation = `${quantumResult.measured ? `${moveString}.m1` : moveString}${formatRiderSuffix(move)}`;
    nextData.position.history = [...gameData.position.history, appliedNotation];
    const record: QCMoveRecord = {
      moveString: appliedNotation,
      notation: appliedNotation,
      ply: gameData.board.ply,
      wasBlocked: false,
      wasMeasurement: quantumResult.measured,
      measurementPassed: quantumResult.measured ? true : undefined,
      moverWasSuperposed,
      capturedPiece: capturedPieceOf(gameData, move),
      slidThroughSuperposed:
        pathHadSuperposedPiece && quantumResult.measured ? true : undefined,
      probabilitiesAfter: [...nextData.board.probabilities]
    };
    this.gameData = nextData;
    this.moveHistory.push(record);
    return { success: true, gameData: nextData, moveRecord: record, measurementText };
  }

  private executeSplitMove(
    source: number,
    firstTarget: number,
    secondTarget: number,
    phaseQuarters = 0,
    splitShare?: number
  ): QCMoveExecutionResult {
    const gameData = this.gameData;

    if (firstTarget === secondTarget) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString: "", notation: "", ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: ""
      };
    }

    const moveString = `${indexToSquareName(source)}^${indexToSquareName(firstTarget)}${indexToSquareName(secondTarget)}`;
    const move = legalMoveOn(gameData, moveString, this.legalOptions(), { riders: { phaseQuarters, splitShare } });
    if (!move) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: ""
      };
    }

    const sizeRefusal = this.stateSizeRefusal(move);
    if (sizeRefusal) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: "",
        error: sizeRefusal,
        refusal: "size_limit"
      };
    }

    const quantumResult = this.applyQuantumMove(move);
    if (!quantumResult) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: "",
        error: `Forced measurement m${move.measurementOutcome} is impossible here. Change the forced outcome and try again.`,
        refusal: "impossible_outcome"
      };
    }

    const measurementText = quantumResult.measured
      ? (quantumResult.applied ? "Measured \u2713 \u2192 move applied" : "Measured \u2717 \u2192 no-op turn")
      : "";

    if (!quantumResult.applied) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText
      };
    }

    const nextData = boardAfterQuantumMove(gameData, move, true, this.quantum);

    // A split never measures (rules 1.0, A move's own measurement), and its notation has
    // no place for an outcome.
    if (quantumResult.measured) throw new Error(`QCEngine: the simulator measured the split ${moveString}`);
    const splitNotation = `${moveString}${formatRiderSuffix(move)}`;
    nextData.position.history = [...gameData.position.history, splitNotation];
    const record: QCMoveRecord = {
      moveString: splitNotation,
      notation: splitNotation,
      ply: gameData.board.ply,
      wasBlocked: false,
      wasMeasurement: quantumResult.measured,
      measurementPassed: quantumResult.measured ? true : undefined,
      probabilitiesAfter: [...nextData.board.probabilities]
    };
    this.gameData = nextData;
    this.moveHistory.push(record);
    return { success: true, gameData: nextData, moveRecord: record, measurementText };
  }

  private executeMergeMove(
    sourceA: number,
    sourceB: number,
    target: number,
    phaseQuarters = 0,
    splitShare?: number
  ): QCMoveExecutionResult {
    const gameData = this.gameData;
    const moveString = `${indexToSquareName(sourceA)}${indexToSquareName(sourceB)}^${indexToSquareName(target)}`;
    const move = legalMoveOn(gameData, moveString, this.legalOptions(), { riders: { phaseQuarters, splitShare } });
    if (!move) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: ""
      };
    }

    const sizeRefusal = this.stateSizeRefusal(move);
    if (sizeRefusal) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: "",
        error: sizeRefusal,
        refusal: "size_limit"
      };
    }

    const quantumResult = this.applyQuantumMove(move);
    if (!quantumResult) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText: "",
        error: `Forced measurement m${move.measurementOutcome} is impossible here. Change the forced outcome and try again.`,
        refusal: "impossible_outcome"
      };
    }

    const measurementText = quantumResult.measured
      ? (quantumResult.applied ? "Measured \u2713 \u2192 move applied" : "Measured \u2717 \u2192 no-op turn")
      : "";

    if (!quantumResult.applied) {
      return {
        success: false,
        gameData,
        moveRecord: { moveString, notation: moveString, ply: gameData.board.ply, wasBlocked: false, wasMeasurement: false },
        measurementText
      };
    }

    const nextData = boardAfterQuantumMove(gameData, move, true, this.quantum);

    // A merge never measures (rules 1.0, A move's own measurement), and its notation has
    // no place for an outcome.
    if (quantumResult.measured) throw new Error(`QCEngine: the simulator measured the merge ${moveString}`);
    const mergeNotation = `${moveString}${formatRiderSuffix(move)}`;
    nextData.position.history = [...gameData.position.history, mergeNotation];
    const record: QCMoveRecord = {
      moveString: mergeNotation,
      notation: mergeNotation,
      ply: gameData.board.ply,
      wasBlocked: false,
      wasMeasurement: quantumResult.measured,
      measurementPassed: quantumResult.measured ? true : undefined,
      probabilitiesAfter: [...nextData.board.probabilities]
    };
    this.gameData = nextData;
    this.moveHistory.push(record);
    return { success: true, gameData: nextData, moveRecord: record, measurementText };
  }
}
