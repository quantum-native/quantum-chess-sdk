import { isSuperposed, type QChessGameData } from "../core";
import type {
  QCPlayer,
  AppEngineView,
  QCEngineView,
  QCExplorer,
  QCMoveChoice,
  QCMoveMeta,
  QCClock,
  QCGameResult,
  QCLegalMove
} from "../types";
import type { QCMoveSource } from "../move-source";
import { isLegalChoice, moveStringToChoice, unrefusedMoves } from "../move-choice";
import { budgetMs, BUDGET_FLOOR_MS } from "../time-budget";
import { findCertainKingCapture, guardKingSafety } from "../king-risk";
import { UnreplayablePositionError } from "../engine-replay";
import { PureSDKAdapter } from "./pure-sdk-ai";
import { EngineCrashError, EngineDesyncError, EngineEndedGameError, engineLegalMoves, UntranslatableHistoryError } from "./xboard-protocol";
import { isUnderpromotion, standardMoves } from "../legal-moves";

/**
 * What a bot values: aqaqaq's personality options, scored for the side the
 * engine is searching for and never for its opponent. Field for field the
 * same as BotTaste in convex/botRoster.ts, which this package cannot import.
 * Every field's neutral value (NEUTRAL_AQAQAQ_TASTE) is the engine as it was
 * before these options existed.
 */
export interface AqaqaqTaste {
  /** False: the engine generates no split or merge for its own side ("White quantum"/"Black quantum"). */
  ownQuantum: boolean;
  /** Engine option "Correct measure eval"; false is the optimistic "more splits" scoring. */
  correctMeasureEval: boolean;
  /** "Split appetite", percent 0..300: scales the superposition discount on its own pieces. */
  splitAppetite: number;
  /** "Collapse preference", centipawns 0..200 per own superposed piece, by distance from whole. */
  collapsePreference: number;
  /** "Aggression", percent 0..300: scales its own threat terms. */
  aggression: number;
  /** "Split pressure", centipawns 0..200 per own superposed piece that can split onto a king-attacking square. */
  splitPressure: number;
}

export const NEUTRAL_AQAQAQ_TASTE: Readonly<AqaqaqTaste> = Object.freeze({
  ownQuantum: true,
  correctMeasureEval: true,
  splitAppetite: 100,
  collapsePreference: 0,
  aggression: 100,
  splitPressure: 0,
});

/** The integers the engine takes for each number in a taste. */
const TASTE_RANGES = {
  splitAppetite: [0, 300],
  collapsePreference: [0, 200],
  aggression: [0, 300],
  splitPressure: [0, 200],
} as const;

/**
 * The engine options a search sends for `taste`, the searching side being
 * `side`, in a game whose quantum rules are `quantumEnabled`. The opponent
 * keeps quantum moves whatever the taste; `quantumMoves` false takes them
 * from both sides for this one search. Correct measure eval only matters
 * when there are measurements to score. Both xboard adapters send these.
 *
 * Throws on a number the engine would refuse: it keeps the previous value
 * then, so the bot would play with the last bot's taste.
 */
export function tasteEngineOptions(
  taste: Readonly<AqaqaqTaste>,
  side: "w" | "b",
  quantumEnabled: boolean,
  quantumMoves = true,
): Array<[name: string, value: string]> {
  for (const [key, [lo, hi]] of Object.entries(TASTE_RANGES)) {
    const value = taste[key as keyof typeof TASTE_RANGES];
    if (!Number.isInteger(value) || value < lo || value > hi) {
      throw new RangeError(`taste ${key}=${value}: the engine takes an integer ${lo}..${hi}`);
    }
  }
  const both = quantumEnabled && quantumMoves;
  const own = both && taste.ownQuantum;
  const options: Array<[string, string]> = [
    ["White quantum", String(side === "w" ? own : both)],
    ["Black quantum", String(side === "b" ? own : both)],
  ];
  if (quantumEnabled) options.push(["Correct measure eval", String(taste.correctMeasureEval)]);
  options.push(
    ["Split appetite", String(taste.splitAppetite)],
    ["Collapse preference", String(taste.collapsePreference)],
    ["Aggression", String(taste.aggression)],
    ["Split pressure", String(taste.splitPressure)],
  );
  return options;
}

/**
 * Minimal interface matching the existing AIPort from apps/web/src/ai/AIPort.ts.
 * This avoids importing directly from the web app.
 */
export interface EnginePort {
  readonly name: string;
  readonly supportsQuantum: boolean;
  initialize(): Promise<void>;
  /**
   * Both loaders take the position's setup moves from `gameData` and replay
   * them before the history (`moveHistory` replaces `position.history`). A
   * port whose engine cannot replay a setup refuses the next search with
   * UnreplayablePositionError rather than searching a different board.
   */
  loadPosition(gameData: import("../core").QChessGameData): void;
  loadPositionWithHistory?(
    gameData: import("../core").QChessGameData,
    moveHistory: string[]
  ): void;
  getBestMove(options: {
    maxDepthPly?: number;
    maxTimeMs?: number;
    quantumEnabled?: boolean;
    difficulty?: number;
    /** xboard adapters only: root lines to search (see NodeXBoardAdapter). */
    multiPV?: number;
    /** xboard adapters only: last line is the best move of the other class. */
    pairClasses?: boolean;
    /** xboard adapters only: root moves to leave out, SDK notation. */
    excludeMoves?: string[];
    /** xboard adapters only: the root moves the game accepts, SDK notation.
     *  An engine that supports it searches only these. */
    legalMoves?: string[];
    /** xboard adapters only: the bot's taste for this search. Absent = neutral. */
    taste?: Readonly<AqaqaqTaste>;
    /**
     * xboard adapters only: false searches no split or merge for either
     * side, this search only; the game's quantum rules and the engine's
     * quantum plies stay as they are. Absent = true.
     */
    quantumMoves?: boolean;
  }): Promise<{
    moveString: string;
    /** Search score in centipawns, white's point of view. */
    evaluation?: number;
    /** Depth the search completed. */
    depth?: number;
    /** Wall time of the whole call, ms, as the adapter measured it. */
    timeMs?: number;
    /** Search time the engine itself reported, ms. */
    engineMs?: number;
    /** The search's root lines, best first; line 1 is `moveString`. */
    candidateMoves?: string[];
    /** Diagnostic lines the engine printed during the search (D14). */
    telemetry?: string[];
  }>;
  /** Eval-bar numbers from one paired search (xboard adapters only). */
  getPairedEval?(): Promise<{ classicalCp: number | null; quantumCp: number | null }>;
  stop(): void;
  dispose(): void;
}

export interface AqaqaqOptions {
  difficulty?: number; // 0-100
  quantumEnabled?: boolean;
  /** Cap on one move's thinking time; the clock can only lower it. */
  maxTimeMs?: number;
  maxDepthPly?: number; // fixed depth limit (xboard sd command)
  /**
   * Throw an AqaqaqFallbackError instead of playing a move the engine's own
   * search didn't produce (a MultiPV alternative, a retry, the PureSDK
   * fallbacks, a random move). The reference bot runs strict so that a
   * fallback is scored as a loss with its cause rather than credited to the
   * engine.
   * The king guard is a policy, not a fallback, and is governed by
   * `kingGuard`. Default false.
   */
  strict?: boolean;
  /**
   * The one-ply king-safety guard: take a certain king capture without
   * searching, and replace an engine move whose king risk is above 0.99
   * with a move whose risk is below 0.01, when one exists (guardKingSafety,
   * KING_MARGIN). Default on at difficulty 50 and up.
   */
  kingGuard?: boolean;
  /**
   * Whether the king guard works to a deadline. Default true: it gets
   * GUARD_SHARE of the move's budget, at most GUARD_MAX_MS, and lets the
   * engine's move stand when that runs out, so a busy machine can change
   * what is played. False: the guard always finishes and none of its time
   * comes out of the search, so the move depends only on the position and
   * the engine's search. The reference bot runs this way.
   */
  guardTimeLimit?: boolean;
  /**
   * The search must end by reaching `maxDepthPly`, never its time limit. A
   * search that stopped short of the depth with its time spent throws
   * AqaqaqFallbackError("search_timed_out"), whatever `strict` says. For a
   * player whose moves must not depend on the machine (the reference bot).
   * A search the engine ends early on its own (a forced line) is kept.
   */
  fixedDepthOnly?: boolean;
  /**
   * What the bot values, sent with each of its own searches; evals always
   * run neutral. With `ownQuantum` false no path (engine, alternative line,
   * king guard, fallback) plays a split or merge. Default neutral.
   */
  taste?: Readonly<AqaqaqTaste>;
  /**
   * Superposed squares above which the bot considers no split or merge, for
   * either side: its search generates none, and no path plays one. A search
   * through many superposed pieces grows with every quantum move it tries,
   * so this keeps a fixed-depth search to seconds on the boards that grow
   * the most. When the side to move has no standard move past the cutoff,
   * the bot keeps its quantum moves and searches as it would below the
   * cutoff. Absent: no cutoff.
   */
  quantumCutoff?: number;
  /**
   * Log to the console each move the king guard replaces. Default false:
   * the guard is part of how the bot chooses, and a bot that plays it often
   * would fill a run's output.
   */
  debug?: boolean;
}

/**
 * The squares in superposition on the board: the count `quantumCutoff`
 * compares. Exact, as the board's probabilities are exactly 0 or 1 unless
 * the square really is superposed.
 */
export function superposedSquareCount(view: QCEngineView): number {
  return view.gameData.board.probabilities.filter(isSuperposed).length;
}

/** Strict mode refused to play anything but the engine's own move. */
export class AqaqaqFallbackError extends Error {
  /** Identifier-shaped cause, the same one a fallback's meta would carry. */
  readonly reason: string;
  constructor(reason: string, cause?: unknown) {
    super(
      `aqaqaq strict mode: no engine move (${reason})` +
        (cause instanceof Error ? `: ${cause.message}` : ""),
      cause === undefined ? undefined : { cause }
    );
    this.name = "AqaqaqFallbackError";
    this.reason = reason;
  }
}

/** The guard's share of the move budget, and its ceiling in ms. */
const GUARD_SHARE = 0.15;
const GUARD_MAX_MS = 500;
/** fixedDepthOnly: a search that used this share of its time limit ran out of it. */
const TIMED_OUT_SHARE = 0.95;
/** The PureSDK fallbacks' time, inside what is left of the budget. */
const FALLBACK_MIN_MS = 250;
const FALLBACK_D3_MAX_MS = 2000;
const FALLBACK_D1_MAX_MS = 1000;

type EngineResult = Awaited<ReturnType<EnginePort["getBestMove"]>>;

interface Picked {
  choice: QCMoveChoice;
  meta: QCMoveMeta;
}

/**
 * Wraps an AIPort-shaped WASM adapter (WasmXBoardAdapter or NodeXBoardAdapter)
 * behind the QCPlayer interface so it plugs into
 * QCMatchRunner.
 *
 * Every move it returns carries `meta`: which path produced it (the
 * engine's search, an alternative line, a retry, the king guard, or a
 * fallback) and why, with the search's depth, score and time.
 */
export class AqaqaqAdapter implements QCPlayer {
  readonly name: string;
  readonly author = "Quantum Chess";
  readonly description = "Built-in Aqaqaq chess AI";

  private readonly ai: EnginePort;
  private readonly options: AqaqaqOptions;
  private readonly kingGuard: boolean;

  /** Expose quantum setting so the match runner can filter legal moves. */
  readonly quantumEnabled: boolean;

  /** Diagnostic lines from the last search, when the port forwards them. */
  lastTelemetry: readonly string[] = [];

  constructor(ai: EnginePort, options: AqaqaqOptions = {}) {
    this.ai = ai;
    this.name = ai.name || "Aqaqaq";
    this.options = options;
    this.quantumEnabled = options.quantumEnabled ?? true;
    this.kingGuard = options.kingGuard ?? (options.difficulty ?? 50) >= 50;
  }

  async initialize(): Promise<void> {
    await this.ai.initialize();
  }

  async chooseMove(
    view: AppEngineView,
    explorer: QCExplorer,
    clock: QCClock | null
  ): Promise<QCMoveChoice> {
    const { choice, meta } = await this.pick(view, explorer, clock);
    return { ...choice, meta };
  }

  /** Every path to a move; chooseMove stamps the result. */
  private async pick(
    askedView: AppEngineView,
    explorer: QCExplorer,
    clock: QCClock | null
  ): Promise<Picked> {
    // A turn asked again, after the engine refused or failed on an answer,
    // goes as a first ask does over the legal moves left: the search, the
    // king guard and every fallback see only those.
    const open = unrefusedMoves(askedView);
    const gameView = open === askedView.legalMoves ? askedView : { ...askedView, legalMoves: open };
    // A bot without its own quantum moves, or past its quantum cutoff, is
    // offered none, so neither the engine's move check nor any fallback below
    // can play one. Unless it has no other move: a bot's taste never decides
    // that the game is over.
    const cutoff = this.options.quantumCutoff;
    const pastCutoff = cutoff !== undefined && superposedSquareCount(gameView) > cutoff;
    const standard = this.options.taste?.ownQuantum === false || pastCutoff ? standardMoves(gameView.legalMoves) : null;
    const view = standard && standard.length > 0 ? { ...gameView, legalMoves: standard } : gameView;
    // Past the cutoff the search leaves out the opponent's quantum moves too,
    // unless the bot had no standard move and kept its quantum ones.
    const quantumMoves = !(pastCutoff && view !== gameView);
    // Telemetry is per move: no path may report the previous move's lines.
    this.lastTelemetry = [];
    const startedAt = Date.now();
    const budget = budgetMs(clock, this.options.maxTimeMs ?? 5000);
    const deadline = startedAt + budget;
    // Without a time limit the guard takes nothing from the search's budget.
    const guardMs = this.kingGuard && explorer && this.options.guardTimeLimit !== false
      ? Math.min(GUARD_MAX_MS, Math.round(budget * GUARD_SHARE))
      : 0;

    // A certain king capture wins on the spot: no search needed.
    if (this.kingGuard) {
      const capture = findCertainKingCapture(view, explorer);
      if (capture) return { choice: capture, meta: { source: "certain_capture" } };
    }

    this.loadHistory(view);
    let result: EngineResult;
    const limits = searchLimits(deadline - Date.now() - guardMs);
    try {
      result = await this.ai.getBestMove({
        ...this.searchOptions(view, quantumMoves),
        ...limits
      });
    } catch (err) {
      // Engine failed entirely (timeout, crash, refused history, ended the
      // game). Try progressively simpler fallbacks before giving up.
      console.error(`[Aqaqaq] getBestMove threw:`, err);
      return this.fallback(view, explorer, deadline, reasonForEngineError(err), err);
    }
    this.lastTelemetry = result.telemetry ?? [];
    this.refuseTimedOut(result, limits);
    const searched = searchMeta(result);

    // The engine plays on its own simulator (QCE), which can diverge from
    // the SDK's QuantumForge board, and its output is parsed here: check
    // the move against the SDK's legal moves before playing it.
    const primary = parseEngineMove(result.moveString, view);
    if (primary && isLegalChoice(primary, view.legalMoves)) {
      return this.guard(view, explorer, { choice: primary, meta: { source: "engine", ...searched } },
        alternativesOf(result, view, primary), deadline, guardMs);
    }

    const reason = primary ? "illegal_in_sdk" : "parse_failed";
    console.warn(`[Aqaqaq] Engine move "${result.moveString}" refused (${reason}).`);
    this.refuseInStrict(reason);

    // The search's other root lines, best first.
    const alternatives = alternativesOf(result, view, null);
    if (alternatives.length > 0) {
      return this.guard(view, explorer,
        { choice: alternatives[0], meta: { source: "candidate", reason, ...searched } },
        alternatives.slice(1), deadline, guardMs);
    }

    // One more search from a freshly loaded history, without the bad move
    // (when it was a move at all: the engine can't exclude a string it
    // never meant).
    let retry: EngineResult;
    try {
      this.loadHistory(view);
      retry = await this.ai.getBestMove({
        ...this.searchOptions(view, quantumMoves),
        ...searchLimits(deadline - Date.now() - guardMs),
        ...(primary ? { excludeMoves: [result.moveString.trim().replace(/\.m[01]$/, "")] } : {})
      });
    } catch (err) {
      console.error(`[Aqaqaq] Retry search threw:`, err);
      return this.fallback(view, explorer, deadline, reason, err);
    }
    this.lastTelemetry = retry.telemetry ?? [];
    const second = parseEngineMove(retry.moveString, view);
    if (second && isLegalChoice(second, view.legalMoves)) {
      return this.guard(view, explorer, { choice: second, meta: { source: "retry", reason, ...searchMeta(retry) } },
        alternativesOf(retry, view, second), deadline, guardMs);
    }
    return this.fallback(view, explorer, deadline, reason, undefined);
  }

  private searchOptions(view: AppEngineView, quantumMoves: boolean) {
    return {
      quantumMoves,
      maxDepthPly: this.options.maxDepthPly,
      quantumEnabled: this.options.quantumEnabled ?? view.rules.quantumEnabled,
      difficulty: this.options.difficulty ?? 50,
      taste: this.options.taste,
      // The engine's board can hold probabilities the game's simulator does
      // not (tiny ghosts, drift), and a move built on them gets refused.
      legalMoves: engineLegalMoves(view.legalMoves)
    };
  }

  private loadHistory(view: QCEngineView): void {
    if (this.ai.loadPositionWithHistory) {
      const history = view.moveHistory.map((r) => r.moveString);
      this.ai.loadPositionWithHistory({ ...view.gameData }, history);
    } else {
      this.ai.loadPosition({ ...view.gameData });
    }
  }

  /** fixedDepthOnly: a search its time limit stopped short of the depth is not this player's move. */
  private refuseTimedOut(result: EngineResult, limits: { maxTimeMs: number; maxDepthPly?: number }): void {
    if (!this.options.fixedDepthOnly) return;
    const depth = this.options.maxDepthPly;
    if (depth === undefined) throw new Error("AqaqaqAdapter: fixedDepthOnly needs maxDepthPly");
    const reached = result.depth ?? 0;
    const spent = (result.engineMs ?? result.timeMs ?? 0) >= TIMED_OUT_SHARE * limits.maxTimeMs;
    if (limits.maxDepthPly !== undefined || (reached < depth && spent)) {
      throw new AqaqaqFallbackError("search_timed_out");
    }
  }

  private refuseInStrict(reason: string, cause?: unknown): void {
    if (this.options.strict) throw new AqaqaqFallbackError(reason, cause);
  }

  /** The king guard around a searched move. Off: the move stands. */
  private guard(
    view: QCEngineView,
    explorer: QCExplorer,
    picked: Picked,
    alternatives: QCMoveChoice[],
    deadline: number,
    guardMs: number
  ): Picked {
    if (!this.kingGuard) return picked;
    // The guard gets guardMs from when it starts, and never runs past the
    // move's deadline plus that share: a search that overran eats into it.
    // Without a time limit it runs to the end.
    const now = Date.now();
    const guardDeadline = this.options.guardTimeLimit === false
      ? Number.POSITIVE_INFINITY
      : Math.min(now + guardMs, deadline + guardMs);
    // No time left at all: looking would mean replaying the game into the
    // explorer on a clock that is already spent.
    if (now >= guardDeadline) {
      return { choice: picked.choice, meta: { reason: "guard_timeout", ...picked.meta } };
    }
    const g = guardKingSafety(view, explorer, picked.choice, alternatives, guardDeadline);
    if (g.replacedBy) {
      if (this.options.debug) console.warn(`[Aqaqaq] King guard replaced a move that loses the king (risk ${g.engineRisk}).`);
      const { depth, engineMs } = picked.meta;
      return {
        choice: g.choice,
        meta: compact({
          source: "king_guard",
          reason: g.replacedBy === "candidate" ? "king_lost_safe_line" : "king_lost_safe_move",
          depth,
          engineMs,
          kingRisk: g.risk ?? undefined,
          engineKingRisk: g.engineRisk ?? undefined
        })
      };
    }
    const meta: QCMoveMeta = { ...picked.meta };
    if (g.risk !== null) meta.kingRisk = g.risk;
    if (g.timedOut && !meta.reason) meta.reason = "guard_timeout";
    return { choice: picked.choice, meta };
  }

  /**
   * Fallback chain when the WASM engine fails or all its moves are illegal:
   *  1. Short-depth classical search via PureSDKAdapter (depth 3)
   *  2. Single-ply evaluation (depth 1)
   *  3. Random legal move
   * Strict mode throws instead.
   */
  private async fallback(
    view: QCEngineView,
    explorer: QCExplorer,
    deadline: number,
    reason: string,
    cause: unknown
  ): Promise<Picked> {
    this.refuseInStrict(reason, cause);

    const steps: Array<{ source: QCMoveSource; depth: number; maxMs: number; samples: number }> = [
      { source: "fallback_d3", depth: 3, maxMs: FALLBACK_D3_MAX_MS, samples: 4 },
      { source: "fallback_d1", depth: 1, maxMs: FALLBACK_D1_MAX_MS, samples: 2 }
    ];
    for (const step of steps) {
      try {
        const search = new PureSDKAdapter(step.source, {
          maxDepth: step.depth,
          maxTimeMs: Math.max(FALLBACK_MIN_MS, Math.min(step.maxMs, deadline - Date.now())),
          sampleCount: step.samples
        });
        const move = await search.chooseMove(view, explorer, null);
        if (!isLegalChoice(move, view.legalMoves)) throw new Error(`illegal fallback move ${JSON.stringify(move)}`);
        console.warn(`[Aqaqaq] Fallback: ${step.source} played (${reason}).`);
        const { meta, ...choice } = move;
        return {
          choice: choice as QCMoveChoice,
          meta: compact({ source: step.source, reason, depth: meta?.depth, scoreCp: meta?.scoreCp })
        };
      } catch (e) {
        console.warn(`[Aqaqaq] Fallback: ${step.source} failed:`, e);
      }
    }

    const random = pickRandomLegalMove(view.legalMoves);
    if (random) {
      console.warn(`[Aqaqaq] Fallback: using random legal move (${reason}).`);
      return { choice: random, meta: { source: "random", reason } };
    }
    // No legal moves at all: let the match runner handle it.
    throw cause instanceof Error ? cause : new Error(`aqaqaq has no move (${reason})`);
  }

  /**
   * Load a position into the AI engine for eval.
   * Must be called before requestDualEval when the AI isn't playing moves.
   * The port replays setup moves itself, or refuses the eval when the engine
   * cannot be given them (see engine-replay).
   */
  loadPosition(gameData: QChessGameData): void {
    this.ai.loadPosition({ ...gameData });
  }

  /**
   * The eval bars' two numbers at the current position, white-perspective:
   * the best classical move and the best move of any kind, scored in one
   * paired search so both come from the same depth. Both null when the
   * adapter has no paired eval.
   */
  async requestDualEval(): Promise<{ classicalCp: number | null; quantumCp: number | null }> {
    if (!this.ai.getPairedEval) return { classicalCp: null, quantumCp: null };
    return this.ai.getPairedEval();
  }

  onGameOver(_result: QCGameResult): void {
    this.ai.stop();
  }

  dispose(): void {
    this.ai.dispose();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A search's time limit for `ms` of thinking. The engine's shortest `st` is
 * BUDGET_FLOOR_MS; below that the clock is nearly out, so the search is
 * also held to depth 1 and answers at once rather than taking the floor
 * back from a reserve the budget kept.
 */
function searchLimits(ms: number): { maxTimeMs: number; maxDepthPly?: number } {
  const maxTimeMs = Math.max(0, Math.floor(ms));
  return maxTimeMs >= BUDGET_FLOOR_MS ? { maxTimeMs } : { maxTimeMs, maxDepthPly: 1 };
}

/** Identifier-shaped cause for an engine call that threw. */
function reasonForEngineError(err: unknown): string {
  if (err instanceof EngineDesyncError) return "history_rejected";
  if (err instanceof EngineEndedGameError) return "engine_ended_game";
  // Before the message checks: an assertion's file name can say "timeout".
  if (err instanceof EngineCrashError) return "engine_crashed";
  if (err instanceof UnreplayablePositionError) return "unreplayable_position";
  if (err instanceof UntranslatableHistoryError) return "untranslatable_history";
  if (err instanceof Error) {
    if (/timeout|timed out/i.test(err.message)) return "timeout";
    if (/no legal move/i.test(err.message)) return "engine_no_move";
  }
  return "engine_threw";
}

/** The search fields of a meta, leaving out what the port didn't report. */
function searchMeta(result: EngineResult): Partial<QCMoveMeta> {
  return compact({
    depth: result.depth,
    scoreCp: result.evaluation,
    engineMs: result.engineMs ?? result.timeMs
  });
}

function compact<T extends object>(o: T): T {
  for (const k of Object.keys(o) as Array<keyof T>) {
    if (o[k] === undefined) delete o[k];
  }
  return o;
}

/**
 * The search's legal alternatives to `played`, in the engine's order,
 * from its MultiPV lines.
 */
function alternativesOf(result: EngineResult, view: QCEngineView, played: QCMoveChoice | null): QCMoveChoice[] {
  const out: QCMoveChoice[] = [];
  const playedKey = played ? JSON.stringify(played) : null;
  for (const line of result.candidateMoves ?? []) {
    const choice = parseEngineMove(line, view);
    if (!choice || !isLegalChoice(choice, view.legalMoves)) continue;
    const key = JSON.stringify(choice);
    if (key === playedKey || out.some((c) => JSON.stringify(c) === key)) continue;
    out.push(choice);
  }
  return out;
}

/** A random legal move, each pair of squares once: a promotion becomes a queen. */
function pickRandomLegalMove(legalMoves: readonly QCLegalMove[]): QCMoveChoice | null {
  const all = legalMoves.filter((m) => !isUnderpromotion(m));
  if (all.length === 0) return null;
  return all[Math.floor(Math.random() * all.length)];
}

// ---------------------------------------------------------------------------
// Move parsing
// ---------------------------------------------------------------------------

/**
 * Read the engine's move by qc-core's move grammar ("e2-e4", "e7-e8q",
 * "b1^a3c3", "a3c3^b5", any ".m0"/".m1" dropped). Null when the string is
 * not a move, or names no piece for a pawn that promotes (D10): either way
 * the caller records a parse failure instead of playing something else.
 */
function parseEngineMove(moveString: string, view: QCEngineView): QCMoveChoice | null {
  const choice = moveStringToChoice(moveString.trim());
  if (!choice) return null;
  if (choice.type === "standard" && !choice.promotion) {
    const option = view.legalMoves.find((m) => m.type === "standard" && m.from === choice.from && m.to === choice.to);
    if (option?.type === "standard" && option.promotion !== undefined) return null;
  }
  return choice;
}
