import { CLASSICAL_START_FEN, clockAfterMove, type EndingMeasurement, type GameEnding } from "./core";
import type { QuantumChessAdapter } from "./quantum";
import { isSimulatorMemoryFailure, QCEngine } from "./engine";
import { createLazyStackExplorer, type QuantumAdapterFactory } from "./stack-explorer";
import { isLegalChoice } from "./move-choice";
import { exactPassProbability } from "./outcome-odds";
import type {
  QCMatchConfig,
  QCMatchEvent,
  QCGameResult,
  QCGameDiagnostics,
  QCMoveChoice,
  QCClock,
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

export type QCMatchEventHandler = (event: QCMatchEvent) => void | Promise<void>;

/** The sandbox settings a running match plays under. */
export interface QCSandboxSettings {
  ignoreTurnOrder: boolean;
  forceMeasurement: "random" | "m0" | "m1";
  respectWinCondition: boolean;
}

/**
 * Drives a game between two QCPlayers. Manages turn order, time control,
 * win detection, and event streaming. Works for all game modes --
 * sandbox, vs_ai, online, correspondence, AI vs AI, spectate.
 */
/** What the race against an abort gives when the abort wins. */
const ABORTED: unique symbol = Symbol("aborted");

export class QCMatchRunner {
  private readonly config: QCMatchConfig;
  private engine: QCEngine | null = null;
  private running = false;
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
   */
  async run(
    quantum: QuantumChessAdapter,
    onEvent?: QCMatchEventHandler,
    adapterFactory?: QuantumAdapterFactory
  ): Promise<QCGameResult> {
    this.initialize(quantum, this.config);
    return this.runLoop(onEvent, adapterFactory);
  }

  /**
   * Initialize the engine and position. Synchronous.
   * Called by MatchBridge before the game loop so the initial board state is
   * available immediately (no await needed for display updates).
   */
  initialize(quantum: QuantumChessAdapter, config: QCMatchConfig): void {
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
    onEvent?: QCMatchEventHandler,
    adapterFactory?: QuantumAdapterFactory
  ): Promise<QCGameResult> {
    const { config } = this;
    const engine = this.engine!;
    // `aborted` is cleared by initialize(), not here: an abort() that comes
    // between initialize() and this loop must stop the match.
    this.running = !this.aborted;

    const white = config.white;
    const black = config.black;
    // A player that can't start (a bot server that won't greet, an engine
    // that won't load) loses as one that throws on its turn does, so a
    // match always ends with a result.
    for (const [player, color] of [[white, "white"], [black, "black"]] as const) {
      if (!player.initialize) continue;
      try {
        await player.initialize();
      } catch (err) {
        if (this.aborted) return this.endGame(null, "abort", onEvent);
        const msg = (err as Error)?.message ?? String(err);
        console.error(`[QCMatchRunner] Player "${player.name}" threw during initialize:`, msg);
        onEvent?.({ type: "error", ply: engine.getGameData().board.ply, message: `${player.name}: ${msg}` });
        return this.endGame(color === "white" ? "black_win" : "white_win", "player_exception", onEvent, {
          faultPlayer: color,
          failureClass: "player_exception",
          errorMessage: msg,
          errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
        });
      }
    }

    const maxPly = config.maxPly ?? Number.POSITIVE_INFINITY;

    // Game loop
    let consecutiveErrors = 0;
    const MAX_CONSECUTIVE_ERRORS = 3;


    while (this.running && !this.aborted) {
      const gameData = engine.getGameData();
      const ply = gameData.board.ply;

      const isWhiteTurn = ply % 2 === 0;
      const activePlayer = isWhiteTurn ? white : black;
      // A person the app plays (human-player.ts), or null for a program.
      const seat = humanSeat(activePlayer);
      const inactivePlayer = isWhiteTurn ? black : white;
      const color: "white" | "black" = isWhiteTurn ? "white" : "black";
      const faultColor: "white" | "black" = color; // player whose turn it is

      // Before the first turn, or after the win condition was turned on
      // between moves, the position may already be an ending, which the
      // ending check calls in the rules' order (a king gone, then the
      // fifty-move and repetition rules, then no legal move). A king gone is
      // read against the last move's capture, so one that move took is
      // "king_capture" and one gone earlier, or missing from the start, reads
      // as "measurement".
      // The flag waits while the win condition is off again, so turning it
      // on and back off before the next move calls nothing.
      if (this.standingEndingCheck && this.winConditionsOn()) {
        this.standingEndingCheck = false;
        const standing = engine.gameEndingAfterMove(engine.getMoveHistory().at(-1)?.capturedPiece ?? ".");
        if (standing) return this.endOnEnding(standing, onEvent, this.startEndingMeasurement);
      }

      // The ply cap, after the start's own ending: a start that is over has
      // its ending even when it is at or past the cap, as an explorer's has.
      if (ply >= maxPly) {
        return this.endGame(null, "max_ply", onEvent);
      }

      // A position with no legal move is over before anyone moves. With the
      // win condition on, the check above or gameEndingAfterMove after the
      // last move has already caught it, after the king and measured
      // endings. With the win
      // condition off a lab with live settings calls no ending, not even
      // this draw: the runner waits for a setting to change (turn order off
      // may give a move, or the win condition on calls the draw) or for a
      // stop. With fixed settings nothing can change, so the game ends.
      if (!engine.hasLegalMove()) {
        if (this.winConditionsOn() || !this.sandboxLive) return this.endGame("draw", "no_legal_move", onEvent);
        await this.untilSandboxChange();
        continue;
      }

      // Build view with legal moves, under the settings in force now.
      const settingsVersion = this.sandboxVersion;
      let view = this.turnView(activePlayer);

      // Build clock: the host's live clocks when it keeps them, else ours
      const clock = config.clockSource ? config.clockSource(color) : this.buildClock(isWhiteTurn);
      this.turnStartedAt = Date.now();

      // An explorer for a program. Lazy: the replay into its simulation
      // runs only if the player touches it, so engines that search on their
      // own board don't pay for it on their clock.
      let explorer: QCExplorer | null = null;
      if (seat === null && adapterFactory) {
        explorer = createLazyStackExplorer(engine, view.rules, adapterFactory);
      }

      // Ask the active player for their move
      let choice: QCMoveChoice;
      let turnMs: number;
      try {
        // An abort ends the match at once, without waiting for the player:
        // a player that never answers can still be stopped. Its answer, or
        // its error, when it comes is dropped.
        const asked = activePlayer.chooseMove(view, explorer, clock);
        asked.catch(() => {});
        const answer = await Promise.race([asked, this.untilAborted().then((): typeof ABORTED => ABORTED)]);
        if (answer === ABORTED) return this.endGame(null, "abort", onEvent);
        choice = answer;
        turnMs = Date.now() - this.turnStartedAt;
      } catch (err) {
        // A stopped match has no winner, whatever its player did on the way
        // out. A player that rejects because the stop reached it too hasn't
        // lost.
        if (this.aborted) return this.endGame(null, "abort", onEvent);
        const msg = (err as Error)?.message ?? String(err);
        const diagnostics = {
          faultPlayer: faultColor,
          errorMessage: msg,
          errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
        };
        onEvent?.({ type: "error", ply, message: `${activePlayer.name}: ${msg}` });
        // A lookahead that ran the simulator out of memory ends the match
        // with no result (Chris, 2026-11-19): both players share one heap,
        // so the memory may be the other player's. A bot server's error is
        // the server's text, never this process's memory, whatever it says;
        // a RangeError from an argument check is the player's own mistake.
        if (!(err instanceof QCBotError) && isSimulatorMemoryFailure(err)) {
          console.error(`[QCMatchRunner] Player "${activePlayer.name}" ran the simulator out of memory during chooseMove:`, msg);
          return this.endGame(null, "abort", onEvent, { ...diagnostics, failureClass: "search_oom" });
        }
        console.error(`[QCMatchRunner] Player "${activePlayer.name}" threw during chooseMove:`, msg);
        return this.endGame(isWhiteTurn ? "black_win" : "white_win", "player_exception", onEvent, {
          ...diagnostics,
          failureClass: "player_exception",
        });
      } finally {
        explorer?.dispose();
      }

      if (this.aborted) {
        return this.endGame(null, "abort", onEvent);
      }

      // A player that returns nothing has offered no legal move. That is its
      // failure, as an illegal move is, and not a crash of the match.
      if (choice === null || typeof choice !== "object") {
        onEvent?.({ type: "error", ply, message: `${activePlayer.name} returned no move` });
        return this.endGame(isWhiteTurn ? "black_win" : "white_win", "illegal_move", onEvent, {
          faultPlayer: faultColor,
          failureClass: "execution_failure",
          attemptedMove: JSON.stringify(choice) ?? "undefined",
        });
      }

      // How the player arrived at the move.
      const choiceMeta = choice.meta;

      // Charge the turn by qc-core's clock rule: the game's first move is
      // free, a side at zero has lost on time, and the increment is added
      // in full with no cap.
      if (config.timeControl) {
        const after = clockAfterMove(
          isWhiteTurn ? this.whiteMs : this.blackMs,
          turnMs,
          config.timeControl.incrementSeconds * 1000,
          engine.getMoveHistory().length,
        );
        if (after.outOfTime) {
          if (isWhiteTurn) this.whiteMs = 0;
          else this.blackMs = 0;
          return this.endGame(isWhiteTurn ? "black_win" : "white_win", "timeout", onEvent);
        }
        if (isWhiteTurn) this.whiteMs = after.remainingMs;
        else this.blackMs = after.remainingMs;

        onEvent?.({
          type: "clock",
          whiteMs: this.whiteMs,
          blackMs: this.blackMs
        });
      }

      // A sandbox setting changed while the player chose: the move is the
      // first under the new settings, so it is checked against them.
      // A choice the new settings no longer allow (turn order turned on
      // while the other side's piece was picked) is not the player's fault:
      // ask again under the new settings.
      if (this.sandboxVersion !== settingsVersion) {
        view = this.turnView(activePlayer);
        if (!isLegalChoice(choice, view.legalMoves)) continue;
      }

      // Validate the choice against the legal moves. A phase or a share the
      // ruleset has no switch for makes the choice illegal too: the legal
      // list doesn't carry riders, so the engine says whether they are allowed.
      if (!isLegalChoice(choice, view.legalMoves) || engine.rulesetRefusal(choice)) {
        console.error(`[QCMatchRunner] Player "${activePlayer.name}" chose illegal move at ply ${ply}:`, JSON.stringify(choice));
        onEvent?.({ type: "error", ply, message: `${activePlayer.name} chose illegal move: ${JSON.stringify(choice)}` });
        const winner = isWhiteTurn ? "black_win" : "white_win";
        return this.endGame(winner, "illegal_move", onEvent, {
          faultPlayer: faultColor,
          failureClass: "execution_failure",
          attemptedMove: JSON.stringify(choice),
        });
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
          onEvent?.({ type: "error", ply, message: "Server rejected move" });
          if (seat === null && ++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            return this.endGame(null, "abort", onEvent, {
              faultPlayer: faultColor,
              failureClass: "player_exception",
              errorMessage: "Server rejected move",
              attemptedMove: JSON.stringify(choice),
              consecutiveErrors,
            });
          }
          continue;
        }
        forced = verdict.outcome;
      } else if (config.serverAuthority) {
        forced = config.serverAuthority.remoteOutcome(choice, ply);
      } else {
        forced = this.ownerOutcomes.get(ply) ?? config.forcedOutcome?.(choice, ply) ?? null;
      }

      if (forced) {
        engine.setForceMeasurement(forced);
      }

      // Execute the move
      let result: QCMoveExecutionResult;
      try {
        // The odds go in the record, read before the move draws its outcome.
        const passOdds = choice.type === "standard"
          ? exactPassProbability(engine.getGameData(), engine.getQuantum(), choice)
          : undefined;
        result = engine.executeMove(choice);
        if (result.success && result.moveRecord.wasMeasurement && passOdds !== undefined) {
          result.moveRecord.measurementPassProbability = passOdds;
        }
      } catch (err) {
        consecutiveErrors++;
        const msg = (err as Error)?.message ?? String(err);
        const isOOM = isSimulatorMemoryFailure(err);
        console.error(`[QCMatchRunner] executeMove threw for ${activePlayer.name} at ply ${ply} (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}${isOOM ? ", OOM" : ""}):`, msg);
        onEvent?.({ type: "error", ply, message: `Move execution error: ${msg}` });
        if (forced) {
          this.restoreForcing();
        }
        // The engine failed, not the player: the match stops with no result.
        if (isOOM || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          return this.endGame(null, "abort", onEvent, {
            faultPlayer: faultColor,
            failureClass: isOOM ? "execution_oom" : "player_exception",
            errorMessage: msg,
            errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
            attemptedMove: JSON.stringify(choice),
            consecutiveErrors,
          });
        }
        continue;
      }

      // Back to the match's own forcing after an outcome the owner fixed
      if (forced) {
        this.restoreForcing();
      }

      if (!result.success) {
        if (result.error) {
          // The engine refused the move (an impossible forced measurement, or
          // the move size limit): let the player try again. A
          // person picks another move; a program may pick the same one
          // forever, so its refusals count toward the error limit.
          onEvent?.({ type: "error", ply, message: result.error });
          if (seat === null && ++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            return this.endGame(null, "abort", onEvent, {
              faultPlayer: faultColor,
              failureClass: "player_exception",
              errorMessage: result.error,
              attemptedMove: JSON.stringify(choice),
              consecutiveErrors,
            });
          }
          continue;
        }
        console.error(`[QCMatchRunner] Move execution failed for ${activePlayer.name}:`, choice, result.moveRecord);
        const winner = isWhiteTurn ? "black_win" : "white_win";
        return this.endGame(winner, "illegal_move", onEvent, {
          faultPlayer: faultColor,
          failureClass: "execution_failure",
          attemptedMove: JSON.stringify(choice),
        });
      }

      consecutiveErrors = 0;
      this.ownerOutcomes.delete(ply);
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
        legalMoveCount: view.legalMoves.length,
        turnMs,
      });

      // Notify inactive player
      inactivePlayer.onOpponentMove?.(result.moveRecord, engine.getView());

      // Yield to the event loop so the browser can repaint the board
      // before the next player starts thinking. Without this, the human's
      // move doesn't appear until after the AI responds.
      await new Promise((r) => setTimeout(r, config.moveDelayMs ?? 0));

      // How the move ended the game, if it did: the ending check the relay
      // and the correspondence server share (qc-core gameEnding.ts). A
      // sandbox with the win condition off calls no ending here; with no
      // legal move left the loop's top waits (live settings) or draws.
      if (!this.winConditionsOn()) continue;
      // This check covers the position the win condition was turned on in.
      this.standingEndingCheck = false;
      const ending = engine.gameEndingAfterMove(result.moveRecord.capturedPiece ?? ".");
      if (ending) return this.endOnEnding(ending, onEvent);
    }

    // Should not reach here unless aborted
    return this.endGame(null, "abort", onEvent);
  }

  /**
   * End the match on an ending gameEndingAfterMove found. A measured ending
   * measures the board here, unless a server decides the game.
   */
  private async endOnEnding(
    ending: GameEnding,
    onEvent?: QCMatchEventHandler,
    recorded?: readonly EndingMeasurement[]
  ): Promise<QCGameResult> {
    const engine = this.engine!;
    if (ending.kind === "over") {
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
      return this.endGame(ending.result, ending.reason, onEvent);
    }
    // Fifty-move rule and threefold repetition: the whole board is
    // measured and the surviving kings decide. With a server deciding the
    // game, the server measures and the runner waits to be stopped: the
    // controller ends the game on the server's verdict, as it does for a
    // timeout. Measuring here too would roll a second, different result.
    if (this.config.serverAuthority) {
      await this.untilAborted();
      return this.endGame(null, "abort", onEvent);
    }
    const outcome = engine.measureForEnding(recorded);
    return this.endGame(outcome, ending.rule, onEvent);
  }

  /** Whether this match calls endings: always, except a sandbox with the win condition off. */
  private winConditionsOn(): boolean {
    return !this.sandbox || this.sandbox.respectWinCondition;
  }

  /**
   * The view a player chooses from: the legal moves under the turn order in
   * force. A player with quantum moves off (a bot setting, not a rule) is
   * offered only standard moves, unless it has none: then it gets the whole
   * list, since the rules, not the setting, say whether it can move.
   */
  private turnView(player: QCMatchConfig["white"]): QCEngineView {
    const view = this.engine!.getView(this.sandbox?.ignoreTurnOrder);
    if (player.quantumEnabled ?? true) return view;
    const standard = standardMoves(view.legalMoves);
    if (standard.length > 0) {
      view.legalMoves = standard;
      view.quantumEnabled = false;
    }
    return view;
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

  /** The match's own forcing, after a move whose outcome the owner fixed. */
  private restoreForcing(): void {
    if (this.sandbox) this.applySandboxToEngine();
    else this.engine?.setForceMeasurement("random");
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
    this.running = false;
    for (const resolve of this.abortWaiters.splice(0)) resolve();
    for (const resolve of this.sandboxWaiters.splice(0)) resolve();
  }

  /** Resolves once abort() has been called. */
  private untilAborted(): Promise<void> {
    if (this.aborted) return Promise.resolve();
    return new Promise((resolve) => this.abortWaiters.push(resolve));
  }

  /** Get the current engine view (for spectating). */
  getCurrentView(): QCEngineView | null {
    return this.engine?.getView() ?? null;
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

  private endGame(
    gameResult: QCGameResult["result"],
    reason: QCGameResult["reason"],
    onEvent?: QCMatchEventHandler,
    diagnostics?: QCGameDiagnostics
  ): QCGameResult {
    this.running = false;
    const engine = this.engine!;
    const endingMeasurement = engine.getGameData().position.endingMeasurement;

    const result: QCGameResult = {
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

    // Notify players
    this.config.white.onGameOver?.(result);
    this.config.black.onGameOver?.(result);

    onEvent?.({ type: "game_over", result });
    return result;
  }
}
