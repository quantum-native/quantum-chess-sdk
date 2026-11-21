import { CLASSICAL_START_FEN, clockRuns, isOutOfTime, spendClock, withIncrement, type EndingMeasurement, type GameEnding } from "./core";
import type { QuantumChessAdapter } from "./quantum";
import { isSimulatorMemoryFailure, QCEngine } from "./engine";
import { createLazyStackExplorer, type QuantumAdapterFactory } from "./stack-explorer";
import { isLegalChoice } from "./move-choice";
import { exactPassProbability } from "./outcome-odds";
import type {
  QCMatchConfig,
  QCMatchEvent,
  QCGameResult,
  AppGameDiagnostics,
  AppGameResult,
  QCMoveChoice,
  QCClock,
  AppEngineView,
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
  /**
   * A player whose onOpponentMove threw, or returned a promise that
   * rejected: the match ends as its exception once the move is checked.
   */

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
    const { config } = this;
    const engine = this.engine!;
    // `aborted` is cleared by initialize(), not here: an abort() that comes
    // between initialize() and this loop must stop the match.

    const white = config.white;
    const black = config.black;
    // The start's own ending is settled before either player starts, as a
    // move's is before its notification: a start that is over ends as it
    // is, whatever a player's start or an abort does. Both players are
    // still started, so each one's onGameOver follows its initialize.
    let decided: GameEnding | null = null;
    if (this.standingEndingCheck && this.winConditionsOn()) {
      this.standingEndingCheck = false;
      decided = engine.gameEndingAfterMove(engine.getMoveHistory().at(-1)?.capturedPiece ?? ".");
    }
    // A player that can't start (a bot server that won't greet, an engine
    // that won't load) loses as one that throws on its turn does, so a
    // match always ends with a result.
    for (const [player, color] of [[white, "white"], [black, "black"]] as const) {
      // An abort ends the match before a player is asked to start, or while
      // it starts, without waiting for it: a bot server that never greets or
      // an engine that never loads can still be stopped. Its answer, or its
      // error, when it comes is dropped.
      if (this.aborted) {
        if (decided) break;
        return this.endGame(null, "abort", onEvent);
      }
      if (!player.initialize) continue;
      try {
        const started = Promise.resolve(player.initialize());
        started.catch(() => {});
        const answer = await Promise.race([started, this.untilAborted().then((): typeof ABORTED => ABORTED)]);
        if (answer === ABORTED) {
          if (decided) break;
          return this.endGame(null, "abort", onEvent);
        }
      } catch (err) {
        const msg = (err as Error)?.message ?? String(err);
        if (decided) {
          console.error(`[QCMatchRunner] Player "${player.name}" threw during initialize, at a start that is already over:`, msg);
          continue;
        }
        if (this.aborted) return this.endGame(null, "abort", onEvent);
        console.error(`[QCMatchRunner] Player "${player.name}" threw during initialize:`, msg);
        return this.playerLoses(color, "player_exception", onEvent, {
          faultPlayer: color,
          failureClass: "player_exception",
          errorMessage: msg,
          errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
        }, { ply: engine.getGameData().board.ply, message: `${player.name}: ${msg}` });
      }
    }
    if (decided) return this.endOnEnding(decided, onEvent, this.startEndingMeasurement);

    const maxPly = config.maxPly ?? Number.POSITIVE_INFINITY;

    // Game loop
    let consecutiveErrors = 0;
    const MAX_CONSECUTIVE_ERRORS = 3;


    while (!this.aborted) {
      const gameData = engine.getGameData();
      const ply = gameData.board.ply;

      const isWhiteTurn = ply % 2 === 0;
      const activePlayer = isWhiteTurn ? white : black;
      // A person the app plays (human-player.ts), or null for a program.
      const seat = humanSeat(activePlayer);
      const inactivePlayer = isWhiteTurn ? black : white;
      const color: "white" | "black" = isWhiteTurn ? "white" : "black";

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
          faultPlayer: color,
          errorMessage: msg,
          errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
        };
        await onEvent?.({ type: "error", ply, message: `${activePlayer.name}: ${msg}` });
        if (this.aborted) return this.endGame(null, "abort", onEvent);
        // A lookahead that ran the simulator out of memory ends the match
        // with no result: both players share one heap,
        // so the memory may be the other player's. A bot server's error is
        // the server's text, never this process's memory, whatever it says;
        // a RangeError from an argument check is the player's own mistake.
        if (!(err instanceof QCBotError) && isSimulatorMemoryFailure(err)) {
          console.error(`[QCMatchRunner] Player "${activePlayer.name}" ran the simulator out of memory during chooseMove:`, msg);
          return this.endGame(null, "abort", onEvent, { ...diagnostics, failureClass: "search_oom" });
        }
        console.error(`[QCMatchRunner] Player "${activePlayer.name}" threw during chooseMove:`, msg);
        return this.playerLoses(color, "player_exception", onEvent, {
          ...diagnostics,
          failureClass: "player_exception",
        });
      } finally {
        explorer.dispose();
      }

      if (this.aborted) {
        return this.endGame(null, "abort", onEvent);
      }

      // A player that returns nothing has offered no legal move. That is its
      // failure, as an illegal move is, and not a crash of the match.
      if (choice === null || typeof choice !== "object") {
        return this.playerLoses(color, "illegal_move", onEvent, {
          faultPlayer: color,
          failureClass: "execution_failure",
          attemptedMove: JSON.stringify(choice) ?? "undefined",
        }, { ply, message: `${activePlayer.name} returned no move` });
      }

      // How the player arrived at the move.
      const choiceMeta = choice.meta;

      // Charge the think by qc-core's clock rule: the game's first move is
      // free and a side at zero has lost on time. Every call is charged, a
      // move the engine or the server then refuses included; the increment
      // comes only with a move played, below.
      if (config.timeControl) {
        const left = spendClock(isWhiteTurn ? this.whiteMs : this.blackMs, clockRuns(engine.getMoveHistory().length) ? turnMs : 0);
        if (isOutOfTime(left)) {
          if (isWhiteTurn) this.whiteMs = 0;
          else this.blackMs = 0;
          return this.playerLoses(color, "timeout", onEvent, undefined);
        }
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
        if (!isLegalChoice(choice, legal)) continue;
      }

      // Validate the choice against the legal moves. A phase or a share the
      // ruleset has no switch for makes the choice illegal too: the legal
      // list doesn't carry riders, so the engine says whether they are allowed.
      if (!isLegalChoice(choice, legal) || engine.rulesetRefusal(choice)) {
        console.error(`[QCMatchRunner] Player "${activePlayer.name}" chose illegal move at ply ${ply}:`, JSON.stringify(choice));
        return this.playerLoses(color, "illegal_move", onEvent, {
          faultPlayer: color,
          failureClass: "execution_failure",
          attemptedMove: JSON.stringify(choice),
        }, { ply, message: `${activePlayer.name} chose illegal move: ${JSON.stringify(choice)}` });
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
          if (seat === null && ++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            return this.endGame(null, "abort", onEvent, {
              faultPlayer: color,
              failureClass: "execution_failure",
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
        consecutiveErrors++;
        const msg = (err as Error)?.message ?? String(err);
        const isOOM = isSimulatorMemoryFailure(err);
        console.error(`[QCMatchRunner] executeMove threw for ${activePlayer.name} at ply ${ply} (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}${isOOM ? ", OOM" : ""}):`, msg);
        await onEvent?.({ type: "error", ply, message: `Move execution error: ${msg}` });
        // The engine failed, not the player: the match stops with no result.
        if (isOOM || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          return this.endGame(null, "abort", onEvent, {
            faultPlayer: color,
            failureClass: isOOM ? "execution_oom" : "execution_failure",
            errorMessage: msg,
            errorStack: (err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
            attemptedMove: JSON.stringify(choice),
            consecutiveErrors,
          });
        }
        continue;
      }

      if (!result.success) {
        if (result.error) {
          // The engine refused the move (an impossible forced measurement, or
          // the move size limit): let the player try again. A
          // person picks another move; a program may pick the same one
          // forever, so its refusals count toward the error limit.
          await onEvent?.({ type: "error", ply, message: result.error });
          if (seat === null && ++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            return this.endGame(null, "abort", onEvent, {
              faultPlayer: color,
              failureClass: "execution_failure",
              errorMessage: result.error,
              attemptedMove: JSON.stringify(choice),
              consecutiveErrors,
            });
          }
          continue;
        }
        console.error(`[QCMatchRunner] Move execution failed for ${activePlayer.name}:`, choice, result.moveRecord);
        return this.playerLoses(color, "illegal_move", onEvent, {
          faultPlayer: color,
          failureClass: "execution_failure",
          attemptedMove: JSON.stringify(choice),
        });
      }

      consecutiveErrors = 0;
      this.ownerOutcomes.delete(ply);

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

      // How the move ended the game, if it did: the ending check the relay
      // and the correspondence server share (qc-core gameEnding.ts). A
      // sandbox with the win condition off calls no ending here; with no
      // legal move left the loop's top waits (live settings) or draws. It is
      // settled before anything is waited for, so that a move that ends the
      // game ends it as it ended: neither the told player's error nor an
      // abort can change that result.
      let ending: GameEnding | null = null;
      if (this.winConditionsOn()) {
        // This check covers the position the win condition was turned on in.
        this.standingEndingCheck = false;
        ending = engine.gameEndingAfterMove(result.moveRecord.capturedPiece ?? ".");
      }
      const toldColor = color === "white" ? "black" : "white";
      const tell = (): unknown => inactivePlayer.onOpponentMove?.({ ...result.moveRecord }, engine.getView());

      if (ending) {
        // The told player still hears of the move, but the game is over:
        // what it does then changes nothing.
        const ignored = (err: unknown) => console.error(`[QCMatchRunner] Player "${inactivePlayer.name}" threw in onOpponentMove after the game ended:`, (err as Error)?.message ?? String(err));
        try {
          const returned = tell();
          if (returned instanceof Promise) returned.catch(ignored);
        } catch (err) {
          ignored(err);
        }
        await this.repaintPause();
        return this.endOnEnding(ending, onEvent);
      }

      // The game goes on. Notify the inactive player and wait for it: a
      // promise it returns settles before its own turn, so its error, thrown
      // or the promise's rejection, is judged against the move it was told
      // of. That error is its exception, as an error in chooseMove is.
      let failure: { err: unknown } | null = null;
      try {
        const told = Promise.resolve(tell());
        const settled = await Promise.race([told, this.untilAborted().then((): typeof ABORTED => ABORTED)]);
        if (settled === ABORTED) return this.endGame(null, "abort", onEvent);
      } catch (err) {
        failure = { err };
      }
      await this.repaintPause();
      if (failure) {
        const msg = (failure.err as Error)?.message ?? String(failure.err);
        console.error(`[QCMatchRunner] Player "${inactivePlayer.name}" threw in onOpponentMove:`, msg);
        return this.playerLoses(toldColor, "player_exception", onEvent, {
          faultPlayer: toldColor,
          failureClass: "player_exception",
          errorMessage: msg,
          errorStack: (failure.err as Error)?.stack?.split("\n").slice(0, 8).join("\n"),
        }, { ply, message: `${inactivePlayer.name}: ${msg}` });
      }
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
  ): Promise<AppGameResult> {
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
  private turnView(player: QCMatchConfig["white"]): AppEngineView {
    const view = this.engine!.getView(this.sandbox?.ignoreTurnOrder);
    if (player.quantumEnabled ?? true) return view;
    const standard = standardMoves(view.legalMoves);
    if (standard.length > 0) view.legalMoves = Object.freeze(standard);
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

  /**
   * End the match as `loser`'s loss, after telling the caller of the error
   * when there is one. Every player loss goes through here: an abort that
   * came while the caller's handler ran, or before, ends the match as an
   * abort instead, since a stopped match awards no one a win.
   */
  private async playerLoses(
    loser: "white" | "black",
    reason: QCGameResult["reason"],
    onEvent: QCMatchEventHandler | undefined,
    diagnostics: AppGameDiagnostics | undefined,
    error?: { ply: number; message: string }
  ): Promise<AppGameResult> {
    if (error) await onEvent?.({ type: "error", ...error });
    if (this.aborted) return this.endGame(null, "abort", onEvent);
    return this.endGame(loser === "white" ? "black_win" : "white_win", reason, onEvent, diagnostics);
  }

  private async endGame(
    gameResult: QCGameResult["result"],
    reason: QCGameResult["reason"],
    onEvent?: QCMatchEventHandler,
    diagnostics?: AppGameDiagnostics
  ): Promise<AppGameResult> {
    const engine = this.engine!;
    const endingMeasurement = engine.getGameData().position.endingMeasurement;

    const result: AppGameResult = {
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

    // Tell both players, each with its own copy, so neither can change the
    // result the other or the caller reads. An error here changes nothing:
    // the game is over.
    for (const player of [this.config.white, this.config.black]) {
      const failed = (err: unknown) => console.error(`[QCMatchRunner] Player "${player.name}" threw in onGameOver:`, (err as Error)?.message ?? String(err));
      try {
        const returned: unknown = player.onGameOver?.(structuredClone(result));
        if (returned instanceof Promise) returned.catch(failed);
      } catch (err) {
        failed(err);
      }
    }

    await onEvent?.({ type: "game_over", result });
    return result;
  }
}
