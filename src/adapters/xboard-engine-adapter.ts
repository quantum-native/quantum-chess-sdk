// What both xboard adapters keep across the engines they start: the position
// the last load handed in, the strength and quantum setting a search leaves
// for the next, the one-at-a-time queue, starting the engine once, and the
// diagnostic lines of the search under way. The browser's WasmXBoardAdapter
// and the SDK's NodeXBoardAdapter extend it. The conversation with each
// engine is XBoardDriver's; starting and stopping an engine, and what a
// search reads back, stay the adapter's own. Browser-safe.

import type { QChessGameData } from "../core";
import { SerialQueue } from "../serial-queue";
import { NEUTRAL_AQAQAQ_TASTE, type AqaqaqTaste } from "./aqaqaq-adapter";
import type { EngineOptionSet, XBoardDriver } from "./xboard-driver";
import { loadedPositionOf, type LoadedPosition } from "./xboard-protocol";

/** The search settings a call may change, and the taste it may bring. */
export interface XBoardSearchSettings {
  difficulty?: number;
  quantumEnabled?: boolean;
  taste?: Readonly<AqaqaqTaste>;
  /** False: this search generates no split or merge for either side. It doesn't carry over. */
  quantumMoves?: boolean;
}

/** The QCE and full-movegen plies one search runs at. */
export interface EnginePlies {
  qcePly: number;
  movegenPly: number;
}

export abstract class XBoardEngineAdapter {
  abstract readonly name: string;
  readonly supportsQuantum = true;

  /** The conversation with the engine under way; a new one for each engine started. */
  protected driver: XBoardDriver | null = null;
  /**
   * The position the last load call handed in, copied. Each search takes the
   * one current when it is called: a load made while it waits in the queue
   * must not change what it searches.
   */
  protected loaded: LoadedPosition | null = null;
  /** `option Strength`: the adapter's default, then the last search's. */
  protected difficulty = 50;
  protected quantumEnabled = true;
  /** Serializes engine access: one search or eval at a time. */
  protected readonly engineQueue = new SerialQueue();
  /** Diagnostic lines of the search or eval under way; null between them. */
  protected telemetry: string[] | null = null;

  private initialized = false;
  private initPromise: Promise<void> | null = null;

  /** Start the engine and hand it the driver's handshake. */
  protected abstract doInitialize(): Promise<void>;

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInitialize();
    await this.initPromise;
    this.initialized = true;
  }

  newGame(): void {
    // Sync, so it sends nothing: two unawaited sends would race, and crash
    // Asyncify on the engine on the driver's thread. The next search replays
    // from `new`.
    this.loaded = null;
    this.driver?.forgetBoard();
  }

  loadPosition(gameData: QChessGameData): void {
    this.loadPositionWithHistory(gameData, gameData.position.history);
  }

  /**
   * Load a position with an explicit move history, which replaces
   * `position.history`. The engine keeps its board between searches and
   * takes only what changed (planHistorySync).
   */
  loadPositionWithHistory(gameData: QChessGameData, moveHistory: string[]): void {
    this.loaded = loadedPositionOf(gameData, moveHistory);
  }

  /** The xboard "?" interrupt: the engine moves now with what it has. */
  stop(): void {
    // The xboard "?" interrupt, through the driver's transport. The web
    // adapter always sent it this way; the node adapter's own send drops a
    // line while no worker or module is live, which was its old guard here.
    void this.driver?.send("?");
  }

  /**
   * What a search takes when it is called, not when its turn in the queue
   * comes: the loaded position, and the taste copied, neutral when absent.
   */
  protected asked(options: XBoardSearchSettings): { position: LoadedPosition | null; taste: Readonly<AqaqaqTaste> } {
    return { position: this.loaded, taste: { ...(options.taste ?? NEUTRAL_AQAQAQ_TASTE) } };
  }

  /** A search's strength and quantum setting stay for the searches after it that pass none. */
  protected takeSettings(options: XBoardSearchSettings): void {
    if (options.difficulty !== undefined) this.difficulty = options.difficulty;
    if (options.quantumEnabled !== undefined) this.quantumEnabled = options.quantumEnabled;
  }

  /**
   * Everything setOptions sends for a search by `side` with `taste` at
   * `plies`; `quantumMoves` false takes splits and merges from both sides.
   * Every caller passes it, so no adapter can drop a search's cutoff.
   */
  protected optionSet(side: "w" | "b", taste: Readonly<AqaqaqTaste>, plies: Readonly<EnginePlies>, quantumMoves: boolean): EngineOptionSet {
    return {
      side,
      taste,
      quantumMoves,
      difficulty: this.difficulty,
      quantumEnabled: this.quantumEnabled,
      qcePly: plies.qcePly,
      movegenPly: plies.movegenPly,
    };
  }

  /** Run one engine task with a fresh telemetry list, which the driver's telemetry hook fills. */
  protected async collectTelemetry<T>(task: (telemetry: string[]) => Promise<T>): Promise<T> {
    const telemetry: string[] = [];
    this.telemetry = telemetry;
    try {
      return await task(telemetry);
    } finally {
      this.telemetry = null;
    }
  }

  /** A move result with the search's telemetry, when it printed any. */
  protected withTelemetry<R extends object>(result: R, telemetry: string[]): R & { telemetry?: string[] } {
    return telemetry.length > 0 ? { ...result, telemetry } : result;
  }

  /** Close the driver and forget the engine started, so the next initialize starts another. */
  protected closeDriver(reason: string): void {
    this.initialized = false;
    this.initPromise = null;
    this.driver?.close(reason);
    this.driver = null;
  }
}
