/**
 * Node.js xboard (CECP) adapter for the aqaqaq quantum chess engine.
 *
 * Speaks the xboard protocol, which aqaqaq was originally designed for.
 * xboard has full quantum support that UCI lacks:
 * - Native measurement outcome reporting via "Measurement: N" lines
 * - Incremental moves via "usermove" (no full position replay needed)
 * - All quantum options exposed (White quantum, QCE ply, Correct measure eval, etc.)
 * - Logs moves to gameMoves for proper pondering and repetition detection
 *
 * Protocol flow:
 *   1. Send "xboard" (engine starts in xboard mode by default — no-op)
 *   2. Send "protover 2" — engine replies with feature lines
 *   3. Wait for "feature done=1"
 *   4. Send option settings (level, easy, force, etc.)
 *   5. For each game:
 *      - Send "new" (resets state)
 *      - Optionally "setboard <fen>"
 *      - For each opponent move: "usermove <move>" (engine acks but doesn't move)
 *      - When it's the engine's turn: switch out of "force" mode with "go"
 *      - Engine sends "move <m>" or "Measurement: N\nmove <m>"
 *
 * The engine maintains its own board/QCE state across moves — no replay needed.
 */

import type { QChessBoardState, QChessGameData } from "../core";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { createRequire } from "node:module";

import { NEUTRAL_AQAQAQ_TASTE, tasteEngineOptions, type AqaqaqTaste, type EnginePort } from "./aqaqaq-adapter";
import { findAqaqaqFiles, loadAqaqaqModule, type AqaqaqModule } from "./aqaqaq-loader";
import { SerialQueue } from "../serial-queue";
import { engineReplayOf, UnreplayablePositionError } from "../engine-replay";
import { groupSearchLine, pairedEvalFromLines, pvMoveTokens, type SearchLine } from "./search-lines";
import {
  casePromotion,
  EngineCrashError,
  EngineDesyncError,
  EngineEndedGameError,
  engineSanToSdkMove,
  expectedSide,
  formatSt,
  HISTORY_SYNC_MS,
  isEngineDeathLine,
  isEngineTelemetry,
  isOptionWarning,
  isRejectionLine,
  isResultLine,
  announcesEndSetup,
  historySyncLines,
  parseEffectiveLine,
  planHistorySync,
  type EngineHistory,
} from "./xboard-protocol";

const __require = createRequire(import.meta.url);

function thrownMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Move format helpers
// ---------------------------------------------------------------------------

/**
 * Convert SDK move format to engine format.
 * - Standard: "e2-e4" → "e2e4" (strip dash)
 * - Split: "b1^a3c3" → unchanged (engine uses ^ natively)
 * - Merge: "a3c3^b5" → unchanged
 * - Measurement suffix: ".m0"/".m1" preserved on input (engine accepts these)
 * - Promotion letter cased for the mover: "e7-e8q" → "e7e8Q" (D12)
 */
function moveToEngine(moveString: string): string {
  const mSuffix = moveString.match(/\.m[01]$/)?.[0] ?? "";
  const base = mSuffix ? moveString.slice(0, -mSuffix.length) : moveString;
  if (base.includes("^")) return base + mSuffix;
  return casePromotion(base.replace(/-/g, "")) + mSuffix;
}

/**
 * Convert engine move format to SDK format.
 * - Standard: "e2e4" → "e2-e4" (add dash)
 * - Promotion: "e7e8q" → "e7-e8q"
 * - Splits/merges: contain ^, pass through. They never measure, and the
 *   move grammar gives them no .m, so a stray "Measurement: N" is dropped.
 * - Engine output omits .m suffix on bestmove; we may need to combine with
 *   the most recent "Measurement: N" line if the move triggered measurement
 */
function moveFromEngine(engineMove: string, measurementOutcome?: number): string {
  if (engineMove.includes("^")) return engineMove;
  if (engineMove === "0000" || engineMove === "(none)") return engineMove;

  // Standard move: insert dash
  const mMatch = engineMove.match(/^([a-h][1-8])([a-h][1-8])([nbrqNBRQ]?)$/);
  if (!mMatch) return engineMove;
  const [, src, dst, promo] = mMatch;
  const dashed = `${src}-${dst}${promo.toLowerCase()}`;
  return measurementOutcome !== undefined ? `${dashed}.m${measurementOutcome}` : dashed;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AISearchOptions {
  maxDepthPly?: number;
  maxTimeMs?: number;
  quantumEnabled?: boolean;
  difficulty?: number;
  /** Root lines to search (engine `option MultiPV`). Default 1. Each line
   *  lands in `latestLines`; the move played is still line 1's. */
  multiPV?: number;
  /** Make the last of the `multiPV` lines the best move of the other class
   *  (quantum vs classical) from line 1. With multiPV 2 this is the paired
   *  comparison: best move, and the best move of the other kind, scored in
   *  one search at one depth. */
  pairClasses?: boolean;
  /** Root moves (SDK notation) the search must not consider. */
  excludeMoves?: string[];
  /** Root moves (SDK notation) the game accepts. Sent to an engine that
   *  advertises the `legal` feature, which then searches only these. */
  legalMoves?: string[];
  /** The bot's taste, for its own move searches. Absent = neutral, which
   *  every analysis and eval search is. */
  taste?: Readonly<AqaqaqTaste>;
}


interface AIMoveResult {
  moveString: string;
  /** Line 1's score, centipawns, white's point of view. */
  evaluation?: number;
  depth?: number;
  timeMs?: number;
  /** Wall ms from `go` to the move: the search alone, without the history replay. */
  engineMs?: number;
  /** Lines 2..multiPV's first moves, SDK notation, best first. Only with multiPV > 1. */
  candidateMoves?: string[];
  measurementOutcome?: number;
  /** Diagnostic lines the engine printed during this search (see isEngineTelemetry). */
  telemetry?: string[];
}

/**
 * What the engine's search clock reads. "wall" is real time. "thread-cpu" is
 * the CPU time of the engine's worker thread, so `st 1` buys the same search
 * however busy the machine is; it needs `useWorker`.
 */
export type EngineClock = "wall" | "thread-cpu";

/** The search options the engine echoed ("# effective ..."), as it printed them. */
export interface EffectiveOptions {
  /** The last echo at `new`. */
  new?: Record<string, string>;
  /** The echo at the last search's `go`. */
  go?: Record<string, string>;
}

/** What one search cost, from its last thinking line and the worker's clock. */
export interface XBoardSearchStats {
  depth: number | null;
  nodes: number | null;
  /** The engine's own time for the search, centiseconds, on its clock (CPU under "thread-cpu"). */
  timeCs: number | null;
  /** Wall ms from `go` to the move. */
  engineMs: number;
  /** CPU ms the worker thread spent from `go` to the move. Worker mode only. */
  cpuMs?: number;
}

/** How often the thread-CPU move wait reads the worker's CPU time. */
const CPU_POLL_MS = 250;
/** A thread-CPU move wait still gives up after this many times its window in wall time. */
const CPU_WALL_BACKSTOP = 30;
/** `option Seed` is an unsigned 64-bit engine option; a JS number is exact up to here. */
const MAX_SEED = Number.MAX_SAFE_INTEGER;

type PendingResolve = {
  resolve: (value: string) => void;
  reject: (reason: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

// ---------------------------------------------------------------------------
// NodeXBoardAdapter
// ---------------------------------------------------------------------------

/** What a search needs from a load call, copied so later loads cannot change it. */
/** `refusal` is set when the position has setup moves the engine cannot replay (see engine-replay). */
/** `board` is the display board, only for reading candidate lines' SAN. */
type LoadedPosition = { fen: string; moves: string[]; setupCount: number; board: QChessBoardState; refusal?: string };

export interface NodeXBoardAdapterOptions {
  useWorker?: boolean;
  /** Hard-coded `option QCE ply` value. Overrides AQAQAQ_QCE_PLY. */
  qcePly?: number;
  /** Hard-coded `option Full movegen ply` value. Overrides AQAQAQ_MOVEGEN_PLY. */
  movegenPly?: number;
  /** The engine's search clock. Default "wall". "thread-cpu" needs useWorker. */
  clock?: EngineClock;
  /**
   * `option Seed` for the engine's random draws, a non-negative
   * integer; 0 is the engine's clock seeding. Unset sends nothing. A
   * build without the option warns (optionWarnings) and stays
   * clock-seeded.
   */
  seed?: number;
  /**
   * `option Strength`, an integer 0..100, for searches that pass no
   * difficulty of their own. Default 50. A search's difficulty replaces it
   * from that search on.
   */
  difficulty?: number;
  /**
   * Whether the engine thinks on the opponent's time (xboard `hard`/`easy`).
   * Default true. Pondering runs from the engine's move until the adapter
   * sends `force`, and what it puts in the hash table changes the next
   * search, so how long that gap lasts on a busy machine changes the moves.
   * False sends `easy`, for a player that must play the same moves on any
   * machine.
   */
  ponder?: boolean;
}

/** Every constructor option, so the constructor can refuse a key it does not know. */
const CONSTRUCTOR_OPTIONS: Record<keyof NodeXBoardAdapterOptions, true> = {
  useWorker: true,
  qcePly: true,
  movegenPly: true,
  clock: true,
  seed: true,
  difficulty: true,
  ponder: true,
};

export class NodeXBoardAdapter implements EnginePort {
  readonly name = "aqaqaq (Node xboard)";
  readonly supportsQuantum = true;

  private module: AqaqaqModule | null = null;
  private worker: Worker | null = null;
  /**
   * The position the last load call handed in, copied and in engine notation.
   * Each search takes the one current when it is called: a load made while it
   * waits in the queue must not change what it searches.
   */
  private loaded: LoadedPosition | null = null;
  /** The engine's side to move in the search under way; thinking-line scores are its. */
  private searchSide: "w" | "b" = "w";
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  /** Tracks the position the engine currently has. Used for incremental updates. */
  // Identity of the engine's current internal state. Includes search-option
  // flags that affect the transposition table, so a quantum on/off flip at
  // the same position invalidates the cache (aqaqaq's hash table persists
  // across searches; a quantum-mode best move would otherwise leak into a
  // subsequent classical search via hash cutoff).
  private engineState: (EngineHistory & { moves: string[] }) | null = null;

  private movePending: PendingResolve | null = null;
  /** Set once the engine has died; every later wait on it fails with it at once. */
  private crash: EngineCrashError | null = null;
  private featureDonePending: PendingResolve | null = null;
  /** The engine's protover features include legal=1 (it takes a "legal" list). */
  private engineTakesLegal = false;
  /** The engine's protover features include endsetup=1 (it takes END_SETUP_COMMAND). */
  private engineTakesEndSetup = false;
  private pingPending: Map<string, PendingResolve> = new Map();
  /** Tag source for syncPing()'s ping/pong round trips. */
  private pingCounter = 0;
  /** Set while the history-check ping is out: the engine's refusals of the replay. */
  private historyRejections: string[] | null = null;
  /** Diagnostic lines of the search under way; null between searches. */
  private telemetry: string[] | null = null;
  /** Nodes and time (centiseconds) of the search's last thinking line. */
  private lastSearchNodes: number | null = null;
  private lastSearchTimeCs: number | null = null;

  /** Most recent "Measurement: N" line from the engine (consumed by next move parse). */
  private pendingMeasurement: number | null = null;

  private wasmDir: string;
  private jsGluePath: string;
  private wasmPath: string;
  /** `option Strength`: the constructor's difficulty, then the last search's. */
  private difficulty = 50;
  private quantumEnabled = true;
  /** The taste and quantum options the engine holds, as last sent (setOptions). */
  private sentOptions = new Map<string, string>();
  private readonly engineQueue = new SerialQueue();

  /** Set when the engine has been put in force mode (won't auto-search after usermove). */
  private inForceMode = false;

  /** Use a worker_threads Worker instead of in-process vm.createContext.
   *  Prevents Asyncify starvation when multiple engines share a process. */
  private useWorker: boolean;

  /** Override for `option QCE ply=`. When undefined we read AQAQAQ_QCE_PLY
   *  from the environment, falling back to 3. Tools that need a specific
   *  value (e.g. puzzle discovery wants qce=5) should pass this in the
   *  constructor so they don't depend on env-var hygiene. */
  private qcePlyOverride: number | undefined;
  /** Override for `option Full movegen ply=`. Same semantics as
   *  qcePlyOverride; env fallback is AQAQAQ_MOVEGEN_PLY, default 1. */
  private movegenPlyOverride: number | undefined;
  private readonly clock: EngineClock;
  private readonly ponder: boolean;
  /** `option Seed`, sent once per engine when set. */
  private readonly seed: number | undefined;

  latestEvalCp: number | null = null;
  /** Principal variation from the most recent search, in SDK move format
   * (e.g. "b1^a3c3"). Populated from xboard's thinking-output line on each
   * iteration. Cleared at search start so a subsequent search can't
   * accidentally read stale planning. */
  latestPV: string[] = [];
  /** Every root line of the deepest iteration the last search posted, best
   *  first. One entry unless the search asked for `multiPV`. The engine
   *  posts a multi-PV iteration as a group of lines sharing a depth, worst
   *  first, so the last line of the group stays line 1 (which keeps
   *  latestEvalCp / latestPV meaning "the best line"). */
  latestLines: SearchLine[] = [];
  onEval: ((cp: number, depth: number) => void) | null = null;
  /** Last search depth + score reported by the engine (xboard thinking output) */
  lastSearchDepth: number | null = null;
  lastSearchScore: number | null = null;
  /** The last search's cost; null until a search returns a move. */
  lastSearchStats: XBoardSearchStats | null = null;
  /**
   * The engine's echoes of its effective options. A build without the echo
   * leaves `new` and `go` absent; a search that printed none at its `go`
   * leaves `go` absent.
   */
  effectiveOptions: EffectiveOptions = {};
  /**
   * Every complaint the engine printed about an option since initialize
   * (see isOptionWarning): an option the build does not have, a value it
   * refused. The engine then runs on its previous value.
   */
  optionWarnings: string[] = [];

  constructor(wasmDir: string, options?: NodeXBoardAdapterOptions) {
    // The probe scripts run under tsx, which checks no types: an option this
    // constructor does not know would otherwise be dropped without a word.
    for (const key of Object.keys(options ?? {})) {
      if (!Object.hasOwn(CONSTRUCTOR_OPTIONS, key)) throw new TypeError(`NodeXBoardAdapter: unknown option "${key}"`);
    }
    this.wasmDir = wasmDir;
    this.useWorker = options?.useWorker ?? false;
    this.qcePlyOverride = options?.qcePly;
    this.movegenPlyOverride = options?.movegenPly;
    this.clock = options?.clock ?? "wall";
    this.ponder = options?.ponder ?? true;
    if (this.clock === "thread-cpu" && !this.useWorker) {
      // In process the engine shares the main thread, and its CPU clock with it.
      throw new Error('NodeXBoardAdapter: clock "thread-cpu" needs useWorker');
    }
    const seed = options?.seed;
    if (seed !== undefined && (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED)) {
      throw new RangeError(`NodeXBoardAdapter: seed ${seed} is not an integer 0..${MAX_SEED}`);
    }
    this.seed = seed;
    const difficulty = options?.difficulty;
    if (difficulty !== undefined) {
      if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 100) {
        throw new RangeError(`NodeXBoardAdapter: difficulty ${difficulty} is not an integer 0..100`);
      }
      this.difficulty = difficulty;
    }
    const files = findAqaqaqFiles(wasmDir);
    this.jsGluePath = files.jsGluePath;
    this.wasmPath = files.wasmPath;
  }

  // -----------------------------------------------------------------------
  // EnginePort interface
  // -----------------------------------------------------------------------

  /** Whether the engine announced the endsetup command (END_SETUP_COMMAND); known once initialized. */
  get takesEndSetup(): boolean {
    return this.engineTakesEndSetup;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInitialize();
    await this.initPromise;
    this.initialized = true;
  }

  newGame(): void {
    // CANNOT send commands here — newGame is sync and our send() is async.
    // Two unawaited sends would race and crash Asyncify.
    // Just mark state as dirty so doBestMove will reset.
    this.loaded = null;
    this.engineState = null;
  }

  loadPosition(gameData: QChessGameData): void {
    this.loadPositionWithHistory(gameData, gameData.position.history);
  }

  loadPositionWithHistory(gameData: QChessGameData, moveHistory: string[]): void {
    const replay = engineReplayOf(gameData.position.startingFen, gameData.position.setupMoves ?? [], moveHistory);
    const board = structuredClone(gameData.board);
    this.loaded = replay.ok
      ? { fen: replay.fen, moves: replay.moves.map(moveToEngine), setupCount: replay.setupCount, board }
      : { fen: gameData.position.startingFen, moves: [], setupCount: 0, board, refusal: replay.reason };
  }

  async getBestMove(options: AISearchOptions): Promise<AIMoveResult> {
    const position = this.loaded;
    // Copied now, like the position: a search waiting in the queue keeps the
    // taste it was asked with.
    const taste = { ...(options.taste ?? NEUTRAL_AQAQAQ_TASTE) };
    return this.engineQueue.run(() => this.doBestMove(options, position, taste));
  }

  private async doBestMove(
    options: AISearchOptions,
    position: LoadedPosition | null,
    taste: Readonly<AqaqaqTaste>,
  ): Promise<AIMoveResult> {
    // In worker mode the WASM lives in the worker_thread and `this.module`
    // stays null; the engine is "initialized" if either the in-process
    // module or the worker handle is present.
    const engineReady = this.module !== null || this.worker !== null;
    if (!position || !engineReady) {
      throw new Error("Engine not initialized or no position loaded");
    }
    if (position.refusal) throw new UnreplayablePositionError(position.refusal);
    if (this.crash) throw this.crash;

    const start = performance.now();
    const telemetry: string[] = [];
    this.telemetry = telemetry;
    try {
      const result = await this.searchLoaded(options, position, taste, start);
      return telemetry.length > 0 ? { ...result, telemetry } : result;
    } finally {
      this.telemetry = null;
    }
  }

  private async searchLoaded(
    options: AISearchOptions,
    position: LoadedPosition,
    taste: Readonly<AqaqaqTaste>,
    start: number,
  ): Promise<AIMoveResult> {
    if (options.difficulty !== undefined) this.difficulty = options.difficulty;
    if (options.quantumEnabled !== undefined) this.quantumEnabled = options.quantumEnabled;

    const { fen, moves, setupCount } = position;
    this.searchSide = expectedSide(fen, moves.length);

    // Apply options (idempotent). The taste is the searching side's.
    await this.setOptions(this.searchSide, taste);

    // Make sure engine is in force mode so usermove doesn't trigger search
    if (!this.inForceMode) {
      await this.send("force");
      this.inForceMode = true;
    }

    // Collect refusals from the first history line on. Each send yields a
    // task, so the engine can refuse a move before the last one is sent: an
    // in-thread engine always does, a worker does when it is quick.
    const rejected: string[] = [];
    this.historyRejections = rejected;

    // Sync engine state to match the current position: take back what the
    // engine holds past the shared prefix and feed the rest, or start over
    // (planHistorySync).
    // A reset is new game, setboard (if non-startpos) and every move; the
    // end of the setup is marked for an engine that takes it.
    const plan = planHistorySync(this.engineState, fen, this.quantumEnabled, moves, setupCount);
    const endSetupAt = this.engineTakesEndSetup ? setupCount : 0;
    for (const line of historySyncLines(plan, fen, moves, endSetupAt)) await this.send(line);
    if (plan.kind === "reset") this.inForceMode = true;

    // Held locally as well: newGame() can clear this.engineState while the
    // search runs, and the move must then land on the discarded record.
    // Recorded before the history check so a newGame() during it still
    // clears it.
    const state = { fen, moves: [...moves], quantumEnabled: this.quantumEnabled, setupCount };
    this.engineState = state;

    // Hold the search until the engine has taken the whole history. The pong
    // proves every usermove before it was processed, so any refusal has been
    // printed by then; a refused move leaves the engine a side behind and a
    // search would answer for the wrong side (D1). Waiting here also keeps
    // the replay out of the move deadline armed below (D6).
    await this.checkHistory(rejected);

    // Set time limit (xboard uses st <seconds>, fractional allowed)
    const timeMs = options.maxTimeMs ?? 5000;
    await this.send(`st ${formatSt(timeMs)}`);

    // Set depth limit if specified (xboard uses sd <depth>)
    if (options.maxDepthPly) {
      await this.send(`sd ${options.maxDepthPly}`);
    }

    // Sent on every search: the engine keeps option values across searches,
    // so a plain search after a multi-PV one must put them back.
    await this.send(`option MultiPV=${Math.max(1, options.multiPV ?? 1)}`);
    await this.send(`option Pair classes=${options.pairClasses ? "true" : "false"}`);
    // After the position is set up: the engine drops its exclude and legal lists
    // whenever the position changes (usermove, setboard, new) and after
    // each "go".
    for (const m of options.excludeMoves ?? []) {
      await this.send(`exclude ${moveToEngine(m)}`);
    }
    if (this.engineTakesLegal && options.legalMoves?.length) {
      await this.send(`legal ${options.legalMoves.map(moveToEngine).join(" ")}`);
    }

    // Now ask the engine to play. "go" exits force mode and triggers a search.
    // The engine will respond with "move <m>" possibly preceded by "Measurement: N".
    this.pendingMeasurement = null;
    // Clear everything the previous search left behind; the new "go" will
    // rebuild it from fresh thinking-output lines.
    //
    // latestEvalCp and the depth/score pair used to survive across
    // searches while only latestPV was reset. A search that emits no
    // thinking line at all — which happens when it is cut off early, and
    // more often now that the engine no longer posts aspiration bounds —
    // then left the PREVIOUS search's score sitting in latestEvalCp for
    // the caller to read as this position's eval. Dual eval runs quantum
    // and classical back to back on one port, so the classical half could
    // report the quantum half's number and the delta would come out as
    // exactly 0. Null means "no score", and callers check for it.
    this.latestPV = [];
    this.latestLines = [];
    this.latestEvalCp = null;
    this.lastSearchDepth = null;
    this.lastSearchScore = null;
    this.lastSearchNodes = null;
    this.lastSearchTimeCs = null;
    this.lastSearchStats = null;
    delete this.effectiveOptions.go;
    // The engine checks its clock every few thousand nodes, and one node on
    // an entangled board can cost seconds in WASM, so `st` is a target and
    // not a ceiling. Measured on a pending puzzle row with `st 10`: answers
    // at 10.5 to 13.2 s, and once past 17.5 s. The grace grows with the
    // search so a long paired search is not cut off as a wedge. On the
    // thread-CPU clock the window is CPU time too (waitForMoveOnCpu).
    const cpuAtGo = await this.workerCpuMs();
    const movePromise = this.clock === "thread-cpu" && cpuAtGo !== null
      ? this.waitForMoveOnCpu(timeMs + Math.max(5000, timeMs), cpuAtGo)
      : this.waitForMove(timeMs + Math.max(5000, timeMs));
    // A crash can fail the wait during `send("go")`, before the await below
    // takes it; that await still sees the rejection.
    movePromise.catch(() => {});
    const goAt = performance.now();
    await this.send("go");
    let moveLine: string;
    try {
      moveLine = await movePromise;
    } catch (err) {
      if (err instanceof EngineCrashError) {
        // A dead engine answers no `?` and no ping: nothing to resync, and
        // the 5 s ping wait would only bury the cause in a timeout.
        this.inForceMode = false;
        this.engineState = null;
        throw err;
      }
      // The search did not answer. Before this recovery existed, the throw
      // propagated straight out and left the adapter lying about the
      // engine: `inForceMode` still said true while the engine had left
      // force mode on "go", and the engine was very likely still
      // searching. When it eventually finished, its "move" line resolved
      // whichever waitForMove was live by then — i.e. the NEXT search, on
      // a different position, silently got this position's move. One
      // timeout could quietly corrupt every later result on the worker.
      //
      // So: interrupt the search, WAIT for the engine to actually come
      // back (a "?" only asks it to stop; the stale move is still in
      // flight until it lands), drop our belief about engine state so the
      // next call replays from scratch, and only then rethrow.
      //
      // The ping/pong round trip is what makes this safe. Commands are
      // processed in order, so a pong proves the interrupted search has
      // finished and its move line has already been emitted — and it was
      // emitted while movePending was null, so it was discarded rather
      // than resolving somebody else's search.
      this.inForceMode = false;
      this.engineState = null;
      this.pendingMeasurement = null;
      this.latestPV = [];
      const original = thrownMessage(err);
      let resynced: boolean;
      try {
        await this.send("?");
        resynced = await this.syncPing(5000);
        await this.send("force");
        this.inForceMode = true;
      } catch {
        // Transport is gone (the worker died). Nothing left to resync.
        resynced = false;
      }
      if (!resynced) {
        // No pong means the engine is wedged or dead, and reusing it would
        // corrupt whatever runs next. Keep the original wording so the
        // callers' recycle heuristics still match, and add the reason.
        throw new Error(`${original} (engine did not resync; recycle the worker)`, {
          cause: err,
        });
      }
      throw err;
    }
    this.inForceMode = false;
    const engineMs = performance.now() - goAt;
    // Taken with the move, before a ponder line can land (see below).
    const thinking = { depth: this.lastSearchDepth, nodes: this.lastSearchNodes, timeCs: this.lastSearchTimeCs };

    // Re-enter force mode for the next call
    await this.send("force");
    this.inForceMode = true;
    // The CPU read waits for `force`: the engine ponders once it has moved
    // (easy is off) until force stops it, and an await before force lets
    // that ponder run on and fill the hash table, which changed the next
    // search's eval in xboard-multipv.test.ts.
    const cpuAtMove = cpuAtGo === null ? null : await this.workerCpuMs();

    const elapsed = performance.now() - start;

    // Parse "move <m>" or "<num>. ... <m>"
    let engineMove: string;
    if (moveLine.startsWith("move ")) {
      engineMove = moveLine.slice(5).trim();
    } else {
      // Old xboard format: "<num>. ... <m>"
      const m = moveLine.match(/\.\s*\.\.\.\s*(\S+)/);
      engineMove = m ? m[1] : moveLine.trim();
    }

    if (engineMove === "0000" || engineMove === "(none)" || engineMove === "resign") {
      // The engine logs a best move before its board refuses it, so its move
      // record no longer lines up with its board for an undo: start over.
      this.engineState = null;
      throw new Error("Engine returned no legal move");
    }

    // The engine just played its move — track it in our engine state
    // (the engine internally executed it; we need to record it for the
    // next sync). Capture pendingMeasurement BEFORE nulling so the
    // returned moveString also carries the .m suffix — otherwise the
    // caller (e.g. branching-PV exploration) has no way to learn the
    // sampled outcome.
    const sampledMeasurement = this.pendingMeasurement;
    const engineMoveWithSuffix = sampledMeasurement !== null
      ? `${engineMove}.m${sampledMeasurement}`
      : engineMove;
    state.moves.push(engineMoveWithSuffix);
    this.pendingMeasurement = null;

    const result: AIMoveResult = {
      moveString: moveFromEngine(engineMove, sampledMeasurement ?? undefined),
      timeMs: elapsed,
      engineMs,
    };
    if (this.lastSearchScore !== null) result.evaluation = this.lastSearchScore;
    if (this.lastSearchDepth !== null) result.depth = this.lastSearchDepth;
    if ((options.multiPV ?? 1) > 1) {
      result.candidateMoves = this.latestLines
        .slice(1)
        .map((l) => (l.pv[0] ? engineSanToSdkMove(l.pv[0], position.board) : null))
        .filter((m): m is string => m !== null);
    }
    this.lastSearchStats = {
      ...thinking,
      engineMs,
      ...(cpuAtGo !== null && cpuAtMove !== null ? { cpuMs: cpuAtMove - cpuAtGo } : {}),
    };
    return result;
  }

  /**
   * Ping after the history and collect what the engine refused on the way,
   * into `rejected`, which the caller armed as historyRejections before it
   * sent the history. Any refusal, or no pong, means the engine's board is
   * not the game's: forget it, so the next search replays from `new`, and
   * throw.
   */
  private async checkHistory(rejected: string[]): Promise<void> {
    let answered: boolean;
    try {
      answered = await this.syncPing(HISTORY_SYNC_MS);
    } finally {
      this.historyRejections = null;
    }
    if (rejected.length === 0 && answered) return;
    this.engineState = null;
    // The engine died on the replay: say so, not that it refused the history.
    if (this.crash) throw this.crash;
    throw new EngineDesyncError(
      rejected,
      answered ? undefined : `no pong within ${HISTORY_SYNC_MS}ms (engine did not resync; recycle the worker)`,
    );
  }

  /**
   * The eval bars' two numbers from one paired search at the loaded
   * position: best move of any kind, and best classical move (see
   * pairedEvalFromLines). White-perspective centipawns.
   */
  async getPairedEval(opts: { maxTimeMs?: number } = {}): Promise<{ classicalCp: number | null; quantumCp: number | null }> {
    await this.getBestMove({
      maxTimeMs: opts.maxTimeMs ?? 3000,
      quantumEnabled: true,
      difficulty: 100,
      multiPV: 2,
      pairClasses: true,
    });
    return pairedEvalFromLines(this.latestLines);
  }

  stop(): void {
    // Send the xboard "?" interrupt via whichever transport is live —
    // in-process module or worker.
    if (this.module || this.worker) {
      void this.send("?");
    }
  }

  dispose(): void {
    this.stop();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.module = null;
    this.initialized = false;
    this.initPromise = null;
    this.loaded = null;
    this.engineState = null;
    this.rejectAllPending("Engine disposed");
  }

  // -----------------------------------------------------------------------
  // Internal
  // -----------------------------------------------------------------------

  private async doInitialize(): Promise<void> {
    // A new engine holds its defaults, whatever the last one was sent.
    this.sentOptions.clear();
    this.crash = null;
    this.effectiveOptions = {};
    this.optionWarnings = [];
    if (this.useWorker) {
      await this.doInitializeWorker();
      return;
    }
    // Load the WASM module in an isolated vm context. Each instance gets its
    // own globals (require, __dirname, __filename, AqaqaqModule), so multiple
    // adapters can coexist without clobbering each other.
    const loaded = await loadAqaqaqModule(this.wasmDir, {
      print: (text) => this.handleOutputLine(text),
      printErr: (text) => this.handleErrorLine(text)
    });
    const module = loaded.module;
    this.module = module;

    if (typeof module.ccall === "function") {
      module.ccall("main", "number", ["number", "number"], [0, 0], { async: true });
    } else if (typeof module.callMain === "function") {
      module.callMain([]);
    } else if (typeof module._main === "function") {
      module._main(0, 0);
    }

    await new Promise(r => setTimeout(r, 200));

    // xboard handshake. The engine starts in xboard mode by default.
    // protover 2 enables modern xboard features (usermove, setboard, etc.).
    const featureDone = this.waitForFeatureDone(15000);
    this.engineTakesLegal = false;
    this.engineTakesEndSetup = false;
    await this.send("protover 2");
    await featureDone;

    // Give the engine time to fully process the feature handshake
    await new Promise(r => setTimeout(r, 100));

    // Initial state: new game, then enter force mode so we control turn order
    await this.send("new");
    await new Promise(r => setTimeout(r, 50));
    await this.send("force");
    this.inForceMode = true;
    await new Promise(r => setTimeout(r, 50));

    // Enable thinking output (depth/score/nodes/pv)
    await this.send("post");
    if (!this.ponder) await this.send("easy");

    // Apply initial options
    await this.setOptions("w", NEUTRAL_AQAQAQ_TASTE);
  }

  /**
   * Engine options for a search by `side` with `taste`. The taste options
   * and the quantum flags go only when their value changed, which saves the
   * lines; the engine itself clears its hash tables at the first search
   * after any of them changes, and a resent equal value changes nothing.
   */
  private async setOptions(side: "w" | "b", taste: Readonly<AqaqaqTaste>): Promise<void> {
    // xboard option syntax: option NAME=VALUE
    // Strength setting (xboard supports 0-100 directly)
    await this.send(`option Strength=${this.difficulty}`);

    // Quantum settings — these only exist in xboard.
    //
    // CRITICAL: aqaqaq's bool option parser (engines/aqaqaq/src/options.h
    // setOption template) requires the literal strings "true"/"false";
    // anything else (including "0"/"1") fails the bool parse silently and
    // leaves allow_quantum at its default of {true, true}. So sending
    // "option White quantum=0" did nothing — every "classical" search
    // was actually quantum, which is what produced the symptom of
    // classical bestmoves coming back as split moves.
    const q = this.quantumEnabled;
    // The bot's own side gets its taste's quantum flag, the opponent always
    // the game's; correct measure eval rides along when the game is quantum
    // (tasteEngineOptions).
    for (const [name, value] of tasteEngineOptions(taste, side, q)) {
      if (this.sentOptions.get(name) === value) continue;
      await this.send(`option ${name}=${value}`);
      this.sentOptions.set(name, value);
    }
    // QCE ply: how many plies use real QCE quantum sim vs the internal
    // sample sim. Real QCE is the only way to see genuine quantum
    // entanglement/interference at deeper plies — the sample sim is a
    // 16-bit Monte Carlo approximation that loses interference effects.
    //
    // Retuned 2026-04-11: qce=1 was tried (deeper search, ~+1 ply over
    // qce=2) but a quantum-correctness re-think led back up. Fresh
    // measurements with the recent search improvements (probe cache,
    // move-order bonus) show qce=2 → 3 is essentially free in this build
    // (avg depth 17.8 vs 17.6 over 5 runs/4 positions, within noise),
    // and qce=3 actually wins MORE games vs SDK(d2) than qce=1 in spot
    // checks (4/4 vs 3/4). Going with qce=3 as the balanced default:
    // 3 plies of real quantum simulation covers most short tactical
    // sequences (move + response + follow-up) while staying competitive
    // in raw search depth.
    //
    // Full movegen ply: how many plies generate full splits+merges vs
    // simple splits. Lower = much faster. 1 limits the branching factor
    // explosion to the root only.
    // Constructor overrides take precedence over env vars. Tools that need
    // specific QCE/movegen depths (puzzle discovery wants qce=5, movegen=2)
    // pass them in via the constructor so a stray env-var change can't
    // silently alter their behavior.
    const qcePly =
      this.qcePlyOverride ?? parseInt(process.env.AQAQAQ_QCE_PLY ?? "3", 10);
    const movegenPly =
      this.movegenPlyOverride ??
      parseInt(process.env.AQAQAQ_MOVEGEN_PLY ?? "1", 10);
    await this.send(`option QCE ply=${q ? qcePly : 0}`);
    await this.send(`option Full movegen ply=${q ? movegenPly : 0}`);

    // Only when asked: an unseeded engine stays on its clock seeding, and a
    // build without the option answers with a warning (optionWarnings).
    // Once per engine; it reseeds from it on every `new`.
    if (this.seed !== undefined && !this.sentOptions.has("Seed")) {
      await this.send(`option Seed=${this.seed}`);
      this.sentOptions.set("Seed", String(this.seed));
    }

    // Never let the engine resign. It answers a resign with a result line
    // and no move, which leaves the caller waiting out its whole window
    // for nothing. Game end is the SDK's job, not the engine's; we always
    // want a move back.
    await this.send(`option Can resign=false`);
  }

  private async doInitializeWorker(): Promise<void> {
    // The worker script sits next to this file. From source that is the .ts,
    // and the worker inherits the parent's tsx register hooks (--require
    // tsx/cjs, --import tsx/esm) from the process execArgv, so TypeScript
    // works when running under `npx tsx`. A bundle (the published SDK) is
    // .js, and its build emits the worker as aqaqaq-node-worker.js beside
    // the chunk this code lands in.
    const workerPath = import.meta.url.endsWith(".ts")
      ? resolve(dirname(fileURLToPath(import.meta.url)), "aqaqaq-node-worker.ts")
      : fileURLToPath(new URL("./aqaqaq-node-worker.js", import.meta.url));
    this.worker = new Worker(workerPath);
    if (this.clock === "thread-cpu" && typeof this.worker.cpuUsage !== "function") {
      // The move wait reads the worker's CPU from here (Node 22.19 / 24.6).
      void this.worker.terminate();
      this.worker = null;
      throw new Error(`NodeXBoardAdapter: clock "thread-cpu" needs Worker.cpuUsage (Node ${process.version} lacks it)`);
    }
    this.worker.on("message", (msg: { type: string; line?: string; message?: string }) => {
      if (msg.type === "uci-out" && msg.line) {
        this.handleOutputLine(msg.line);
      } else if (msg.type === "stderr-out" && msg.line) {
        this.handleErrorLine(msg.line);
      }
    });
    // A worker that throws a non-Error, such as the WebAssembly.Exception of
    // an engine built with wasm exceptions, reaches here as Node's inspect
    // string of it, which has no message.
    this.worker.on("error", (err: unknown) => {
      this.engineDied(new EngineCrashError(`its worker threw: ${thrownMessage(err)}`));
    });

    // Wait for the worker to signal "ready" after WASM loads. A worker that
    // dies before then (on Node without .ts support it cannot even load its
    // own script) rejects with its own error rather than the 30 s timeout,
    // which hid the cause on CI for weeks.
    await new Promise<void>((resolve, reject) => {
      const worker = this.worker!;
      const done = (err?: Error) => {
        clearTimeout(timeout);
        worker.removeListener("message", handler);
        worker.removeListener("error", onError);
        worker.removeListener("exit", onExit);
        if (err) reject(err);
        else resolve();
      };
      const timeout = setTimeout(() => done(new Error("Worker init timeout")), 30000);
      const handler = (msg: { type: string; message?: string }) => {
        if (msg.type === "ready") done();
        else if (msg.type === "error") done(new Error(msg.message ?? "Worker init error"));
      };
      const onError = (err: unknown) => done(new Error(`Worker failed to start: ${thrownMessage(err)}`));
      const onExit = (code: number) => done(new Error(`Worker exited during init (code ${code})`));
      worker.on("message", handler);
      worker.on("error", onError);
      worker.on("exit", onExit);
      worker.postMessage({ type: "init", jsGluePath: this.jsGluePath, wasmPath: this.wasmPath, clock: this.clock });
    });
    // From here a worker that goes away fails what waits on it at once; on
    // the thread-CPU clock its spent CPU would otherwise never reach the
    // window and the wait would run to the wall backstop. dispose() drops
    // the handle before terminate()'s exit lands.
    const worker = this.worker;
    worker.on("exit", (code: number) => {
      if (this.worker === worker) this.engineDied(new EngineCrashError(`its worker exited (code ${code})`));
    });

    await new Promise(r => setTimeout(r, 200));

    // xboard handshake
    const featureDone = this.waitForFeatureDone(15000);
    this.engineTakesLegal = false;
    this.engineTakesEndSetup = false;
    await this.send("protover 2");
    await featureDone;
    await new Promise(r => setTimeout(r, 100));
    await this.send("new");
    await new Promise(r => setTimeout(r, 50));
    await this.send("force");
    this.inForceMode = true;
    await new Promise(r => setTimeout(r, 50));
    // Enable thinking output (depth/score/nodes/pv). Without this the
    // engine's score lines never reach us in worker mode and latestEvalCp
    // stays null. Matches the in-process init path.
    await this.send("post");
    if (!this.ponder) await this.send("easy");
    await this.setOptions("w", NEUTRAL_AQAQAQ_TASTE);
  }

  /**
   * Send a command to the engine. Yields the event loop after each call
   * to let Asyncify rewind cycles complete (one feedStdin per tick).
   */
  private async send(line: string): Promise<void> {
    if (this.worker) {
      this.worker.postMessage({ type: "uci-in", line });
      await new Promise<void>(r => setTimeout(r, 0));
    } else if (this.module?.feedStdin) {
      this.module.feedStdin(line);
      await new Promise<void>(r => setTimeout(r, 0));
    }
  }

  /**
   * One engine diagnostic line: warned at once, and kept with the search
   * under way so the caller gets it back on the result.
   */
  private noteTelemetry(line: string): void {
    console.warn("[AqaqaqEngine]", line);
    this.telemetry?.push(line);
  }

  /** Engine stderr. Its AQAQAQ-* lines are telemetry; the rest only shows under AQAQAQ_STDERR. */
  private handleErrorLine(line: string): void {
    if (isEngineTelemetry(line, "stderr")) {
      this.noteTelemetry(line);
    } else if (process.env.AQAQAQ_STDERR) {
      console.error(line);
    }
  }

  private handleOutputLine(line: string): void {
    // Engine-side assertion failures print to stdout via onAssertFail
    // (engines/aqaqaq/src/compiler.cpp), then the engine _Exit's, and the
    // QCE shim's die() prints "Fatal error:" and does the same. The QF
    // backend's debug surfaces (QF_LOG_REJECTS builds) only appear when
    // something went wrong. Without this they would be invisible from the
    // driver's side and show up only as "Timeout waiting for move".
    if (isEngineTelemetry(line, "stdout")) {
      this.noteTelemetry(line);
      // In WASM the exit leaves the worker up, silent and idle: nothing
      // will answer, so fail now rather than at the end of the window.
      if (isEngineDeathLine(line)) this.engineDied(new EngineCrashError(line));
      return;
    }

    // The engine refusing part of the history it was just given. Only the
    // history check acts on it; an exclude it cannot parse is not a desync.
    if (isRejectionLine(line)) {
      if (this.historyRejections) this.historyRejections.push(line);
      else console.warn("[AqaqaqEngine]", line);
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

    // Capture measurement outcome reports
    const measMatch = line.match(/^Measurement:\s*(\d+)/);
    if (measMatch) {
      this.pendingMeasurement = parseInt(measMatch[1], 10);
      return;
    }

    // Engine move output: "move <m>" or "<num>. ... <m>"
    if (line.startsWith("move ") || /^\d+\.\s*\.\.\./.test(line)) {
      if (this.movePending) {
        const p = this.movePending;
        this.movePending = null;
        clearTimeout(p.timeout);
        p.resolve(line);
      }
      return;
    }

    // Game-end results: "1-0 {...}", "0-1 {...}", "1/2-1/2 {...}".
    //
    // The engine emits one of these INSTEAD of a move when it resigns or
    // claims a draw, so a pending search will never be answered. Left
    // unhandled that burned the whole wait window and surfaced as a
    // generic "Timeout waiting for move" — 11% of searches on an ordinary
    // game, because resign is on by default at -500cp and puzzle mining
    // looks at lopsided positions on purpose. Fail fast and say why.
    // We also send "option Can resign=false" in setOptions, so this is
    // now the belt to that suspenders (older engine builds ignore the
    // option, and a draw claim can still land here).
    //
    // movePending is armed only after the history pong, so a mate line the
    // previous search printed after its move has already gone by and
    // cannot fail this one.
    if (isResultLine(line) && this.movePending) {
      const p = this.movePending;
      this.movePending = null;
      clearTimeout(p.timeout);
      p.reject(new EngineEndedGameError(line));
      return;
    }

    if (line.startsWith("feature ") && /\blegal=1\b/.test(line)) this.engineTakesLegal = true;
    if (announcesEndSetup(line)) this.engineTakesEndSetup = true;

    // feature done=1 ends the protover handshake
    if (line.includes("feature done=1") && this.featureDonePending) {
      const p = this.featureDonePending;
      this.featureDonePending = null;
      clearTimeout(p.timeout);
      p.resolve(line);
      return;
    }

    // pong response
    const pongMatch = line.match(/^pong\s+(\S+)/);
    if (pongMatch) {
      const tag = pongMatch[1];
      const pending = this.pingPending.get(tag);
      if (pending) {
        this.pingPending.delete(tag);
        clearTimeout(pending.timeout);
        pending.resolve(line);
      }
      return;
    }

    // xboard thinking output: "depth score time nodes [pv]"
    // Format: integer fields separated by whitespace. The score is
    // emitted from the engine-side-to-move perspective (searchSide, read
    // off the replayed FEN and move count rather than the display
    // board's ply); we normalize to white-perspective so downstream code can
    // assume a single sign convention regardless of which protocol is
    // in use. The PV portion after the 4 integer prefix is the principal
    // variation in engine notation — kept as `latestPV` so callers (e.g.
    // puzzle discovery) can inspect the planned multi-move sequence.
    const thinkMatch = line.match(/^\s*(\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)(?:\s+(.+))?$/);
    if (thinkMatch) {
      this.lastSearchDepth = parseInt(thinkMatch[1], 10);
      this.lastSearchTimeCs = parseInt(thinkMatch[3], 10);
      this.lastSearchNodes = parseInt(thinkMatch[4], 10);
      let cp = parseInt(thinkMatch[2], 10);
      if (this.searchSide === "b") {
        cp = -cp;
      }
      this.lastSearchScore = cp;
      this.latestEvalCp = cp;
      const pvField = thinkMatch[5];
      // Aqaqaq emits PV in xboard SAN: standard moves like "Nf3", quantum
      // splits like "Nb1^a3c3" (or raw "b1^a3c3"), merges like
      // "Na3c3^b5", castling as "O-O". Consumers (e.g. puzzle-discovery's
      // pvReplay, the candidate conversion) parse the raw SAN with the
      // correct game-data context.
      const pv = pvField ? pvMoveTokens(pvField) : [];
      if (pvField) this.latestPV = pv;
      this.latestLines = groupSearchLine(this.latestLines, {
        depth: this.lastSearchDepth,
        cp,
        pv,
      });
      if (this.onEval) this.onEval(cp, this.lastSearchDepth);
      return;
    }

    // Game-end results with no search in flight are ignored — the match
    // runner handles game end via the SDK's own win detection. A result
    // that arrives WHILE a search is pending is handled above, because
    // there it means "no move is coming".
  }

  /**
   * Round-trip a `ping`/`pong` and resolve when the engine answers.
   *
   * This is the xboard resync primitive, and the only reliable one: the
   * engine processes commands in order, so a `pong` proves everything sent
   * before the `ping` has been consumed. Used after an interrupted search
   * to establish that the engine is idle again before we let the caller
   * start another one. Without it, `?` only *asks* the search to stop —
   * the stale "move" line is still in flight and would resolve whatever
   * waitForMove happened to be pending when it landed.
   *
   * Resolves (rather than throws) on timeout: the caller is already in a
   * failure path and a dead engine is the caller's problem, not ours.
   */
  private async syncPing(timeoutMs: number): Promise<boolean> {
    if (this.crash) return false;
    const tag = String(++this.pingCounter);
    const waited = new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        this.pingPending.delete(tag);
        resolve(false);
      }, timeoutMs);
      this.pingPending.set(tag, {
        resolve: () => resolve(true),
        reject: () => resolve(false),
        timeout,
      });
    });
    await this.send(`ping ${tag}`);
    return waited;
  }

  private waitForMove(timeoutMs: number): Promise<string> {
    if (this.crash) return Promise.reject(this.crash);
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.movePending = null;
        reject(new Error("Timeout waiting for move"));
      }, timeoutMs);
      this.movePending = { resolve, reject, timeout };
    });
  }

  /**
   * waitForMove on the thread-CPU clock. The engine's `st` is CPU time there,
   * and on a loaded machine the wall time it takes can be many times that,
   * so the window counts the worker's CPU since `go` instead, read every
   * CPU_POLL_MS. A worker that hangs without spending CPU still gives up at
   * CPU_WALL_BACKSTOP times the window in wall time; one that can no longer
   * say its CPU is gone, and fails the wait at once.
   */
  private waitForMoveOnCpu(cpuWindowMs: number, cpuAtGo: number): Promise<string> {
    if (this.crash) return Promise.reject(this.crash);
    const wallDeadline = performance.now() + cpuWindowMs * CPU_WALL_BACKSTOP;
    return new Promise<string>((resolve, reject) => {
      const check = async (): Promise<void> => {
        const cpu = await this.workerCpuMs();
        // Answered, or rejected by dispose or a worker error, meanwhile.
        if (this.movePending !== pending) return;
        if (cpu === null) {
          this.engineDied(new EngineCrashError("its worker stopped reporting CPU time (the thread is gone)"));
          return;
        }
        if (cpu - cpuAtGo >= cpuWindowMs || performance.now() >= wallDeadline) {
          this.movePending = null;
          reject(new Error("Timeout waiting for move"));
          return;
        }
        // Every path that answers the move clears `timeout`, so it must name the live timer.
        pending.timeout = setTimeout(() => void check(), CPU_POLL_MS);
      };
      const pending: PendingResolve = { resolve, reject, timeout: setTimeout(() => void check(), CPU_POLL_MS) };
      this.movePending = pending;
    });
  }

  /** The worker thread's CPU time, ms; null in process, or when the worker cannot say. */
  private async workerCpuMs(): Promise<number | null> {
    if (!this.worker) return null;
    try {
      const { user, system } = await this.worker.cpuUsage();
      return (user + system) / 1000;
    } catch {
      return null;
    }
  }

  private waitForFeatureDone(timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.featureDonePending = null;
        reject(new Error("Timeout waiting for feature done"));
      }, timeoutMs);
      this.featureDonePending = { resolve, reject, timeout };
    });
  }

  /** The engine is dead: keep the first cause and fail everything waiting on it. */
  private engineDied(err: EngineCrashError): void {
    this.crash ??= err;
    this.rejectAllPending(this.crash);
  }

  private rejectAllPending(reason: string | Error): void {
    const err = typeof reason === "string" ? new Error(reason) : reason;
    if (this.movePending) {
      clearTimeout(this.movePending.timeout);
      this.movePending.reject(err);
      this.movePending = null;
    }
    if (this.featureDonePending) {
      clearTimeout(this.featureDonePending.timeout);
      this.featureDonePending.reject(err);
      this.featureDonePending = null;
    }
    for (const p of this.pingPending.values()) {
      clearTimeout(p.timeout);
      p.reject(err);
    }
    this.pingPending.clear();
  }
}
