/**
 * playMatch: two players, one match, its result and its PGN record. The
 * engine module loads once and is shared; each match makes and releases its
 * own simulations.
 *
 *   const played = await playMatch(myBot, createReferenceBot());
 *   console.log(played.result, played.reason);
 */

import { QC_RULES_VERSION, positionPly, type QChessPosition } from "./core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";
import { BOT_MATCH_MAX_PLY, QCMatchRunner } from "./match-runner";
import { readStart } from "./start";
import { checkRecordTags, gameRecordPgn, pgnResultOf, type MatchRecordOptions } from "./record";
import { ReplayRefusedError, checkForcedOutcome } from "./engine";
import { QCRefusalError, isRecordedEndingRefusal } from "./refusal";
import { rulesForRuleset } from "./rules-presets";
import { checkMaxPly } from "./max-ply";
import { publicEvent, publicResult } from "./public-surface";
import type {
  AppMatchEvent,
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
   * Measurement outcomes the caller fixes, by ply from the starting FEN, for
   * a run that replays outcomes it already knows, such as a seeded self-play
   * run. A ply not listed is drawn by the engine. The table is read when the
   * move at a ply is played, so a harness may fill it as the game goes. The
   * players cannot set it. An outcome other than "m1" or "m0" rejects
   * playMatch with a RangeError when its ply is played.
   */
  forcedOutcomes?: Readonly<Record<number, QCForcedOutcome>>;
  /**
   * Time control (optional): each side's starting time in seconds, above 0,
   * and the increment each move played adds, 0 or more. Both are required
   * and finite; anything else is a RangeError. Without it the match is
   * untimed.
   */
  timeControl?: { initialSeconds: number; incrementSeconds: number };
  /**
   * Called for each game event (moves, clock updates, errors, game over).
   * The match waits for each call, a promise it returns included, before
   * going on. An error it throws, or its promise's rejection, rejects
   * playMatch with that error: the handler is the caller's own code, not a
   * player's.
   */
  onEvent?: (event: QCMatchEvent) => void | Promise<void>;
  /** Tags for the match's record (Event, Site, Date, Round). */
  record?: MatchRecordOptions;
  /**
   * Stops the match when it aborts: the match ends at once with the reason
   * `abort` and no winner, without waiting for the player that is choosing
   * or starting. Its answer, when it comes, is dropped.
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

/** A time control the match can run: a finite start above 0 and a finite increment of 0 or more, both given. */
function checkTimeControl(timeControl: PlayMatchOptions["timeControl"]): void {
  if (timeControl === undefined) return;
  if (timeControl === null || typeof timeControl !== "object") {
    throw new RangeError(`playMatch: timeControl must be an object with initialSeconds and incrementSeconds, not ${String(timeControl)}`);
  }
  const { initialSeconds, incrementSeconds } = timeControl;
  if (typeof initialSeconds !== "number" || !Number.isFinite(initialSeconds) || initialSeconds <= 0) {
    throw new RangeError(`playMatch: timeControl.initialSeconds must be a finite number above 0, not ${String(initialSeconds)}`);
  }
  if (typeof incrementSeconds !== "number" || !Number.isFinite(incrementSeconds) || incrementSeconds < 0) {
    throw new RangeError(`playMatch: timeControl.incrementSeconds must be a finite number of 0 or more, not ${String(incrementSeconds)}`);
  }
}

/**
 * Play a match between two players, to its end or the ply limit.
 *
 * @example
 * ```typescript
 * import { playMatch, RandomPlayer } from "@quantum-native/quantum-chess-sdk";
 * import { createReferenceBot } from "@quantum-native/quantum-chess-sdk/node";
 *
 * const opponent = createReferenceBot();
 * const played = await playMatch(new RandomPlayer("my-bot"), opponent, {
 *   onEvent: (e) => { if (e.type === "move") console.log(e.moveRecord.moveString); },
 * });
 * console.log(`Result: ${played.result} (${played.reason})`);
 * opponent.dispose();
 * ```
 */
export function playMatch(white: QCPlayer, black: QCPlayer, options: PlayMatchOptions = {}): Promise<PlayedMatch> {
  // The runner's views, records and diagnostics are the game's: the players
  // and the caller see their public types' members only.
  const onEvent = options.onEvent;
  return play(white, black, { ...options, onEvent: onEvent && ((e) => onEvent(publicEvent(e))) }, "public");
}

/** playMatch's options for the game's own tools: each move event's record is an AppMoveRecord. */
export interface AppPlayMatchOptions extends Omit<PlayMatchOptions, "onEvent"> {
  onEvent?: (event: AppMatchEvent) => void | Promise<void>;
}

/**
 * playMatch for the game's own tools (the ladder's fingerprint): the same
 * match with the engine's own objects. Its events' and result's records are
 * AppMoveRecords, with the piece each move took and what the engine saw of
 * the mover; its players' views are AppEngineViews, with the rules; its
 * result's diagnostics are AppGameDiagnostics.
 */
export function playAppMatch(white: QCPlayer, black: QCPlayer, options: AppPlayMatchOptions = {}): Promise<PlayedMatch> {
  return play(white, black, options, "app");
}

async function play(
  white: QCPlayer,
  black: QCPlayer,
  options: AppPlayMatchOptions,
  surface: "public" | "app",
): Promise<PlayedMatch> {
  const module = await loadQCGameModule();
  const ruleset = options.ruleset ?? "split merge";
  const rules = rulesForRuleset(ruleset);
  if (!rules) throw new RangeError(`playMatch: "${ruleset}" is not a ruleset`);
  const start = options.start === undefined ? undefined : readStart(options.start);

  checkMaxPly(options.maxPly, "playMatch");
  checkTimeControl(options.timeControl);
  checkRecordTags("playMatch", white.name, black.name, options.record);
  const forced = options.forcedOutcomes;
  const config: QCMatchConfig = {
    white,
    black,
    rules,
    maxPly: options.maxPly ?? (start ? positionPly(start) : 0) + BOT_MATCH_MAX_PLY,
    ...(surface === "public" ? { publicViews: true } : {}),
    timeControl: options.timeControl,
    // An outcome is checked as its ply is played, since the table may be filled as the game goes.
    ...(forced
      ? {
          forcedOutcome: (_choice: QCMoveChoice, ply: number) => {
            const outcome = forced[ply] ?? null;
            checkForcedOutcome(outcome ?? undefined, `playMatch: forcedOutcomes[${ply}]`);
            return outcome;
          },
        }
      : {}),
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

  // Every simulation this match makes, its explorers' included. An explorer
  // releases its own, and the match's end releases whatever is left.
  const mine: QuantumChessQuantumAdapterWasm[] = [];
  const track = () => {
    const a = new QuantumChessQuantumAdapterWasm(module);
    mine.push(a);
    return a;
  };
  const quantum = track();
  const runner = new QCMatchRunner(config);

  const stop = () => runner.abort();
  try {
    // Set up first, as run() does, so a signal that was already aborted
    // stops the match before anyone is asked for a move.
    try {
      runner.initialize(quantum);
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
      const played = await runner.runLoop(track, options.onEvent);
      result = surface === "public" ? publicResult(played) : played;
    } catch (e) {
      if (isRecordedEndingRefusal(e)) throw new QCRefusalError("bad_start", `playMatch: the start's ending measurement doesn't fit its position: ${e.message}`);
      throw e;
    }
    // The record's start is the engine's: the setup as it played, each
    // measurement with its outcome, not as the caller wrote it.
    return {
      ...result,
      pgn: gameRecordPgn(
        {
          white: white.name,
          black: black.name,
          rules,
          start: runner.getEngine()!.getGameData().position,
          moves: result.moveHistory,
          result: pgnResultOf(result.result, result.reason),
          ...(result.endingMeasurement ? { endingMeasurement: result.endingMeasurement } : {}),
        },
        options.record,
      ),
      startPly,
    };
  } finally {
    options.signal?.removeEventListener("abort", stop);
    for (const a of mine) a.dispose();
  }
}
