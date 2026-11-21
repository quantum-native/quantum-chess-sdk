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

import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";

import { NEUTRAL_AQAQAQ_TASTE, type AqaqaqTaste, type EnginePort } from "./aqaqaq-adapter";
import { findAqaqaqFiles, loadAqaqaqModule, type AqaqaqModule } from "./aqaqaq-loader";
import { groupSearchLine, pairedEvalFromLines, type SearchLine } from "./search-lines";
import { candidateMovesOf, XBoardDriver, type EffectiveOptions, type HostClock, type ThinkingLine } from "./xboard-driver";
import { XBoardEngineAdapter, type EnginePlies } from "./xboard-engine-adapter";
import { EngineCrashError, enginePositionOf, expectedSide, type EnginePosition, type LoadedPosition } from "./xboard-protocol";

function thrownMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
  /** False: this search generates no split or merge for either side. Absent = true. */
  quantumMoves?: boolean;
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

/**
 * The engine in a Node worker thread (or on this thread), driven through
 * XBoardDriver, with what outlives one engine in XBoardEngineAdapter. What
 * is this adapter's own: starting and stopping the engine, the worker's
 * thread-CPU clock, the research readings of every thinking line
 * (latestEvalCp, latestPV, latestLines, onEval) and the search's cost
 * (lastSearchStats).
 */
export class NodeXBoardAdapter extends XBoardEngineAdapter implements EnginePort {
  readonly name = "aqaqaq (Node xboard)";

  private module: AqaqaqModule | null = null;
  private worker: Worker | null = null;
  /** The engine's side to move in the search under way; thinking-line scores are its. */
  private searchSide: "w" | "b" = "w";

  private wasmDir: string;
  private jsGluePath: string;
  private wasmPath: string;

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
  /** Principal variation from the most recent search, in the engine's SAN
   * (e.g. "Nb1^a3c3"). Populated from xboard's thinking-output line on each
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

  constructor(wasmDir: string, options?: NodeXBoardAdapterOptions) {
    super();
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
      // `option Strength` until a search passes its own.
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
    return this.driver?.takesEndSetup ?? false;
  }

  /**
   * The engine's echoes of its effective options. A build without the echo
   * leaves `new` and `go` absent; a search that printed none at its `go`
   * leaves `go` absent.
   */
  get effectiveOptions(): EffectiveOptions {
    return this.driver?.effectiveOptions ?? {};
  }

  /**
   * Every complaint the engine printed about an option since initialize
   * (see isOptionWarning): an option the build does not have, a value it
   * refused. The engine then runs on its previous value.
   */
  get optionWarnings(): string[] {
    return this.driver?.optionWarnings ?? [];
  }

  async getBestMove(options: AISearchOptions): Promise<AIMoveResult> {
    const { position, taste } = this.asked(options);
    return this.engineQueue.run(() => this.doBestMove(options, position, taste));
  }

  private async doBestMove(
    options: AISearchOptions,
    position: LoadedPosition | null,
    taste: Readonly<AqaqaqTaste>,
  ): Promise<AIMoveResult> {
    const driver = this.driver;
    if (!position || !driver) {
      throw new Error("Engine not initialized or no position loaded");
    }
    // A setup the engine cannot replay, or a move it cannot read, must not
    // reach it (enginePositionOf).
    const fed = enginePositionOf(position);
    if (driver.crash) throw driver.crash;

    const start = performance.now();
    return this.collectTelemetry(async (telemetry) =>
      this.withTelemetry(await this.search(driver, options, position, fed, taste, start), telemetry),
    );
  }

  private async search(
    driver: XBoardDriver,
    options: AISearchOptions,
    position: LoadedPosition,
    fed: EnginePosition,
    taste: Readonly<AqaqaqTaste>,
    start: number,
  ): Promise<AIMoveResult> {
    this.takeSettings(options);
    this.searchSide = expectedSide(fed.fen, fed.moves.length);

    let answer;
    try {
      answer = await driver.searchMove({
        position: fed,
        // The taste is the searching side's.
        options: this.optionSet(this.searchSide, taste, this.plies(), options.quantumMoves ?? true),
        timeMs: options.maxTimeMs,
        depth: options.maxDepthPly,
        multiPV: options.multiPV,
        pairClasses: options.pairClasses,
        excludeMoves: options.excludeMoves,
        legalMoves: options.legalMoves,
        // In process there is no worker clock: wall time, and no CPU stats.
        clock: this.worker ? this.cpuClock() : undefined,
        beforeGo: () => this.clearReadings(),
      });
    } catch (err) {
      // A failed search's partial line is no plan for anything.
      this.latestPV = [];
      throw err;
    }

    const result: AIMoveResult = {
      moveString: answer.moveString,
      timeMs: performance.now() - start,
      engineMs: answer.engineMs,
    };
    if (this.lastSearchScore !== null) result.evaluation = this.lastSearchScore;
    if (this.lastSearchDepth !== null) result.depth = this.lastSearchDepth;
    // This adapter's own readings, every thinking line up to now, as ever.
    if (answer.multiPV > 1) result.candidateMoves = candidateMovesOf(this.latestLines, position.board);
    // The search's last thinking line, taken with the move before a ponder
    // line could land.
    this.lastSearchStats = {
      depth: answer.last?.depth ?? null,
      nodes: answer.last?.nodes ?? null,
      timeCs: answer.last?.timeCs ?? null,
      engineMs: answer.engineMs,
      ...(answer.clockMs !== undefined ? { cpuMs: answer.clockMs } : {}),
    };
    return result;
  }

  /**
   * The eval bars' two numbers from one paired search at the loaded
   * position: best move of any kind, and best classical move (see
   * pairedEvalFromLines). White-perspective centipawns.
   *
   * A full move search at strength 100, not the browser's bounded
   * XBoardDriver.pairedEval, which keeps the last search's strength, sends
   * its options in another order, gives up sooner and reads only the
   * search's own lines: the research runs' recorded evals were made this
   * way, and the bounded search would move their numbers.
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

  dispose(): void {
    this.stop();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.module = null;
    this.loaded = null;
    this.closeDriver("Engine disposed");
  }

  // -----------------------------------------------------------------------
  // Internal
  // -----------------------------------------------------------------------

  /**
   * The plies a search runs at. QCE ply is how many plies use the real
   * quantum simulator rather than the 16-lane sample one (3: measured on
   * the development tree, three plies of real simulation cover most short
   * tactics at no measurable cost in depth); full movegen ply is how many
   * generate every split and merge (1 keeps the branching to the root).
   * Constructor values win over the environment, so a tool that needs its
   * own (puzzle discovery wants qce=5, movegen=2) cannot be moved by a stray
   * env var. Read on every search.
   */
  private plies(): EnginePlies {
    return {
      qcePly: this.qcePlyOverride ?? parseInt(process.env.AQAQAQ_QCE_PLY ?? "3", 10),
      movegenPly: this.movegenPlyOverride ?? parseInt(process.env.AQAQAQ_MOVEGEN_PLY ?? "1", 10),
    };
  }

  /** The worker thread's CPU clock; on "thread-cpu" it times the move wait too. */
  private cpuClock(): HostClock {
    return {
      read: () => this.workerCpuMs(),
      movePoll: this.clock === "thread-cpu"
        ? { everyMs: CPU_POLL_MS, wallBackstop: CPU_WALL_BACKSTOP, lost: "its worker stopped reporting CPU time (the thread is gone)" }
        : null,
    };
  }

  /**
   * Clear everything the previous search left behind, just before `go`; the
   * new search rebuilds it from its own thinking lines. A search that posts
   * no thinking line (cut off early) must not leave the previous search's
   * score for the caller to read as this position's: dual eval runs quantum
   * and classical back to back, and the classical half reported the quantum
   * half's number. Null means "no score", and callers check for it.
   */
  private clearReadings(): void {
    this.latestPV = [];
    this.latestLines = [];
    this.latestEvalCp = null;
    this.lastSearchDepth = null;
    this.lastSearchScore = null;
    this.lastSearchStats = null;
  }

  /**
   * Every thinking line, in a search or out of one, normalized to white's
   * view with the side of the search under way (searchSide). The PV stays
   * in the engine's SAN ("Nf3", "Nb1^a3c3", "O-O"); consumers such as
   * puzzle discovery read it with the game data at hand.
   */
  private noteThinking(t: ThinkingLine): void {
    this.lastSearchDepth = t.depth;
    const cp = this.searchSide === "b" ? -t.cp : t.cp;
    this.lastSearchScore = cp;
    this.latestEvalCp = cp;
    if (t.pvText) this.latestPV = t.pv;
    this.latestLines = groupSearchLine(this.latestLines, { depth: t.depth, cp, pv: t.pv });
    if (this.onEval) this.onEval(cp, t.depth);
  }

  protected async doInitialize(): Promise<void> {
    // A new engine, a new conversation: it holds its defaults, whatever the
    // last one was sent.
    const driver = new XBoardDriver(
      { send: (line) => this.send(line) },
      {
        telemetry: (line) => {
          console.warn("[AqaqaqEngine]", line);
          this.telemetry?.push(line);
        },
        warn: (line) => console.warn("[AqaqaqEngine]", line),
        stderr: (line) => {
          if (process.env.AQAQAQ_STDERR) console.error(line);
        },
        thinking: (t) => this.noteThinking(t),
      },
      // A blank-PV line was never a reading here; the engine's long
      // self-play strength runs compare readings made that way
      // (XBoardDriverOptions.blankPvLines).
      { seed: this.seed, blankPvLines: "skip" },
    );
    this.driver = driver;
    if (this.useWorker) await this.startWorker(driver);
    else await this.startInProcess();
    // The engine's stdin is a queue, so nothing sent before its main loop
    // reads is lost; the handshake waits on the engine's own answers
    // (feature done=1, then a pong) where it once slept 200, 100 and 50 ms.
    await driver.handshake(this.ponder, this.optionSet("w", NEUTRAL_AQAQAQ_TASTE, this.plies(), true));
  }

  private async startInProcess(): Promise<void> {
    // Load the WASM module in an isolated vm context. Each instance gets its
    // own globals (require, __dirname, __filename, AqaqaqModule), so multiple
    // adapters can coexist without clobbering each other.
    const loaded = await loadAqaqaqModule(this.wasmDir, {
      print: (text) => this.handleOutputLine(text),
      printErr: (text) => this.handleErrorLine(text),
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
  }

  private async startWorker(driver: XBoardDriver): Promise<void> {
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
      driver.engineDied(new EngineCrashError(`its worker threw: ${thrownMessage(err)}`));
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
      if (this.worker === worker) driver.engineDied(new EngineCrashError(`its worker exited (code ${code})`));
    });
  }

  /**
   * One line to the engine, then a yield of the event loop, so Asyncify's
   * rewind cycles complete (one feedStdin per tick). The driver's transport;
   * probe scripts call it directly for raw commands.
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

  /** Engine stdout. Probe scripts wrap it to see every line. */
  private handleOutputLine(line: string): void {
    this.driver?.receive(line);
  }

  /** Engine stderr. Its AQAQAQ-* lines are telemetry; the rest only shows under AQAQAQ_STDERR. */
  private handleErrorLine(line: string): void {
    this.driver?.receiveStderr(line);
  }

  /** A ping/pong round trip (XBoardDriver.syncPing). Probe scripts use it to wait out raw commands. */
  private syncPing(timeoutMs: number): Promise<boolean> {
    return this.driver ? this.driver.syncPing(timeoutMs) : Promise.resolve(false);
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
}
