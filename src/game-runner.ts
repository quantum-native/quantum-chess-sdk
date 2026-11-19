/**
 * High-level game runner for community AI development.
 *
 * Wraps QuantumForge initialization, adapter creation, pooling, and
 * match setup into a simple API. Users never touch QuantumForge directly.
 *
 * Usage:
 *   const runner = await createGameRunner();
 *   const result = await runner.playMatch(myAI, opponentAI);
 *   console.log(result.result);
 */

import { QC_RULES_VERSION, parsePositionString, positionPly, type QChessPosition } from "./core";
import { startFenReads } from "./start-fen";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";
import { BOT_MATCH_MAX_PLY, QCMatchRunner } from "./match-runner";
import { matchRecordPgn, type MatchRecordOptions } from "./record";
import { ReplayRefusedError } from "./engine";
import { QCRefusalError, isRecordedEndingRefusal } from "./refusal";
import { rulesForRuleset } from "./rules-presets";
import { checkMaxPly } from "./max-ply";
import type {
  QCPlayer,
  QCGameResult,
  QCForcedOutcome,
  QCMatchConfig,
  QCMatchEvent,
  QCMoveChoice
} from "./types";

// ---------------------------------------------------------------------------
// Game runner options
// ---------------------------------------------------------------------------

export interface PlayMatchOptions {
  /**
   * The ruleset, by name, as a record's QCRuleset tag names it: "split merge"
   * (standard play, the default), "" (standard moves alone), and so on.
   */
  ruleset?: string;
  /**
   * The start: a position string (a FEN alone is one) or a QChessPosition,
   * with its setup moves and the history to replay before the match's own
   * moves. Default the usual start. A start whose moves don't replay is
   * refused with the QCRefusalError "bad_start".
   */
  start?: string | QChessPosition;
  /**
   * The ply, from the starting FEN, at which the match stops with the reason
   * "max_ply" and no result; a start at or past it stops before anyone
   * moves. N plies of play from the start is positionPly(start) + N. A whole
   * number of 1 or more; any other value throws a RangeError. Default 500
   * plies of play: positionPly(start) + 500.
   */
  maxPly?: number;
  /**
   * Measurement outcomes the caller fixes, for a run that replays outcomes
   * it already knows, such as a seeded self-play run. It is called once per move, after the
   * move passes the legality check, with the move about to be played and its ply
   * (counted as a history's); null lets the engine draw.
   * The players cannot set this; without it every outcome is drawn.
   */
  forcedOutcome?: (choice: QCMoveChoice, ply: number) => QCForcedOutcome | null;
  /** Time control (optional). */
  timeControl?: { initialSeconds: number; incrementSeconds: number };
  /** Called for each game event (moves, clock updates, game over). */
  onEvent?: (event: QCMatchEvent) => void | Promise<void>;
  /** Tags for the match's record (Event, Site, Date, Round) and the QCRelease tag. */
  record?: MatchRecordOptions;
  /**
   * Stops the match when it aborts: the match ends with the reason `abort`
   * and no winner, once the player that is choosing has answered.
   */
  signal?: AbortSignal;
}

/** A finished match: the runner's result and the game's PGN 1.0 record. */
export interface PlayedMatch extends QCGameResult {
  /**
   * The game as a Quantum Chess PGN 1.0 record, with the rules it was played
   * under and its start. It replays to the board the match ended on.
   */
  pgn: string;
  /**
   * The ply of the match's start, from the starting FEN: the start's history
   * holds the moves below it, and the match played totalPly - startPly.
   * What each of the match's moves' players said about it is on its record,
   * as `meta`.
   */
  startPly: number;
}

// ---------------------------------------------------------------------------
// Game runner
// ---------------------------------------------------------------------------

export interface GameRunner {
  /**
   * Play a match between two players. Returns the result when the game ends.
   *
   * @example
   * ```typescript
   * import { createGameRunner, RandomPlayer } from "@quantum-native/quantum-chess-sdk";
   * import { createReferenceBot } from "@quantum-native/quantum-chess-sdk/node";
   *
   * const runner = await createGameRunner();
   * const opponent = createReferenceBot({ depth: 2 });
   * const result = await runner.playMatch(
   *   new RandomPlayer("my-bot"),
   *   opponent,
   *   { onEvent: (e) => { if (e.type === "move") console.log(e.moveRecord.moveString); } }
   * );
   * console.log(`Result: ${result.result} (${result.reason})`);
   * opponent.dispose();
   * ```
   */
  playMatch(
    white: QCPlayer,
    black: QCPlayer,
    options?: PlayMatchOptions
  ): Promise<PlayedMatch>;

  /** Clean up resources. Call when done with the runner. */
  dispose(): void;
}

/**
 * Create a game runner. Initializes the quantum simulation engine.
 * Call once, reuse for multiple games.
 *
 * @example
 * ```typescript
 * const runner = await createGameRunner();
 * ```
 */
export async function createGameRunner(): Promise<GameRunner> {
  // Load the canonical chess-on-QF library. Each QCGame instance
  // shares this module but owns its own quantum state, so no port
  // pooling layer is needed — adapters are inherently isolated.
  const module = await loadQCGameModule();

  function createAdapter() {
    return new QuantumChessQuantumAdapterWasm(module);
  }

  // Track live adapters so dispose() can release their underlying
  // QCGame instances (which factorize their qudits out of the shared
  // QF state).
  const live = new Set<QuantumChessQuantumAdapterWasm>();

  return {
    async playMatch(white, black, options = {}) {
      const ruleset = options.ruleset ?? "split merge";
      const rules = rulesForRuleset(ruleset);
      if (!rules) throw new Error(`playMatch: "${ruleset}" is not a ruleset`);
      const start = typeof options.start === "string" ? parsePositionString(options.start) : options.start;
      if (start === null) throw new QCRefusalError("bad_start", `playMatch: could not read the start position "${options.start}"`);
      if (start && !startFenReads(start.startingFen)) {
        throw new QCRefusalError("bad_start", `playMatch: could not read the start position's FEN "${start.startingFen}"`);
      }

      checkMaxPly(options.maxPly, "playMatch");
      const config: QCMatchConfig = {
        white,
        black,
        rules,
        maxPly: options.maxPly ?? (start ? positionPly(start) : 0) + BOT_MATCH_MAX_PLY,
        timeControl: options.timeControl,
        forcedOutcome: options.forcedOutcome,
        // The record says Rules 1.0, so the start is replayed under them: an
        // illegal setup or history move, or an outcome it can't have, is refused.
        startingPosition: start
          ? {
              startingFen: start.startingFen,
              ...(start.setupMoves?.length ? { setupMoves: start.setupMoves } : {}),
              history: start.history ?? [],
              ...(start.endingMeasurement ? { endingMeasurement: start.endingMeasurement } : {}),
              rulesVersion: QC_RULES_VERSION
            }
          : undefined,
      };

      // Every simulation this match makes, its explorers' included. An
      // explorer releases its own, and the match's end releases whatever is
      // left and forgets them all, so a runner that plays many matches
      // doesn't keep one entry per turn for as long as it lives.
      const mine: QuantumChessQuantumAdapterWasm[] = [];
      const track = () => {
        const a = createAdapter();
        mine.push(a);
        live.add(a);
        return a;
      };
      const quantum = track();
      const adapterFactory = track;
      const runner = new QCMatchRunner(config);

      const stop = () => runner.abort();
      try {
         // Set up first, as run() does, so a signal that was already aborted
         // stops the match before anyone is asked for a move.
         try {
           runner.initialize(quantum, config);
         } catch (e) {
           if (e instanceof ReplayRefusedError) throw new QCRefusalError("bad_start", `playMatch: the start position doesn't replay: ${e.message}`);
           throw e;
         }
         const startPly = runner.getEngine()!.getGameData().board.ply;
         // A recorded ending measurement belongs to a start whose moves reach a measured ending.
         if (start?.endingMeasurement) {
           const engine = runner.getEngine()!;
           const standing = engine.gameEndingAfterMove(engine.getMoveHistory().at(-1)?.capturedPiece ?? ".");
           if (standing?.kind !== "measure") {
             throw new QCRefusalError("bad_start", "playMatch: the start has an ending measurement, but its moves reach no measured ending");
           }
         }
         if (options.signal?.aborted) stop();
         else options.signal?.addEventListener("abort", stop, { once: true });
         let result: QCGameResult;
         try {
           result = await runner.runLoop(options.onEvent, adapterFactory);
         } catch (e) {
           if (isRecordedEndingRefusal(e)) throw new QCRefusalError("bad_start", `playMatch: the start's ending measurement doesn't fit its position: ${e.message}`);
           throw e;
         }
         // The record carries the setup as the engine played it, each
         // measurement with its outcome, not as the caller wrote it.
         const played = runner.getEngine()?.getGameData().position;
         const recorded: QCMatchConfig = config.startingPosition && played?.setupMoves
           ? { ...config, startingPosition: { ...config.startingPosition, setupMoves: [...played.setupMoves] } }
           : config;
         return {
           ...result,
           pgn: matchRecordPgn(recorded, result, options.record),
           startPly,
         };
      } finally {
         options.signal?.removeEventListener("abort", stop);
         for (const a of mine) {
           a.dispose();
           live.delete(a);
         }
      }
    },

    dispose() {
      for (const a of live) a.dispose();
      live.clear();
    }
  };
}
