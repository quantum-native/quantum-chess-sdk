// One xboard (CECP) conversation with one aqaqaq engine process: the
// handshake, the options, the history sync and its check, the move search,
// the eval bars' bounded paired search, the recovery after a search the
// driver gave up on, and the reading of every line the engine prints. Both
// adapters run their engine through it: the browser's WasmXBoardAdapter (a
// Web Worker) and the SDK's NodeXBoardAdapter (a worker thread, or the
// engine on the driver's own thread). What both keep across the engines
// they start is XBoardEngineAdapter's. Each supplies the transport and keeps
// what is its own: how the engine is started and stopped, the clock a
// search is timed on, how it logs and reports. Browser-safe.
//
// One driver serves one engine process. A restarted engine gets a new one,
// so nothing the old engine was sent or said carries over.

import type { QChessBoardState } from "../core";
import { tasteEngineOptions, type AqaqaqTaste } from "./aqaqaq-adapter";
import { groupSearchLine, pairedEvalFromLines, pvMoveTokens, type SearchLine } from "./search-lines";
import {
  announcesEndSetup,
  EngineCrashError,
  EngineDesyncError,
  EngineEndedGameError,
  engineSanToSdkMove,
  formatSt,
  HISTORY_SYNC_MS,
  historySyncLines,
  isEngineDeathLine,
  isEngineTelemetry,
  isNoMove,
  isOptionWarning,
  isRejectionLine,
  isResultLine,
  moveFromEngine,
  moveToEngine,
  parseEffectiveLine,
  planHistorySync,
  type EngineHistory,
  type EnginePosition,
} from "./xboard-protocol";

/** How the driver reaches the engine's stdin. */
export interface XBoardTransport {
  /**
   * Hand one line to the engine. A returned promise is waited on before the
   * next line: the Node adapter yields a task per line, which the engine on
   * the driver's own thread needs for its Asyncify rewinds.
   */
  send(line: string): void | Promise<void>;
}

/** What the driver tells its adapter about. Each adapter logs in its own way. */
export interface XBoardDriverHooks {
  /** A diagnostic line (isEngineTelemetry): warn now, and keep it with the search under way. */
  telemetry(line: string): void;
  /** A line worth a warning that no search asked about, such as a refusal outside a history check. */
  warn(line: string): void;
  /** Engine stderr that is not telemetry. */
  stderr?(line: string): void;
  /** Every line to and from the engine, for a debug log. */
  traffic?(direction: "to" | "from", line: string): void;
  /** Every thinking line the engine prints, in a search or out of one (pondering). */
  thinking?(line: ThinkingLine): void;
  /**
   * A ping the engine should have answered went unanswered, after `what`: it
   * is wedged, and reusing it would corrupt whatever runs next.
   */
  unresponsive?(what: string): void;
}

/** One xboard thinking line: "<depth> <score> <time-cs> <nodes> <pv...>". */
export interface ThinkingLine {
  depth: number;
  /** Centipawns for the engine's side to move. */
  cp: number;
  /** The engine's own time for the search so far, centiseconds, on its clock. */
  timeCs: number;
  nodes: number;
  /** The PV field as printed, "" when there is none. */
  pvText: string;
  /** The PV's move tokens (pvMoveTokens). */
  pv: string[];
}

/** The search options the engine echoed ("# effective ..."), as it printed them. */
export interface EffectiveOptions {
  /** The last echo at `new`. */
  new?: Record<string, string>;
  /** The echo at the last search's `go`. */
  go?: Record<string, string>;
}

/** Everything setOptions sends for one search. */
export interface EngineOptionSet {
  /** The searching side; the taste's quantum flag is its own. */
  side: "w" | "b";
  taste: Readonly<AqaqaqTaste>;
  /** False: neither side's quantum flag is on for this search, whatever the taste and the game. */
  quantumMoves: boolean;
  /** `option Strength`, 0..100. */
  difficulty: number;
  quantumEnabled: boolean;
  /** `option QCE ply` for a quantum game; a classical game sends 0. */
  qcePly: number;
  /** `option Full movegen ply` for a quantum game; a classical game sends 0. */
  movegenPly: number;
}

/**
 * A clock of the host's, read at `go` and after the move: the Node adapter's
 * worker-thread CPU time. With `movePoll` the move wait is timed on it as
 * well, read every `everyMs`, instead of on the wall.
 */
export interface HostClock {
  /** The clock's reading in ms; null when the host cannot say. */
  read(): Promise<number | null>;
  movePoll: {
    everyMs: number;
    /** The wait still gives up after this many times its window in wall time. */
    wallBackstop: number;
    /** The crash a null reading means, once the wait is under way. */
    lost: string;
  } | null;
}

/** One move search (searchMove). */
export interface MoveSearch {
  position: EnginePosition;
  options: EngineOptionSet;
  /** The `st` budget, ms. Default 5000. */
  timeMs?: number;
  /** `sd`, when set. */
  depth?: number;
  /** `option MultiPV`. Default 1, and never less. */
  multiPV?: number;
  /** `option Pair classes`. Default false. */
  pairClasses?: boolean;
  /** Root moves to leave out, SDK notation. Default none. */
  excludeMoves?: readonly string[];
  /** The root moves the game accepts, SDK notation, for an engine that takes `legal`. */
  legalMoves?: readonly string[];
  clock?: HostClock;
  /** Called once the history is in and the options are set, just before the search starts. */
  beforeGo?(): void;
}

/** A search's move line and what the driver had read of the search when it came. */
export interface MoveLine {
  /** The engine's move, engine notation ("e2e4", "0000"). */
  engineMove: string;
  /** The "Measurement: N" the engine reported for it, if any. */
  measurement: number | null;
  /** The last iteration's root lines, best first, side-to-move view. */
  lines: SearchLine[];
  /** The last thinking line of the search. */
  last: ThinkingLine | null;
}

/** A finished move search. */
export interface MoveAnswer extends MoveLine {
  /** The `option MultiPV` the search ran with. */
  multiPV: number;
  /** SDK notation, with ".mN" when the engine measured. */
  moveString: string;
  /** Wall ms from `go` to the move. */
  engineMs: number;
  /** The host clock's ms from `go` to after the move, when both reads answered. */
  clockMs?: number;
}

/** A move wait that ran out its window. Same message as ever, which callers match on. */
export class MoveTimeoutError extends Error {
  constructor() {
    super("Timeout waiting for move");
  }
}

/**
 * Lines 2.. of a search's root lines as SDK moves, best first: the
 * candidates a multi-PV search offers besides its move. A line whose first
 * move cannot be read on `board` is left out.
 */
export function candidateMovesOf(lines: readonly SearchLine[], board: QChessBoardState): string[] {
  return lines
    .slice(1)
    .map((l) => (l.pv[0] ? engineSanToSdkMove(l.pv[0], board) : null))
    .filter((m): m is string => m !== null);
}

/** One bounded paired search (pairedEval). */
export interface PairedEvalSearch {
  position: EnginePosition;
  options: EngineOptionSet;
  /** The `st` budget, ms. The move wait gives up at twice it. */
  timeMs: number;
  /** Called once `go` is out: from here the search can be cut (cutPairedEval). */
  afterGo?(): void;
}

/** What a bounded paired search found. */
export interface PairedEvalAnswer {
  /**
   * White's view; both null when the search timed out, ended without a move
   * line, or finished no iteration, and when the driver was closed after the
   * move line came in (then `lines` still holds what the search posted).
   */
  classicalCp: number | null;
  quantumCp: number | null;
  /** The move wait ran out and the engine was stopped and resynced. */
  timedOut: boolean;
  /** The last complete iteration's lines, best first, side-to-move view, when the search answered. */
  lines: SearchLine[];
  /**
   * Wall ms from arming the move wait to the end of the search, including a
   * cut search's draining ping (up to CUT_PING_MS), as the web adapter's log
   * always measured it.
   */
  searchMs: number;
}

/** How long the handshake waits for `feature done=1`, and then for its closing pong. */
const HANDSHAKE_MS = 15_000;
/** How long a recovery waits for the pong that proves the engine idle. */
const RECOVERY_PING_MS = 5_000;
/** How long a cut paired search waits for the pong that drains a late `?`'s refusal. */
const CUT_PING_MS = 5_000;
/**
 * The record's stand-in for the move a paired search played: it matches no
 * game move, so the next sync takes it back.
 */
const EVAL_MOVE = "(eval)";

/** "<depth> <score> <time-cs> <nodes> [pv...]", scored for the side to move. */
const THINKING_LINE = /^\s*(\d+)\s+([+-]?\d+)\s+(\d+)\s+(\d+)(?:\s+(.*))?$/;
/**
 * The same line, less one the engine posts with a blank PV field
 * ("<d> <s> <t> <n> ", trailing space and nothing after it), which it does
 * when its PV walk refuses the first move, mostly in quantum positions
 * (search.cpp). This is the grammar NodeXBoardAdapter always read; see
 * XBoardDriverOptions.blankPvLines.
 */
const THINKING_LINE_WITH_PV = /^\s*(\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)(?:\s+(.+))?$/;

export interface XBoardDriverOptions {
  /** `option Seed`, sent once to this engine when set. */
  seed?: number;
  /**
   * What a thinking line with a blank PV field is. "read" (the default, the
   * browser adapter's reading) takes it as a thinking line with no PV.
   * "skip" ignores it: no capture, no thinking hook. NodeXBoardAdapter
   * skips them, as it always has, because the engine's long self-play
   * strength runs and the reference bot's strength runs compare its readings
   * (depth, score, lines) across weeks.
   */
  blankPvLines?: "read" | "skip";
}

/** What the driver believes the engine's board holds. */
type EngineState = EngineHistory & { moves: string[] };

/** A move wait timed on the host clock: its poll, its reader, and its reading at `go`. */
type MovePoll = NonNullable<HostClock["movePoll"]> & { read: HostClock["read"]; start: number };

type Pending<T> = {
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
  timeout: ReturnType<typeof setTimeout> | undefined;
};

function thrownMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The move of a move line: "move <m>", or the old "<num>. ... <m>". */
function engineMoveOf(line: string): string {
  if (line.startsWith("move ")) return line.slice(5).trim();
  const m = line.match(/\.\s*\.\.\.\s*(\S+)/);
  return m ? m[1] : line.trim();
}

export class XBoardDriver {
  /** Set once the engine has died; every later wait on it fails with it at once. */
  crash: EngineCrashError | null = null;
  /**
   * The engine's echoes of its effective options. A build without the echo
   * leaves `new` and `go` absent; a search that printed none at its `go`
   * leaves `go` absent.
   */
  readonly effectiveOptions: EffectiveOptions = {};
  /**
   * Every complaint the engine printed about an option (isOptionWarning): an
   * option the build does not have, a value it refused. The engine then runs
   * on its previous value.
   */
  readonly optionWarnings: string[] = [];

  private takesLegalList = false;
  private takesEndSetupCommand = false;
  private closed = false;
  /**
   * What the engine's board holds. Includes the quantum flag: the engine's
   * hash table persists across searches, so a quantum best move would
   * otherwise come back through a hash cutoff in a classical search at the
   * same position (D13).
   */
  private held: EngineState | null = null;
  /** The engine is in force mode: a usermove does not start a search. */
  private inForceMode = false;
  /** The taste and quantum options the engine holds, as last sent (setOptions). */
  private readonly sentOptions = new Map<string, string>();
  /** The paired search under way (pairedEval), and whether it was cut. */
  private pairedSearch: { cut: boolean } | null = null;

  private movePending: Pending<MoveLine> | null = null;
  private featureDonePending: Pending<void> | null = null;
  private readonly pingPending = new Map<string, (answered: boolean) => void>();
  private pingCounter = 0;
  /** Set while a history is going in: the engine's refusals of it. */
  private historyRejections: string[] | null = null;
  /** The search under way's lines, from just before its `go` to its move. */
  private capture: { lines: SearchLine[]; last: ThinkingLine | null } | null = null;
  /** The last "Measurement: N", taken by the move line after it. */
  private pendingMeasurement: number | null = null;
  /** `option Seed`, sent once to this engine when set. */
  private readonly seed: number | undefined;
  /** THINKING_LINE, or THINKING_LINE_WITH_PV for blankPvLines "skip". */
  private readonly thinkingLine: RegExp;

  constructor(
    private readonly transport: XBoardTransport,
    private readonly hooks: XBoardDriverHooks,
    options: XBoardDriverOptions = {},
  ) {
    this.seed = options.seed;
    this.thinkingLine = options.blankPvLines === "skip" ? THINKING_LINE_WITH_PV : THINKING_LINE;
  }

  /** The engine's protover features include legal=1 (it takes a "legal" list). */
  get takesLegal(): boolean {
    return this.takesLegalList;
  }

  /** The engine's protover features include endsetup=1 (it takes END_SETUP_COMMAND). */
  get takesEndSetup(): boolean {
    return this.takesEndSetupCommand;
  }

  /** Closed by close(): it sends nothing more, and nothing waits on it. */
  get isClosed(): boolean {
    return this.closed;
  }

  // -----------------------------------------------------------------------
  // Sending
  // -----------------------------------------------------------------------

  /** One line to the engine. Nothing once closed. */
  send(line: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.hooks.traffic?.("to", line);
    return Promise.resolve(this.transport.send(line));
  }

  /**
   * The xboard handshake, ending with a ping: `protover 2` and its features,
   * then `new`, `force`, `post` (thinking lines), `easy` unless the engine
   * may ponder, and the starting options. The pong proves the engine took
   * all of it, so its echo at `new` and any complaint about an option have
   * arrived by the time this returns.
   */
  async handshake(ponder: boolean, options: EngineOptionSet): Promise<void> {
    const featureDone = this.waitForFeatureDone(HANDSHAKE_MS);
    await this.send("protover 2");
    await featureDone;
    await this.send("new");
    await this.send("force");
    this.inForceMode = true;
    await this.send("post");
    if (!ponder) await this.send("easy");
    await this.setOptions(options);
    if (!(await this.syncPing(HANDSHAKE_MS))) {
      throw this.crash ?? new Error("Engine did not answer a ping after its handshake");
    }
  }

  /**
   * The engine options for one search. The taste options and the quantum
   * flags go only when their value changed; the engine clears its hash tables
   * at the first search after any of them changes, and a resent equal value
   * changes nothing.
   */
  private async setOptions(o: EngineOptionSet): Promise<void> {
    // xboard option syntax: option NAME=VALUE. Strength is 0-100.
    await this.send(`option Strength=${o.difficulty}`);
    // Quantum flags go as the literal "true"/"false": an old engine read any
    // other spelling as no value and stayed quantum. The bot's own side gets
    // its taste's quantum flag, the opponent the game's, neither when the
    // search leaves quantum moves out, and correct measure eval rides along
    // in a quantum game (tasteEngineOptions).
    const q = o.quantumEnabled;
    for (const [name, value] of tasteEngineOptions(o.taste, o.side, q, o.quantumMoves)) {
      if (this.sentOptions.get(name) === value) continue;
      await this.send(`option ${name}=${value}`);
      this.sentOptions.set(name, value);
    }
    // QCE ply: how many plies use the real quantum simulator rather than the
    // 16-lane sample one. Full movegen ply: how many generate every split
    // and merge. A classical game needs neither.
    await this.send(`option QCE ply=${q ? o.qcePly : 0}`);
    await this.send(`option Full movegen ply=${q ? o.movegenPly : 0}`);
    // Only when asked: an unseeded engine stays on its clock seeding, and a
    // build without the option answers with a warning (optionWarnings).
    // Once per engine; it reseeds from it on every `new`.
    if (this.seed !== undefined && !this.sentOptions.has("Seed")) {
      await this.send(`option Seed=${this.seed}`);
      this.sentOptions.set("Seed", String(this.seed));
    }
    // Never let the engine resign: it answers a resign with a result line and
    // no move. Game end is the SDK's call; a search always wants a move back.
    await this.send(`option Can resign=false`);
  }

  // -----------------------------------------------------------------------
  // The engine's board
  // -----------------------------------------------------------------------

  /** Forget the engine's board, so the next sync replays from `new`. */
  forgetBoard(): void {
    this.held = null;
  }

  /**
   * Bring the engine's board to `position`: take back what it holds past the
   * shared prefix and feed the rest when the start and quantum flag match
   * (planHistorySync), otherwise `new` and every move, marking the end of the
   * setup for an engine that takes it. Then check the engine took all of it
   * (checkHistory). Returns the record of what the engine now holds; the
   * caller keeps it, because forgetBoard() can drop the driver's copy while
   * a search runs and the move must then land on the discarded record.
   */
  private async syncHistory(position: EnginePosition, quantumEnabled: boolean): Promise<EngineState> {
    // In force mode a usermove does not start a search.
    if (!this.inForceMode) {
      await this.send("force");
      this.inForceMode = true;
    }
    // Refusals are collected from the first history line on. A send that
    // yields a task lets the engine refuse a move before the last one is
    // sent: the engine on the driver's thread always does.
    const rejected: string[] = [];
    this.historyRejections = rejected;
    const { fen, moves, setupCount } = position;
    const plan = planHistorySync(this.held, fen, quantumEnabled, moves, setupCount);
    const endSetupAt = this.takesEndSetupCommand ? setupCount : 0;
    try {
      for (const line of historySyncLines(plan, fen, moves, endSetupAt)) await this.send(line);
    } catch (err) {
      this.historyRejections = null;
      throw err;
    }
    if (plan.kind === "reset") this.inForceMode = true;
    // Recorded before the check, so a forgetBoard() during it still clears it.
    const state: EngineState = { fen, moves: [...moves], quantumEnabled, setupCount };
    this.held = state;
    await this.checkHistory(rejected);
    return state;
  }

  /**
   * Ping after the history and collect what the engine refused on the way.
   * The pong proves every usermove before it was processed, so any refusal
   * has been printed by then. A refused move leaves the engine a side behind
   * and a search would answer for the wrong side (D1), so a refusal forgets
   * the engine's board and throws. Waiting here also keeps a long replay out
   * of the move deadline (D6), and keeps output from before it, such as the
   * mate line the previous search printed after its move, off the new search.
   */
  private async checkHistory(rejected: string[]): Promise<void> {
    let answered: boolean;
    try {
      answered = await this.syncPing(HISTORY_SYNC_MS);
    } finally {
      this.historyRejections = null;
    }
    if (rejected.length === 0 && answered) return;
    this.held = null;
    if (this.closed) throw new Error("Engine disposed");
    // The engine died on the replay: say so, not that it refused the history.
    if (this.crash) throw this.crash;
    if (!answered) this.hooks.unresponsive?.("its history");
    throw new EngineDesyncError(
      rejected,
      answered ? undefined : `no pong within ${HISTORY_SYNC_MS}ms (engine did not resync; recycle the worker)`,
    );
  }

  // -----------------------------------------------------------------------
  // Searching
  // -----------------------------------------------------------------------

  /**
   * One move search, start to finish: options, history, limits, `go`, the
   * move, and force mode again. The move goes on the engine's record. A
   * search that does not answer is stopped and the engine brought back to
   * idle (recover) before the error is thrown; one that cannot be brought
   * back says to recycle the engine.
   */
  async searchMove(req: MoveSearch): Promise<MoveAnswer> {
    const timeMs = req.timeMs ?? 5000;
    const multiPV = Math.max(1, req.multiPV ?? 1);
    await this.setOptions(req.options);
    const state = await this.syncHistory(req.position, req.options.quantumEnabled);

    // Limits after the history: the engine drops its exclude and legal lists
    // whenever the position changes (usermove, setboard, new) and after each
    // `go`. `st` takes fractional seconds.
    await this.send(`st ${formatSt(timeMs)}`);
    if (req.depth) await this.send(`sd ${req.depth}`);
    // Sent on every search: the engine keeps option values across searches,
    // so a plain search after a multi-PV one must put them back.
    await this.send(`option MultiPV=${multiPV}`);
    await this.send(`option Pair classes=${req.pairClasses ? "true" : "false"}`);
    for (const m of req.excludeMoves ?? []) await this.send(`exclude ${moveToEngine(m)}`);
    if (this.takesLegalList && req.legalMoves?.length) {
      await this.send(`legal ${req.legalMoves.map(moveToEngine).join(" ")}`);
    }

    delete this.effectiveOptions.go;
    req.beforeGo?.();
    // `st` is a target, not a ceiling: the engine checks its clock every few
    // thousand nodes, and one node on an entangled board can cost seconds in
    // WASM (measured on the development tree with `st 10`: answers at 10.5
    // to 13.2 s, once past 17.5 s). The grace grows with the search so a
    // long paired search is not cut off as a wedge.
    const atGo = req.clock ? await req.clock.read() : null;
    const windowMs = timeMs + Math.max(5000, timeMs);
    const poll = req.clock?.movePoll && atGo !== null ? { ...req.clock.movePoll, read: req.clock.read, start: atGo } : undefined;
    // Nothing a capture reads (a thinking line, a measurement) comes before
    // `go`: the history pong drained the replay, and the engine sits idle in
    // force mode. So the capture can start after the clock read.
    const wait = this.awaitMove(windowMs, poll);
    // A crash can fail the wait during the `go` send, before the await below
    // takes it; that await still sees the rejection.
    wait.catch(() => {});
    const goAt = performance.now();
    await this.startSearch();
    let line: MoveLine;
    try {
      line = await wait;
    } catch (err) {
      // Giving up does not stop the engine: it keeps searching, then plays
      // its move on its own board and leaves force mode, and its late move
      // line would resolve whatever search waits by then, on a different
      // position. So stop it and wait until it is idle before throwing.
      const idle = await this.recover();
      if (!idle && !this.closed && !(err instanceof EngineCrashError)) {
        // Wedged or gone (dying during the recovery included): reusing it
        // would corrupt whatever runs next. The original wording stays
        // first, for the callers' recycle heuristics. A crash that failed
        // the wait itself is thrown as it is, the cause in its own words.
        throw new Error(`${thrownMessage(err)} (engine did not resync; recycle the worker)`, { cause: err });
      }
      throw err;
    }
    const engineMs = performance.now() - goAt;
    await this.enterForce();
    // After `force`: an engine that ponders thinks on from its move until
    // force stops it, and an await before force would let that ponder fill
    // the hash table and change the next search.
    const atMove = atGo === null ? null : await req.clock!.read();

    if (isNoMove(line.engineMove)) {
      // The engine logs a best move before its board refuses it, so its move
      // record no longer lines up with its board for an undo: start over.
      this.held = null;
      throw new Error("Engine returned no legal move");
    }
    // The engine played the move on its board; the next sync builds on it.
    state.moves.push(line.measurement !== null ? `${line.engineMove}.m${line.measurement}` : line.engineMove);
    return {
      ...line,
      multiPV,
      moveString: moveFromEngine(line.engineMove, line.measurement ?? undefined),
      engineMs,
      ...(atGo !== null && atMove !== null ? { clockMs: atMove - atGo } : {}),
    };
  }

  /**
   * The eval bars' two numbers at `position`, from one paired search
   * (`MultiPV=2`, `Pair classes`) bounded by `go st`: the best move of any
   * kind, and the best classical move in the same quantum game, in white's
   * view. The engine posts one line per root line each iteration, worst
   * first, scored for the side to move (`options.side`).
   *
   * Why not `analyze`: aqaqaq's analyze ignores `sd` and only checks stdin at
   * iteration boundaries. At deep depths an iteration takes seconds, so
   * `exit` queues up and stale info lines from a prior analyze leak into the
   * next call's capture. `go st` self-terminates on the wall clock and
   * reports `move <m>` as a hard sync point.
   *
   * A search that does not answer within twice its budget is stopped and the
   * engine brought back to idle (recover); it answers nulls rather than
   * throwing. One cut short (cutPairedEval) returns the last iteration the
   * engine finished. A dead engine throws its crash.
   */
  async pairedEval(req: PairedEvalSearch): Promise<PairedEvalAnswer> {
    await this.setOptions(req.options);
    const state = await this.syncHistory(req.position, req.options.quantumEnabled);

    // One search now does what two 1.5 s searches did. The engine keeps
    // option values across searches, so every search sends both.
    await this.send("option MultiPV=2");
    await this.send("option Pair classes=true");
    await this.send(`st ${formatSt(req.timeMs)}`);

    const start = performance.now();
    // Hard fallback in case `move <m>` never arrives (e.g. engine already in
    // some weird state): 2× the wall-clock budget.
    const wait = this.awaitMove(req.timeMs * 2);
    wait.catch(() => {});
    const search = { cut: false };
    this.pairedSearch = search;
    let ended: { line: MoveLine } | { error: unknown };
    try {
      await this.startSearch();
      req.afterGo?.();
      ended = { line: await wait };
    } catch (error) {
      ended = { error };
    } finally {
      this.pairedSearch = null;
    }

    // The `?` can reach the engine just after the search ended on its own,
    // and an idle engine answers it with an "invalid command/move" line. A
    // pong proves that line, if any, came and went while nothing was
    // listening for refusals, so it cannot land on the next search's history
    // check. A search that timed out is drained by its recovery instead.
    const timedOut = "error" in ended && ended.error instanceof MoveTimeoutError;
    if (search.cut && !timedOut && !this.closed && !this.crash) {
      const idle = await this.syncPing(CUT_PING_MS);
      if (!idle) this.hooks.unresponsive?.("a cut eval");
    }
    const searchMs = performance.now() - start;

    const none = { classicalCp: null, quantumCp: null };
    if ("error" in ended) {
      // A dead engine is the caller's to replace.
      if (this.crash) throw this.crash;
      if (timedOut) await this.recover();
      else if (!this.closed) await this.endPairedEval(state, false);
      // A result line, or a close, ends the eval with no lines.
      return { ...none, timedOut, lines: [], searchMs };
    }
    const { lines, engineMove } = ended.line;
    if (this.closed) return { ...none, timedOut: false, lines, searchMs };
    await this.endPairedEval(state, !isNoMove(engineMove));
    const sign = req.options.side === "w" ? 1 : -1;
    return { ...pairedEvalFromLines(lines.map((l) => ({ ...l, cp: l.cp * sign }))), timedOut: false, lines, searchMs };
  }

  /**
   * After a paired search: `go` played a move on the engine's board and
   * exited force mode. It goes on the record as a placeholder that matches
   * no game move, so the next sync takes it back with one undo
   * (planHistorySync). Forgetting the board instead replayed the whole game
   * from `new` before the bot's next move, which late in a quantum game ran
   * past HISTORY_SYNC_MS. A search that ended on a result line or a refused
   * move leaves the engine's record out of step with its board (the
   * game-end flag, a logged move its board refused), so that one still
   * starts over.
   */
  private endPairedEval(state: EngineState, played: boolean): Promise<void> {
    if (played) state.moves.push(EVAL_MOVE);
    else this.forgetBoard();
    return this.enterForce();
  }

  /**
   * Stop the paired search under way, if any and not stopped already: the
   * engine ends it with `move`, posting what it has, and pairedEval returns
   * the last complete iteration. A move search is never cut; it runs to its
   * own limit.
   */
  cutPairedEval(): void {
    const search = this.pairedSearch;
    if (!search || search.cut || !this.movePending) return;
    search.cut = true;
    void this.send("?");
  }

  /**
   * Wait for the next search's move line, capturing its thinking lines; the
   * window as armMove reads it. Then startSearch.
   */
  private awaitMove(windowMs: number, poll?: MovePoll): Promise<MoveLine> {
    this.capture = { lines: [], last: null };
    this.pendingMeasurement = null;
    return this.armMove(windowMs, poll);
  }

  /** Send `go`. The engine leaves force mode and searches. */
  private startSearch(): Promise<void> {
    this.inForceMode = false;
    return this.send("go");
  }

  /** Put the engine back in force mode, as after a search. */
  private async enterForce(): Promise<void> {
    await this.send("force");
    this.inForceMode = true;
  }

  /**
   * Bring the engine back to idle after the driver stopped waiting on a
   * search: send the stop, then a ping. Commands are processed in order and
   * the pong only comes once the interrupted search has finished, so it
   * proves the search's move line has already arrived (and been dropped,
   * with nothing waiting on it). Forgets the engine's board either way.
   * False when the engine is dead, closed, or did not answer.
   */
  private async recover(): Promise<boolean> {
    this.held = null;
    this.inForceMode = false;
    this.capture = null;
    // A dead engine answers no `?` and no ping.
    if (this.crash || this.closed) return false;
    let idle: boolean;
    try {
      await this.send("?");
      idle = await this.syncPing(RECOVERY_PING_MS);
      await this.enterForce();
    } catch {
      // The transport is gone (the worker died): nothing left to resync.
      idle = false;
    }
    this.pendingMeasurement = null;
    if (this.closed) return false;
    if (!idle) this.hooks.unresponsive?.("an abandoned search");
    return idle;
  }

  /**
   * Round-trip a `ping`/`pong`; true when the engine answered within
   * `timeoutMs`. The engine processes commands in order, so a pong proves
   * everything sent before the ping has been consumed. Resolves rather than
   * throws: the callers decide what an engine that did not answer means.
   */
  async syncPing(timeoutMs: number): Promise<boolean> {
    if (this.crash || this.closed) return false;
    const tag = String(++this.pingCounter);
    const answered = new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        this.pingPending.delete(tag);
        resolve(false);
      }, timeoutMs);
      this.pingPending.set(tag, (ok) => {
        clearTimeout(timeout);
        resolve(ok);
      });
    });
    await this.send(`ping ${tag}`);
    return answered;
  }

  // -----------------------------------------------------------------------
  // Life and death
  // -----------------------------------------------------------------------

  /** The engine is dead: keep the first cause and fail everything waiting on it. */
  engineDied(err: EngineCrashError): void {
    this.crash ??= err;
    this.failPending(this.crash);
  }

  /** Done with this engine: send nothing more, and fail what waits with `reason`. */
  close(reason: string): void {
    this.closed = true;
    this.held = null;
    this.failPending(new Error(reason));
  }

  private failPending(err: Error): void {
    this.capture = null;
    const move = this.movePending;
    this.movePending = null;
    if (move) {
      clearTimeout(move.timeout);
      move.reject(err);
    }
    const feature = this.featureDonePending;
    this.featureDonePending = null;
    if (feature) {
      clearTimeout(feature.timeout);
      feature.reject(err);
    }
    // The pong can no longer come; report the engine gone now rather than
    // after the waiter's full timeout.
    const pings = [...this.pingPending.values()];
    this.pingPending.clear();
    for (const done of pings) done(false);
  }

  // -----------------------------------------------------------------------
  // Waits
  // -----------------------------------------------------------------------

  private waitForFeatureDone(timeoutMs: number): Promise<void> {
    if (this.crash) return Promise.reject(this.crash);
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.featureDonePending = null;
        reject(new Error("Timeout waiting for feature done"));
      }, timeoutMs);
      this.featureDonePending = { resolve, reject, timeout };
    });
  }

  /**
   * Arm the wait for a move line. On the wall clock it times out after
   * `windowMs`. With `poll` the window is the host clock's instead, read
   * every `poll.everyMs`: on a loaded machine a thread-CPU `st` takes many
   * times its length in wall time. A host that hangs without spending its
   * clock still gives up at `wallBackstop` times the window; one that can no
   * longer read its clock is gone, and fails the wait at once.
   */
  private armMove(windowMs: number, poll?: MovePoll): Promise<MoveLine> {
    if (this.crash) return Promise.reject(this.crash);
    return new Promise<MoveLine>((resolve, reject) => {
      const pending: Pending<MoveLine> = { resolve, reject, timeout: undefined };
      const timedOut = () => {
        this.movePending = null;
        this.capture = null;
        reject(new MoveTimeoutError());
      };
      if (!poll) {
        pending.timeout = setTimeout(timedOut, windowMs);
      } else {
        const wallDeadline = performance.now() + windowMs * poll.wallBackstop;
        const check = async (): Promise<void> => {
          const now = await poll.read();
          // Answered, or failed by a close or a crash, meanwhile.
          if (this.movePending !== pending) return;
          if (now === null) {
            this.engineDied(new EngineCrashError(poll.lost));
            return;
          }
          if (now - poll.start >= windowMs || performance.now() >= wallDeadline) {
            timedOut();
            return;
          }
          // Every path that answers the move clears `timeout`, so it must name the live timer.
          pending.timeout = setTimeout(() => void check(), poll.everyMs);
        };
        pending.timeout = setTimeout(() => void check(), poll.everyMs);
      }
      this.movePending = pending;
    });
  }

  // -----------------------------------------------------------------------
  // Reading
  // -----------------------------------------------------------------------

  /** Engine stderr. Its AQAQAQ-* lines are telemetry. */
  receiveStderr(line: string): void {
    if (isEngineTelemetry(line, "stderr")) this.hooks.telemetry(line);
    else this.hooks.stderr?.(line);
  }

  /** One line of engine stdout. */
  receive(line: string): void {
    this.hooks.traffic?.("from", line);

    // Assertion failures (onAssertFail, engines/aqaqaq/src/compiler.cpp) and
    // the QCE shim's die() print "Fatal error:" and exit; the QF backend's
    // debug surfaces only appear when something went wrong. Without this
    // they would show only as a timeout.
    if (isEngineTelemetry(line, "stdout")) {
      this.hooks.telemetry(line);
      // In WASM the exit leaves the worker up, silent and idle: nothing will
      // answer, so fail now rather than at the end of the window.
      if (isEngineDeathLine(line)) this.engineDied(new EngineCrashError(line));
      return;
    }

    // The engine refusing part of the history it was just given. Only the
    // history check acts on it; an exclude it cannot parse is not a desync.
    if (isRejectionLine(line)) {
      if (this.historyRejections) this.historyRejections.push(line);
      else this.hooks.warn(line);
      return;
    }

    const effective = parseEffectiveLine(line);
    if (effective) {
      this.effectiveOptions[effective.at] = effective.options;
      return;
    }
    if (isOptionWarning(line)) {
      this.optionWarnings.push(line);
      return;
    }

    const measured = line.match(/^Measurement:\s*(\d+)/);
    if (measured) {
      this.pendingMeasurement = parseInt(measured[1], 10);
      return;
    }

    // The move: "move <m>", or the old "<num>. ... <m>". A move with nothing
    // waiting (the late answer of a search given up on) is dropped.
    if (line.startsWith("move ") || /^\d+\.\s*\.\.\./.test(line)) {
      const wait = this.movePending;
      if (wait) {
        this.movePending = null;
        clearTimeout(wait.timeout);
        const capture = this.capture;
        this.capture = null;
        const measurement = this.pendingMeasurement;
        this.pendingMeasurement = null;
        wait.resolve({ engineMove: engineMoveOf(line), measurement, lines: capture?.lines ?? [], last: capture?.last ?? null });
      }
      return;
    }

    // A result line instead of a move: the engine resigned or claimed a draw,
    // and no move is coming. Fail the search now rather than after its whole
    // window (`Can resign=false` stops the resign; an older build, or a draw
    // claim, can still land here). The wait is armed only after the history
    // pong, so a mate line the previous search printed after its move has
    // gone by. With no search waiting it is dropped: game end is the SDK's.
    if (isResultLine(line)) {
      const wait = this.movePending;
      if (wait) {
        this.movePending = null;
        this.capture = null;
        clearTimeout(wait.timeout);
        wait.reject(new EngineEndedGameError(line));
      }
      return;
    }

    if (line.startsWith("feature ") && /\blegal=1\b/.test(line)) this.takesLegalList = true;
    if (announcesEndSetup(line)) this.takesEndSetupCommand = true;
    // feature done=1 ends the protover handshake.
    if (line.includes("feature done=1") && this.featureDonePending) {
      const p = this.featureDonePending;
      this.featureDonePending = null;
      clearTimeout(p.timeout);
      p.resolve();
      return;
    }

    const pong = line.match(/^pong\s+(\S+)/);
    if (pong) {
      const done = this.pingPending.get(pong[1]);
      this.pingPending.delete(pong[1]);
      done?.(true);
      return;
    }

    // A thinking line. A multi-PV iteration is a run of lines sharing a
    // depth, worst first; groupSearchLine keeps the group best first.
    const thinking = this.thinkingLine.exec(line);
    if (thinking) {
      const pvText = thinking[5] ?? "";
      const t: ThinkingLine = {
        depth: parseInt(thinking[1], 10),
        cp: parseInt(thinking[2], 10),
        timeCs: parseInt(thinking[3], 10),
        nodes: parseInt(thinking[4], 10),
        pvText,
        pv: pvMoveTokens(pvText),
      };
      if (this.capture) {
        this.capture.lines = groupSearchLine(this.capture.lines, { depth: t.depth, cp: t.cp, pv: t.pv });
        this.capture.last = t;
      }
      this.hooks.thinking?.(t);
    }
  }
}
