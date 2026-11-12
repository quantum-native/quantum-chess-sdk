/**
 * High-level game runner for community AI development.
 *
 * Wraps QuantumForge initialization, adapter creation, pooling, and
 * match setup into a simple API. Users never touch QuantumForge directly.
 *
 * Usage:
 *   const runner = await createGameRunner();
 *   const result = await runner.playMatch(myAI, opponentAI);
 *   console.log(result.winner);
 */

import { CLASSICAL_START_FEN, QC_RULES_VERSION, type RulesConfig } from "./core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";
import { BOT_MATCH_MAX_PLY, QCMatchRunner } from "./match-runner";
import { matchRecordPgn, type MatchRecordOptions } from "./record";
import { DEFAULT_RULES, CLASSICAL_RULES } from "./rules-presets";
import type {
  QCPlayer,
  QCGameResult,
  QCMatchConfig,
  QCMatchEvent,
  QCMoveMeta
} from "./types";

// ---------------------------------------------------------------------------
// Game runner options
// ---------------------------------------------------------------------------

export interface PlayMatchOptions {
  /** Game rules. Defaults to quantum chess (splits, merges, measurements enabled). */
  rules?: Partial<RulesConfig>;
  /** Classical only — no quantum moves. Shorthand for disabling quantum rules. */
  classicalOnly?: boolean;
  /** Starting FEN. Defaults to standard chess starting position. */
  startingFen?: string;
  /** Moves that build a quantum starting position from the FEN (QCSetup); not game moves. */
  setupMoves?: string[];
  /** Move history to replay before starting (for resuming games). */
  history?: string[];
  /** Plies the match plays before it declares a draw. Default 500. */
  maxPly?: number;
  /**
   * Measurement outcomes the caller fixes, for a run that replays outcomes
   * it already knows, such as a seeded self-play run (QCMatchConfig.forcedOutcome).
   * The players cannot set this; without it every outcome is drawn.
   */
  forcedOutcome?: QCMatchConfig["forcedOutcome"];
  /** Time control (optional). */
  timeControl?: { initialSeconds: number; incrementSeconds: number; maxSeconds: number };
  /** Delay between moves in ms (for watching AI vs AI). Default 0. */
  moveDelayMs?: number;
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
   * What each move's player said about it (`QCMoveChoice.meta`), by ply from
   * the match's first move, null where it said nothing. For a bot: which path
   * produced the move (its search, its king guard, a fallback) and why.
   */
  moveMeta: (QCMoveMeta | null)[];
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
   * import { createGameRunner, PureSDKAdapter, RandomPlayer } from "@quantum-native/quantum-chess-sdk";
   *
   * const runner = await createGameRunner();
   * const result = await runner.playMatch(
   *   new RandomPlayer("my-bot"),
   *   new PureSDKAdapter("opponent", { maxDepth: 3 }),
   *   { onEvent: (e) => { if (e.type === "move") console.log(e.moveRecord.moveString); } }
   * );
   * console.log(`Winner: ${result.winner} (${result.reason})`);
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
      const rules: RulesConfig = options.classicalOnly
        ? { ...CLASSICAL_RULES, ...options.rules }
        : { ...DEFAULT_RULES, ...options.rules };

      const config: QCMatchConfig = {
        white,
        black,
        rules,
        maxPly: options.maxPly ?? BOT_MATCH_MAX_PLY,
        moveDelayMs: options.moveDelayMs,
        timeControl: options.timeControl,
        forcedOutcome: options.forcedOutcome,
        // The record says Rules 1.0, so the start is replayed under them: an
        // illegal setup or history move, or an outcome it can't have, is refused.
        startingPosition: options.startingFen || options.setupMoves?.length || options.history
          ? {
              startingFen: options.startingFen ?? CLASSICAL_START_FEN,
              ...(options.setupMoves?.length ? { setupMoves: options.setupMoves } : {}),
              history: options.history ?? [],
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

      // Move events arrive once per move played, in order.
      const moveMeta: (QCMoveMeta | null)[] = [];
      const onEvent = (event: QCMatchEvent) => {
        if (event.type === "move") moveMeta.push(event.choiceMeta ?? null);
        return options.onEvent?.(event);
      };
      const stop = () => runner.abort();
      try {
         // Set up first, as run() does, so a signal that was already aborted
         // stops the match before anyone is asked for a move.
         runner.initialize(quantum, config);
         if (options.signal?.aborted) stop();
         else options.signal?.addEventListener("abort", stop, { once: true });
         const result = await runner.runLoop(onEvent, adapterFactory);
         // The record carries the setup as the engine played it, each
         // measurement with its outcome, not as the caller wrote it.
         const played = runner.getEngine()?.getGameData().position;
         const recorded: QCMatchConfig = config.startingPosition && played?.setupMoves
           ? { ...config, startingPosition: { ...config.startingPosition, setupMoves: [...played.setupMoves] } }
           : config;
         return {
           ...result,
           pgn: matchRecordPgn(recorded, result, options.record),
           moveMeta,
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
