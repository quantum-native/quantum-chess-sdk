import { CLASSICAL_START_FEN, clockRuns, isOutOfTime, spendClock, withIncrement, type EndingMeasurement, type GameEnding } from "./core";
import type { QuantumChessAdapter } from "./quantum";
import { isSimulatorMemoryFailure, QCEngine } from "./engine";
import { createLazyStackExplorer, type QuantumAdapterFactory } from "./stack-explorer";
import { IllegalMoveAnswer, choiceMoveString, describeValue, isLegalChoice, readChoice, type ReadAnswer } from "./move-choice";
import { exactPassProbability } from "./outcome-odds";
import { publicRecord, publicResult, publicView } from "./public-surface";
import type {
  QCMatchConfig,
  QCMatchEvent,
  QCGameResult,
  AppGameDiagnostics,
  AppGameResult,
  QCMoveChoice,
  QCLegalMove,
  QCClock,
  AppEngineView,
  QCEngineView,
  QCExplorer,
  QCForcedOutcome,
  QCMoveExecutionResult,
  QCMoveMeta
} from "./types";
import { standardMoves } from "./legal-moves";
import { humanSeat } from "./human-player";
import { QCBotError } from "./adapters/bot-protocol";

/**
 * Ply cap for games with no human in them (bot-vs-bot runs, tournaments, AI
 * vs AI in the app), which have no player to stop a game that wanders. It is
 * not a rule of quantum chess: a game a person plays has no cap, and the
 * runner applies one only when the config asks for it. Like every ply the
 * SDK takes, it is a ply from the starting FEN: playMatch's default cap,
 * and the plies of play a caller adds to its start's ply (positionPly).
 */
export const BOT_MATCH_MAX_PLY = 500;

/** Awaited at each event; its error ends the run by rejecting it (see playMatch's onEvent). */
export type QCMatchEventHandler = (event: QCMatchEvent) => void | Promise<void>;

/** The sandbox settings a running match plays under. */
export interface QCSandboxSettings {
  ignoreTurnOrder: boolean;
  forceMeasurement: "random" | "m0" | "m1";
  respectWinCondition: boolean;
}

/** What the race against an abort gives when the abort wins. */
const ABORTED: unique symbol = Symbol("aborted");
/** The longest delay setTimeout keeps. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The answer to a turn whose player's time ran out before it came. */
const OUT_OF_TIME: unique symbol = Symbol("out of time");

/** A program's refusals, or the engine's failures, in a row that stop the match. */
const MAX_CONSECUTIVE_ERRORS = 3;

/**
 * How a match ended, as its loop found it; settle() makes the result. A
 * rules ending, a player's loss, or a stop with the result it gives. An
 * error, when there is one, goes to the caller before the result.
 */
type MatchEnd =
  | { kind: "rules"; ending: GameEnding; recorded: readonly EndingMeasurement[] | undefined }
  | {
      kind: "loss";
      loser: "white" | "black";
      reason: QCGameResult["reason"];
      diagnostics?: AppGameDiagnostics;
      error?: { ply: number; message: string };
    }
  | {
      kind: "stop";
      result: QCGameResult["result"];
      reason: QCGameResult["reason"];
      diagnostics?: AppGameDiagnostics;
      error?: { ply: number; message: string };
    };

const ABORT: MatchEnd = { kind: "stop", result: null, reason: "abort" };

/** What a player returned, for a message: as describeValue writes it, cut at 200 characters. */
function shown(value: unknown): string {
  const text = describeValue(value);
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
}

/**
 * A loss by an illegal move. The error event and the result's errorMessage
 * say the same: the player's name and what it returned.
 */
function illegalMoveLoss(color: "white" | "black", ply: number, message: string, attemptedMove: string): MatchEnd {
  return {
    kind: "loss",
    loser: color,
    reason: "illegal_move",
    diagnostics: { faultPlayer: color, failureClass: "execution_failure", errorMessage: message, attemptedMove },
    error: { ply, message },
  };
}

/** What one turn came to. */
type TurnOutcome =
  | { kind: "move" }
  | { kind: "refusal" }
  | { kind: "failure"; end: MatchEnd }
  | { kind: "timeout"; loser: "white" | "black" }
  | { kind: "abort" };

/**
 * Drives a game between two QCPlayers. Manages turn order, time control,
 * win detection, and event streaming. Works for all game modes --
 * sandbox, vs_ai, online, correspondence, AI vs AI, spectate.
 */
export class QCMatchRunner {
  private readonly config: QCMatchConfig;
  private engine: QCEngine | null = null;
  private aborted = false;
  private abortWaiters: Array<() => void> = [];

  /**
   * The sandbox settings in force, or null outside the sandbox. They start
   * from config.sandbox and setSandboxSettings changes them while the match
   * runs; the engine and every ending check read them from here.
   */
  private sandbox: QCSandboxSettings | null = null;
  /** Bumped on every settings change, so a turn can tell its view went stale. */
  private sandboxVersion = 0;
  private sandboxWaiters: Array<() => void> = [];
  /** config.sandbox.liveSettings: the host may call setSandboxSettings. */
  private sandboxLive = false;
  /**
   * Set when the win condition is turned on: the position may already be
   * an ending, which the next ending check calls.
   */
  private standingEndingCheck = false;
  /** The rules' ending the engine last gave for the position, or null. */
  private calledEnding: GameEnding | null = null;
  /** Set when the match's result is made, so it is made only once. */
  private settled = false;
  /** The sides the start reached, its initialize called or passed over: only they are told the game is over. */
  private readonly reached = new Set<"white" | "black">();
  /** The players have been told the game is over, once per match. */
  private told = false;
  /** The side to move's refusals, or the engine's failures, in a row. */
  private consecutiveErrors = 0;
  /**
   * The moves refused or failed on this turn, as legal-list move strings in
   * the order they were refused, each once; the view of a turn asked again
   * carries them. Cleared when a move is played.
   */
  private refusedThisTurn: string[] = [];
  /**
   * The start's recorded ending measurement, if it has one: the position's
   * standing ending is measured to it instead of drawn again.
   */
  private startEndingMeasurement: readonly EndingMeasurement[] | undefined;
  /** Outcomes the match's owner fixed with forceOutcomeAt, by ply. */
  private ownerOutcomes = new Map<number, QCForcedOutcome>();
  /**
   * What the match's players said about their moves, by the move's place in
   * the engine's history. The engine's records stay without it, so a
   * player's view never shows its opponent's; the move events and the
   * result's history carry it.
   */
  private moveMeta = new Map<number, QCMoveMeta>();

  // Time tracking
  private whiteMs = 0;
  private blackMs = 0;
  private turnStartedAt = 0;

  constructor(config: QCMatchConfig) {
    this.config = config;
  }

  /**
   * Run the match to completion. Initializes and runs the game loop.
   * `adapterFactory` makes the simulations of the explorers the players
   * are given.
   */
  async run(
    quantum: QuantumChessAdapter,
    adapterFactory: QuantumAdapterFactory,
    onEvent?: QCMatchEventHandler
  ): Promise<AppGameResult> {
    this.initialize(quantum);
    return this.runLoop(adapterFactory, onEvent);
  }

  /**
   * Initialize the engine and position. Synchronous.
   * Called by MatchBridge before the game loop so the initial board state is
   * available immediately (no await needed for display updates).
   */
  initialize(quantum: QuantumChessAdapter): void {
    const { config } = this;
    this.aborted = false;
    const engine = new QCEngine(quantum, config.rules);
    this.engine = engine;

    const position = config.startingPosition
      ?? { startingFen: CLASSICAL_START_FEN, history: [] };
    // A sandbox's history may hold moves played with turn order off, now or
    // before its switch went back on (an undo restarts the match), so its
    // replay ignores turn order. applySandboxToEngine then sets the switch
    // as the match plays it.
    if (config.sandbox) engine.setIgnoreTurnOrder(true);
    const { endingMeasurement, ...moves } = position;
    engine.initializeFromPosition(moves);
    this.startEndingMeasurement = endingMeasurement;

    this.sandbox = config.sandbox
      ? {
          ignoreTurnOrder: config.sandbox.ignoreTurnOrder ?? false,
          forceMeasurement: config.sandbox.forceMeasurement ?? "random",
          respectWinCondition: config.sandbox.respectWinCondition ?? false,
        }
      : null;
    this.sandboxLive = config.sandbox?.liveSettings ?? false;
    this.sandboxVersion = 0;
    // The endings are checked at the start, after any setup moves, and after
    // every move (rules 1.0, End of the game). Before the first turn that is
    // the starting position, or the position after the history this match
    // starts from: a start with no king, or with the fifty-move counter at
    // 100 or more, ends before anyone moves.
    this.standingEndingCheck = true;
    this.calledEnding = null;
    this.settled = false;
    this.reached.clear();
    this.told = false;
    this.ownerOutcomes.clear();
    this.moveMeta.clear();
    this.applySandboxToEngine();

    if (config.timeControl) {
      this.whiteMs = config.clocks?.whiteMs ?? config.timeControl.initialSeconds * 1000;
      this.blackMs = config.clocks?.blackMs ?? config.timeControl.initialSeconds * 1000;
    }
  }

  /** Run the game loop after initialize(). */
  async runLoop(
    adapterFactory: QuantumAdapterFactory,
    onEvent?: QCMatchEventHandler
  ): Promise<AppGameResult> {
    // `aborted` is cleared by initialize(), not here: an abort() that comes
    // between initialize() and this loop must stop the match.
    try {
      const end = await this.play(adapterFactory, onEvent);
      return await this.settle(end, onEvent);
    } catch (err) {
      // A match the caller's onEvent (or anything else) stopped with an
      // error still ends for its players: each one the start reached is told
      // it was stopped, so a bot player closes what its match opened.
      if (!this.told) {
        try {
          this.tellPlayers(this.resultOf(null, "abort"));
        } catch (tellErr) {
          console.error("[QCMatchRunner] Could not tell the players a stopped match is over:", (tellErr as Error)?.message ?? String(tellErr));
        }
      }
      throw err;
    }
  }

  /**
   * The match's one loop, which returns how it ended. Each time round it
   * asks the engine for the rules' ending first, then looks for an abort,
   * then starts the next player or plays a turn. So a position that is over
   * ends as it is, whatever an abort or a player's notification does.
   */
  private async play(adapterFactory: QuantumAdapterFactory, onEvent: QCMatchEventHandler | undefined): Promise<MatchEnd> {
    const { config } = this;
    const engine = this.engine!;
    const maxPly = config.maxPly ?? Number.POSITIVE_INFINITY;
    const toStart: (readonly [QCMatchConfig["white"], "white" | "black"])[] = [
      [config.white, "white"],
      [config.black, "black"],
    ];
    // A start that is over before the players have started. Both are still
    // started, so each one's onGameOver follows its initialize; an abort
    // stops the starting, and a player that fails to start loses nothing.
    // A player the abort stops before the start reaches it isn't told.
    let decided: MatchEnd | null = null;
    this.consecutiveErrors = 0;

    for (;;) {
      const ending: GameEnding | null = decided ? null : this.rulesEnding();
      if (ending) {
        const end: MatchEnd = { kind: "rules", ending, recorded: this.startEndingMeasurement };
        if (toStart.length === 0) return end;
        decided = end;
      }

      // An abort ends the match before a player is asked to start or to
      // move, as it does while one starts or chooses.
      if (this.aborted) return decided ?? ABORT;

      if (toStart.length > 0) {
        const [player, color] = toStart.shift()!;
        this.reached.add(color);
        // A player with nothing to start is passed over in the same tick, so
        // the first turn's chooseMove is asked as soon as runLoop runs.
        if (!player.initialize) continue;
        const started = await this.startPlayer(() => player.initialize!());
        if (started === "started") continue;
        if (started === "aborted") return decided ?? ABORT;
        const msg = (started.err as Error)?.message ?? String(started.err);
        if (decided) {
          console.error(`[QCMatchRunner] Player "${player.name}" threw during initialize, at a start that is already over:`, msg);
          continue;
        }
        if (this.aborted) return ABORT;
        // A player that can't start (a bot server that won't greet, an
        // engine that won't load) loses as one that throws on its turn
        // does, so a match always ends with a result.
        console.error(`[QCMatchRunner] Player "${player.name}" threw during initialize:`, msg);
        return {
          kind: "loss",
          loser: color,
          reason: "player_exception",
          diagnostics: {
            faultPlayer: color,
            failureClass: "player_exception",
            errorMessage: msg,
            errorStack: (started.err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
          },
          error: { ply: engine.getGameData().board.ply, message: `${player.name}: ${msg}` },
        };
      }
      if (decided) return decided;

      // The ply cap, after the position's own ending: a start that is over
      // has its ending even when it is at or past the cap, as an explorer's has.
      if (engine.getGameData().board.ply >= maxPly) return { kind: "stop", result: null, reason: "max_ply" };

      // A position with no legal move is over before anyone moves. With the
      // win condition on, the ending check has already caught it, after the
      // king and measured endings. With the win condition off a lab with
      // live settings calls no ending, not even this draw: the runner waits
      // for a setting to change (turn order off may give a move, or the win
      // condition on calls the draw) or for a stop. With fixed settings
      // nothing can change, so the game ends.
      if (!engine.hasLegalMove()) {
        if (this.winConditionsOn() || !this.sandboxLive) return { kind: "stop", result: "draw", reason: "no_legal_move" };
        await this.untilSandboxChange();
        continue;
      }

      const turn = await this.playTurn(adapterFactory, onEvent);
      switch (turn.kind) {
        case "move":
        case "refusal":
          continue;
        case "failure":
          return turn.end;
        case "timeout":
          return { kind: "loss", loser: turn.loser, reason: "timeout" };
        case "abort":
          return ABORT;
      }
    }
  }

  /**
   * The rules' ending of the position now, in the rules' order (a king
   * gone, then the fifty-move and repetition rules, then no legal move), or
   * null. The engine is asked once per position: at the start, after each
   * move, and after the win condition is turned on between moves; while the
   * win condition is off the question waits. A king gone is read against
   * the last move's capture, so one that move took is "king_capture" and
   * one gone earlier, or missing from the start, reads as "measurement".
   */
  private rulesEnding(): GameEnding | null {
    if (this.standingEndingCheck && this.winConditionsOn()) {
      this.standingEndingCheck = false;
      const engine = this.engine!;
      this.calledEnding = engine.gameEndingAfterMove(engine.getMoveHistory().at(-1)?.capturedPiece ?? ".");
    }
    return this.calledEnding;
  }

  /**
   * Start a player. An abort ends the wait at once: a bot server that never
   * greets or an engine that never loads can still be stopped, and its
   * answer, or its error, when it comes is dropped.
   */
  private async startPlayer(initialize: () => void | Promise<void>): Promise<"started" | "aborted" | { err: unknown }> {
    try {
      const started = Promise.resolve(initialize());
      started.catch(() => {});
      const answer = await Promise.race([started, this.untilAborted().then((): typeof ABORTED => ABORTED)]);
      return answer === ABORTED ? "aborted" : "started";
    } catch (err) {
      return { err };
    }
  }

  /**
   * One turn of the side to move: ask for its move, charge its clock, and
   * play the move, then tell the other side. It returns one outcome: a move
   * played, a refusal (the side is asked again), a failure that ends the
   * match, a timeout, or an abort.
   */
  private async playTurn(adapterFactory: QuantumAdapterFactory, onEvent: QCMatchEventHandler | undefined): Promise<TurnOutcome> {
    const { config } = this;
    const engine = this.engine!;
    const ply = engine.getGameData().board.ply;
    const isWhiteTurn = ply % 2 === 0;
    const activePlayer = isWhiteTurn ? config.white : config.black;
    // A person the app plays (human-player.ts), or null for a program.
    const seat = humanSeat(activePlayer);
    const inactivePlayer = isWhiteTurn ? config.black : config.white;
    const color: "white" | "black" = isWhiteTurn ? "white" : "black";

    // Build view with legal moves, under the settings in force now.
    const settingsVersion = this.sandboxVersion;
    let view = this.turnView(activePlayer);
    // The list the choice is checked against, kept here: the player holds
    // the view and could put another list on it.
    let legal = view.legalMoves;

    // Build clock: the host's live clocks when it keeps them, else ours
    const clock = config.clockSource ? config.clockSource(color) : this.buildClock(isWhiteTurn);
    this.turnStartedAt = Date.now();

    // An explorer at the game's position, for every seat. Lazy: the
    // replay into its simulation runs only if the player touches it, so
    // a person's seat and an engine that searches on its own board don't
    // pay for it on their clock.
    const explorer: QCExplorer = createLazyStackExplorer(engine, engine.getRules(), adapterFactory);

    // The time this call may take, when the clock runs on it: the side's
    // time left, from turnStartedAt, set before the player is called. Every
    // way the call ends is judged against it, so work the player does before
    // it returns a promise counts, and an answer or an error that comes once
    // the time is gone is a loss on time.
    const deadlineMs = config.timeControl && clockRuns(engine.getMoveHistory().length)
      ? (isWhiteTurn ? this.whiteMs : this.blackMs)
      : null;
    const pastDeadline = (): boolean => deadlineMs !== null && isOutOfTime(spendClock(deadlineMs, Date.now() - this.turnStartedAt));
    // The turn's own signal: aborted when the match gives the turn up, so a
    // player can stop the work it does for this turn and no other.
    const turn = new AbortController();
    // The one way a turn ends on time: its signal aborted, the side at zero.
    const outOfTime = (): TurnOutcome => {
      turn.abort();
      if (isWhiteTurn) this.whiteMs = 0;
      else this.blackMs = 0;
      return { kind: "timeout", loser: color };
    };
    let deadline: ReturnType<typeof setTimeout> | undefined;

    // Ask the active player for their move
    let answer: unknown;
    let turnMs: number;
    try {
      // An abort ends the match at once, without waiting for the player:
      // a player that never answers can still be stopped, and its time runs
      // out as it would on a clock. Its answer, or its error, when it comes
      // is dropped. A move returned as it is, not in a promise, is the
      // player's answer too.
      const asked = Promise.resolve(activePlayer.chooseMove(view, explorer, clock, turn.signal));
      asked.catch(() => {});
      const timeUp = deadlineMs === null
        ? new Promise<never>(() => {})
        : new Promise<typeof OUT_OF_TIME>((resolve) => {
          // A timer holds at most 2^31 - 1 ms, and a longer one fires at
          // once: a long time is waited for in steps.
          const wait = (ms: number) => {
            deadline = setTimeout(ms > MAX_TIMER_MS ? () => wait(ms - MAX_TIMER_MS) : () => resolve(OUT_OF_TIME), Math.min(ms, MAX_TIMER_MS));
          };
          // What is left of the time once the call has returned.
          wait(Math.max(0, deadlineMs - (Date.now() - this.turnStartedAt)));
        });
      const given = await Promise.race([asked, timeUp, this.untilAborted().then((): typeof ABORTED => ABORTED)]);
      if (given === ABORTED) {
        turn.abort();
        return { kind: "abort" };
      }
      // The time the call took, read once: what the clock is charged below.
      turnMs = Date.now() - this.turnStartedAt;
      if (given === OUT_OF_TIME || (deadlineMs !== null && isOutOfTime(spendClock(deadlineMs, turnMs)))) return outOfTime();
      answer = given;
    } catch (err) {
      // A stopped match has no winner, whatever its player did on the way
      // out. A player that rejects because the stop reached it too hasn't
      // lost.
      if (this.aborted) return { kind: "abort" };
      // An error that comes once the time is gone: the side has already
      // lost on time.
      if (pastDeadline()) return outOfTime();
      // A move string the position contradicts: an illegal move, as a move
      // object that isn't legal is.
      if (err instanceof IllegalMoveAnswer) {
        console.error(`[QCMatchRunner] Player "${activePlayer.name}" chose illegal move at ply ${ply}: ${err.moveString}`);
        return { kind: "failure", end: illegalMoveLoss(color, ply, `${activePlayer.name} chose illegal move: ${err.message}`, err.moveString) };
      }
      const msg = (err as Error)?.message ?? String(err);
      const diagnostics = {
        faultPlayer: color,
        errorMessage: msg,
        errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
      };
      const error = { ply, message: `${activePlayer.name}: ${msg}` };
      // A lookahead that ran the simulator out of memory ends the match
      // with no result: both players share one heap,
      // so the memory may be the other player's. A bot server's error is
      // the server's text, never this process's memory, whatever it says;
      // a RangeError from an argument check is the player's own mistake.
      if (!(err instanceof QCBotError) && isSimulatorMemoryFailure(err)) {
        console.error(`[QCMatchRunner] Player "${activePlayer.name}" ran the simulator out of memory during chooseMove:`, msg);
        return { kind: "failure", end: { kind: "stop", result: null, reason: "abort", diagnostics: { ...diagnostics, failureClass: "search_oom" }, error } };
      }
      console.error(`[QCMatchRunner] Player "${activePlayer.name}" threw during chooseMove:`, msg);
      return { kind: "failure", end: { kind: "loss", loser: color, reason: "player_exception", diagnostics: { ...diagnostics, failureClass: "player_exception" }, error } };
    } finally {
      clearTimeout(deadline);
      explorer.dispose();
    }

    // A stop that came as the answer did: the move is not played.
    if (this.aborted) return { kind: "abort" };

    // A player that returns nothing has offered no legal move. That is its
    // failure, as an illegal move is, and not a crash of the match.
    if (answer === null || typeof answer !== "object") {
      return { kind: "failure", end: illegalMoveLoss(color, ply, `${activePlayer.name} returned no move: ${shown(answer)}`, describeValue(answer)) };
    }

    // The choice is read once, here: what is checked and played is this
    // copy. A getter on it that throws is the player's error, as a throw
    // from chooseMove is; an object that isn't a move is an illegal move,
    // as nothing at all is.
    let read: ReadAnswer;
    try {
      read = readChoice(answer);
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      console.error(`[QCMatchRunner] Player "${activePlayer.name}" returned a move that threw as it was read:`, msg);
      return {
        kind: "failure",
        end: {
          kind: "loss",
          loser: color,
          reason: "player_exception",
          diagnostics: { faultPlayer: color, failureClass: "player_exception", errorMessage: msg, errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n") },
          error: { ply, message: `${activePlayer.name}: ${msg}` },
        },
      };
    }
    if ("notAMove" in read) {
      console.error(`[QCMatchRunner] Player "${activePlayer.name}" returned no move at ply ${ply}: ${read.notAMove}`);
      return { kind: "failure", end: illegalMoveLoss(color, ply, `${activePlayer.name} returned no move (${read.notAMove}): ${shown(read.given)}`, describeValue(read.given)) };
    }
    const choice = read.choice;

    // How the player arrived at the move.
    const choiceMeta = choice.meta;

    // Charge the think by qc-core's clock rule: the game's first move is
    // free and a side at zero has lost on time. Every call is charged, a
    // move the engine or the server then refuses included; the increment
    // comes only with a move played, below.
    if (config.timeControl) {
      const left = spendClock(isWhiteTurn ? this.whiteMs : this.blackMs, clockRuns(engine.getMoveHistory().length) ? turnMs : 0);
      if (isOutOfTime(left)) return outOfTime();
      if (isWhiteTurn) this.whiteMs = left;
      else this.blackMs = left;
    }

    // A sandbox setting changed while the player chose: the move is the
    // first under the new settings, so it is checked against them.
    // A choice the new settings no longer allow (turn order turned on
    // while the other side's piece was picked) is not the player's fault:
    // ask again under the new settings.
    if (this.sandboxVersion !== settingsVersion) {
      view = this.turnView(activePlayer);
      legal = view.legalMoves;
      if (!isLegalChoice(choice, legal)) return { kind: "refusal" };
    }

    // Validate the choice against the legal moves. A phase or a share the
    // ruleset has no switch for makes the choice illegal too: the legal
    // list doesn't carry riders, so the engine says whether they are allowed.
    if (!isLegalChoice(choice, legal) || engine.rulesetRefusal(choice)) {
      console.error(`[QCMatchRunner] Player "${activePlayer.name}" chose illegal move at ply ${ply}:`, JSON.stringify(choice));
      return { kind: "failure", end: illegalMoveLoss(color, ply, `${activePlayer.name} chose illegal move: ${shown(choice)}`, JSON.stringify(choice)) };
    }

    // The outcome the move's measurement must give, if anyone but the
    // engine's draw decides it. Only the match's owner can: the server, a
    // config hook, or forceOutcomeAt. Nothing on the player's choice is
    // read, so a player cannot pick its own outcome (in play the rules
    // draw it with its Born probability).
    //
    // Server authority: resolve the canonical measurement outcome BEFORE
    // executing locally. This keeps the mover's quantum state in lockstep
    // with the server's RNG — without this, the mover commits a local
    // outcome and the opponent commits the server's outcome, silently
    // forking their simulations on every measurement.
    let forced: QCForcedOutcome | null;
    if (config.serverAuthority && seat !== "remote") {
      const verdict = await config.serverAuthority.resolveServerOutcome(choice, ply);
      if (!verdict) {
        // Same rule as an engine refusal below: a person picks again, a
        // program may resubmit the same move forever, so its rejections count.
        await onEvent?.({ type: "error", ply, message: "Server rejected move" });
        return this.refused(seat, color, "Server rejected move", choice, legal);
      }
      forced = verdict.outcome;
    } else if (config.serverAuthority) {
      forced = config.serverAuthority.remoteOutcome(choice, ply);
    } else {
      forced = this.ownerOutcomes.get(ply) ?? config.forcedOutcome?.(choice, ply) ?? null;
    }

    // Execute the move
    let result: QCMoveExecutionResult;
    try {
      // The odds go in the record, read before the move draws its outcome.
      const passOdds = exactPassProbability(engine.getGameData(), engine.getQuantum(), choice);
      result = engine.executeMove(choice, forced ? { outcome: forced } : {});
      if (result.success && result.moveRecord.wasMeasurement && passOdds !== undefined) {
        result.moveRecord.measurementPassProbability = passOdds;
      }
    } catch (err) {
      this.consecutiveErrors++;
      this.noteRefused(choice, legal);
      const msg = (err as Error)?.message ?? String(err);
      const isOOM = isSimulatorMemoryFailure(err);
      console.error(`[QCMatchRunner] executeMove threw for ${activePlayer.name} at ply ${ply} (${this.consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}${isOOM ? ", OOM" : ""}):`, msg);
      await onEvent?.({ type: "error", ply, message: `Move execution error: ${msg}` });
      // The engine failed, not the player: the match stops with no result.
      if (isOOM || this.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        return {
          kind: "failure",
          end: {
            kind: "stop",
            result: null,
            reason: "abort",
            diagnostics: {
              faultPlayer: color,
              failureClass: isOOM ? "execution_oom" : "execution_failure",
              errorMessage: msg,
              errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
              attemptedMove: JSON.stringify(choice),
              consecutiveErrors: this.consecutiveErrors,
            },
          },
        };
      }
      return { kind: "refusal" };
    }

    if (!result.success) {
      if (result.error) {
        // The engine refused the move (an impossible forced measurement, or
        // the move size limit): let the player try again. A
        // person picks another move; a program may pick the same one
        // forever, so its refusals count toward the error limit.
        await onEvent?.({ type: "error", ply, message: result.error });
        return this.refused(seat, color, result.error, choice, legal);
      }
      console.error(`[QCMatchRunner] Move execution failed for ${activePlayer.name}:`, choice, result.moveRecord);
      const named = choiceMoveString(choice, legal) ?? shown(choice);
      return { kind: "failure", end: illegalMoveLoss(color, ply, `${activePlayer.name} chose a move the engine refused: ${named}`, JSON.stringify(choice)) };
    }

    this.consecutiveErrors = 0;
    this.refusedThisTurn = [];
    this.ownerOutcomes.delete(ply);
    // A new position: the rules' ending is asked of the engine again, and
    // the start's recorded ending measurement no longer applies.
    this.standingEndingCheck = true;
    this.calledEnding = null;
    this.startEndingMeasurement = undefined;

    // The move is played: its increment, in full with no cap.
    if (config.timeControl) {
      const incrementMs = config.timeControl.incrementSeconds * 1000;
      if (isWhiteTurn) this.whiteMs = withIncrement(this.whiteMs, incrementMs);
      else this.blackMs = withIncrement(this.blackMs, incrementMs);
      await onEvent?.({ type: "clock", whiteMs: this.whiteMs, blackMs: this.blackMs });
    }
    if (choiceMeta) this.moveMeta.set(engine.getMoveHistory().length - 1, choiceMeta);

    // The move is now part of the game and can't be taken back (undo
    // rebuilds the position from scratch instead). Release the adapter's
    // undo state so it doesn't accumulate for the length of the game.
    engine.commitUndoStack();

    // Emit move event
    await onEvent?.({
      type: "move",
      ply,
      color,
      moveRecord: choiceMeta ? { ...result.moveRecord, meta: choiceMeta } : result.moveRecord,
      gameData: result.gameData,
      legalMoveCount: legal.length,
      turnMs,
    });

    const toldColor = color === "white" ? "black" : "white";
    const tell = (): unknown => inactivePlayer.onOpponentMove?.(publicRecord(result.moveRecord), this.forPlayers(engine.getView()));

    // A move that ends the game (a sandbox with the win condition off calls
    // no ending) ends it as it ended: the loop settles its ending before
    // anything else, so neither the told player's error nor an abort can
    // change that result. The told player still hears of the move, but the
    // game is over: what it does then changes nothing.
    if (this.rulesEnding()) {
      const ignored = (err: unknown) => console.error(`[QCMatchRunner] Player "${inactivePlayer.name}" threw in onOpponentMove after the game ended:`, (err as Error)?.message ?? String(err));
      try {
        const returned = tell();
        if (returned instanceof Promise) returned.catch(ignored);
      } catch (err) {
        ignored(err);
      }
      await this.repaintPause();
      return { kind: "move" };
    }

    // The game goes on. Notify the inactive player and wait for it: a
    // promise it returns settles before its own turn, so its error, thrown
    // or the promise's rejection, is judged against the move it was told
    // of. That error is its exception, as an error in chooseMove is.
    let failure: { err: unknown } | null = null;
    try {
      const told = Promise.resolve(tell());
      const settled = await Promise.race([told, this.untilAborted().then((): typeof ABORTED => ABORTED)]);
      if (settled === ABORTED) return { kind: "abort" };
    } catch (err) {
      failure = { err };
    }
    await this.repaintPause();
    if (failure) {
      const msg = (failure.err as Error)?.message ?? String(failure.err);
      console.error(`[QCMatchRunner] Player "${inactivePlayer.name}" threw in onOpponentMove:`, msg);
      return {
        kind: "failure",
        end: {
          kind: "loss",
          loser: toldColor,
          reason: "player_exception",
          diagnostics: {
            faultPlayer: toldColor,
            failureClass: "player_exception",
            errorMessage: msg,
            errorStack: (failure.err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
          },
          error: { ply, message: `${inactivePlayer.name}: ${msg}` },
        },
      };
    }
    return { kind: "move" };
  }

  /**
   * A move the engine or the server refused. A person picks another move;
   * a program may pick the same one forever, so its refusals count, and the
   * third in a row stops the match.
   */
  private refused(seat: ReturnType<typeof humanSeat>, color: "white" | "black", message: string, choice: QCMoveChoice, legal: readonly QCLegalMove[]): TurnOutcome {
    this.noteRefused(choice, legal);
    if (seat !== null || ++this.consecutiveErrors < MAX_CONSECUTIVE_ERRORS) return { kind: "refusal" };
    return {
      kind: "failure",
      end: {
        kind: "stop",
        result: null,
        reason: "abort",
        diagnostics: {
          faultPlayer: color,
          failureClass: "execution_failure",
          errorMessage: message,
          attemptedMove: JSON.stringify(choice),
          consecutiveErrors: this.consecutiveErrors,
        },
      },
    };
  }

  /**
   * Settle the match: the one place its result is made, once. A rules
   * ending that is measured (the fifty-move rule, repetition) measures the
   * board here, unless a server decides the game. A player's loss first
   * tells the caller of its error, and an abort that came while the
   * caller's handler ran, or before, ends the match as an abort instead,
   * since a stopped match awards no one a win.
   */
  private async settle(end: MatchEnd, onEvent: QCMatchEventHandler | undefined): Promise<AppGameResult> {
    if (this.settled) throw new Error("QCMatchRunner: the match is already settled");
    this.settled = true;
    if (end.kind === "rules") {
      const { ending } = end;
      // "king_capture" means the winning move took the king off his square;
      // "measurement" means a collapse removed him without the move
      // landing on him (the Copenhagen ending). Classified by what the
      // move captured, NOT by whether it measured: a slide that measures
      // its way through a superposed blocker and takes the king is still
      // a capture (that one is the Tunneling feat, not Copenhagen).
      // Known coarseness, accepted: a move onto the last surviving
      // branch of a half-captured king whose measurement finds him
      // already gone still reads as a capture here — the record cannot
      // tell that sub-case apart, and attacking the king's own square
      // reads as a capture win to the player anyway.
      if (ending.kind === "over") return this.endGame(ending.result, ending.reason, onEvent);
      // Fifty-move rule and threefold repetition: the whole board is
      // measured and the surviving kings decide. With a server deciding the
      // game, the server measures and the runner waits to be stopped: the
      // controller ends the game on the server's verdict, as it does for a
      // timeout. Measuring here too would roll a second, different result.
      if (this.config.serverAuthority) {
        await this.untilAborted();
        return this.endGame(null, "abort", onEvent);
      }
      return this.endGame(this.engine!.measureForEnding(end.recorded), ending.rule, onEvent);
    }
    if (end.error) await onEvent?.({ type: "error", ...end.error });
    if (end.kind === "stop") return this.endGame(end.result, end.reason, onEvent, end.diagnostics);
    if (this.aborted) return this.endGame(null, "abort", onEvent);
    return this.endGame(end.loser === "white" ? "black_win" : "white_win", end.reason, onEvent, end.diagnostics);
  }

  /** Whether this match calls endings: always, except a sandbox with the win condition off. */
  private winConditionsOn(): boolean {
    return !this.sandbox || this.sandbox.respectWinCondition;
  }

  /** Keep a move the engine refused or failed on, for the view of the turn asked again. */
  private noteRefused(choice: QCMoveChoice, legal: readonly QCLegalMove[]): void {
    const moveString = choiceMoveString(choice, legal);
    if (moveString !== undefined && !this.refusedThisTurn.includes(moveString)) this.refusedThisTurn.push(moveString);
  }

  /**
   * The view a player chooses from: the legal moves under the turn order in
   * force. A player with quantum moves off (a bot setting, not a rule) is
   * offered only standard moves, unless it has none: then it gets the whole
   * list, since the rules, not the setting, say whether it can move.
   */
  private turnView(player: QCMatchConfig["white"]): QCEngineView {
    const view = this.engine!.getView(this.sandbox?.ignoreTurnOrder);
    if (this.refusedThisTurn.length > 0) view.refusedMoves = Object.freeze([...this.refusedThisTurn]);
    if (!(player.quantumEnabled ?? true)) {
      const standard = standardMoves(view.legalMoves);
      if (standard.length > 0) view.legalMoves = Object.freeze(standard);
    }
    return this.forPlayers(view);
  }

  /** A view as the match's players get it: QCEngineView's members only in a match with public views. */
  private forPlayers(view: AppEngineView): QCEngineView {
    return this.config.publicViews ? publicView(view) : view;
  }

  /** Push the sandbox settings into the engine. Outside the sandbox the engine keeps its defaults. */
  private applySandboxToEngine(): void {
    if (!this.engine || !this.sandbox) return;
    this.engine.setIgnoreTurnOrder(this.sandbox.ignoreTurnOrder);
    this.engine.setForceMeasurement(this.sandbox.forceMeasurement, { refuseImpossible: true });
  }

  /**
   * Fix the measurement outcome of the move played at `ply`, for the code
   * that owns the match and holds the runner (the puzzle editor replaying a
   * recorded branch with its missing outcome), never for a player. It holds
   * until a move is played at that ply. Ignored in a match with a server
   * authority, whose server decides every outcome.
   */
  forceOutcomeAt(ply: number, outcome: QCForcedOutcome): void {
    this.ownerOutcomes.set(ply, outcome);
  }

  /**
   * Change the sandbox settings while the match runs. Each takes effect from
   * the next move: the move a player is choosing now is checked and played
   * under the new settings. Turning the win condition on calls an ending the
   * position already stands in at the next ending check: before the next
   * move if the runner is between moves or waiting on a position with no
   * legal move, otherwise right after the move being chosen.
   */
  setSandboxSettings(settings: QCSandboxSettings): void {
    if (!this.sandbox || !this.sandboxLive) {
      throw new Error("QCMatchRunner: setSandboxSettings on a match without live sandbox settings");
    }
    if (settings.respectWinCondition && !this.sandbox.respectWinCondition) this.standingEndingCheck = true;
    this.sandbox = { ...settings };
    this.sandboxVersion++;
    this.applySandboxToEngine();
    for (const resolve of this.sandboxWaiters.splice(0)) resolve();
  }

  /** The sandbox settings in force, or null outside the sandbox. */
  getSandboxSettings(): Readonly<QCSandboxSettings> | null {
    return this.sandbox ? { ...this.sandbox } : null;
  }

  /** Resolves on the next sandbox settings change, or on abort. */
  private untilSandboxChange(): Promise<void> {
    if (this.aborted) return Promise.resolve();
    return new Promise((resolve) => this.sandboxWaiters.push(resolve));
  }

  /** Abort a running match. */
  abort(): void {
    this.aborted = true;
    for (const resolve of this.abortWaiters.splice(0)) resolve();
    for (const resolve of this.sandboxWaiters.splice(0)) resolve();
  }

  /** Resolves once abort() has been called. */
  private untilAborted(): Promise<void> {
    if (this.aborted) return Promise.resolve();
    return new Promise((resolve) => this.abortWaiters.push(resolve));
  }

  /** Get the current engine (for advanced integrations). */
  getEngine(): QCEngine | null {
    return this.engine;
  }

  // -------------------------------------------------------------------------
  // Private
  // -------------------------------------------------------------------------

  private buildClock(isWhiteTurn: boolean): QCClock | null {
    if (!this.config.timeControl) return null;
    return {
      remainingMs: isWhiteTurn ? this.whiteMs : this.blackMs,
      incrementMs: this.config.timeControl.incrementSeconds * 1000,
      opponentRemainingMs: isWhiteTurn ? this.blackMs : this.whiteMs
    };
  }

  /**
   * Yield to the event loop so the browser can repaint the board before the
   * next player starts thinking. Without this, the human's move doesn't
   * appear until after the AI responds.
   */
  private repaintPause(): Promise<void> {
    return new Promise((r) => setTimeout(r, this.config.moveDelayMs ?? 0));
  }

  private async endGame(
    gameResult: QCGameResult["result"],
    reason: QCGameResult["reason"],
    onEvent?: QCMatchEventHandler,
    diagnostics?: AppGameDiagnostics
  ): Promise<AppGameResult> {
    const result = this.resultOf(gameResult, reason, diagnostics);
    this.tellPlayers(result);
    await onEvent?.({ type: "game_over", result });
    return result;
  }

  private resultOf(
    gameResult: QCGameResult["result"],
    reason: QCGameResult["reason"],
    diagnostics?: AppGameDiagnostics
  ): AppGameResult {
    const engine = this.engine!;
    const endingMeasurement = engine.getGameData().position.endingMeasurement;
    return {
      result: gameResult,
      reason,
      totalPly: engine.getGameData().board.ply,
      moveHistory: engine.getMoveHistory().map((record, i) => {
        const meta = this.moveMeta.get(i);
        return meta ? { ...record, meta } : record;
      }),
      ...(endingMeasurement ? { endingMeasurement: endingMeasurement.map((m) => ({ ...m })) } : {}),
      ...(diagnostics ? { diagnostics } : {}),
    };
  }

  /**
   * Tell the players the game is over, once, each with its own copy, so
   * neither can change the result the other or the caller reads. An error
   * here changes nothing: the game is over. A player an abort stopped
   * before the start reached it was never started, so it isn't told.
   */
  private tellPlayers(result: AppGameResult): void {
    this.told = true;
    const sides = [[this.config.white, "white"], [this.config.black, "black"]] as const;
    for (const [player] of sides.filter(([, side]) => this.reached.has(side))) {
      const failed = (err: unknown) => console.error(`[QCMatchRunner] Player "${player.name}" threw in onGameOver:`, (err as Error)?.message ?? String(err));
      try {
        const returned: unknown = player.onGameOver?.(structuredClone(publicResult(result)));
        if (returned instanceof Promise) returned.catch(failed);
      } catch (err) {
        failed(err);
      }
    }
  }
}
