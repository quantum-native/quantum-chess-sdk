import { type QChessGameData } from "../core";
import type { QuantumChessAdapter } from "../quantum";
import type {
  QCMatchConfig,
  QCMatchMoveEvent,
  QCGameResult
} from "../types";
import { QCMatchRunner, type QCMatchEventHandler } from "../match-runner";
import type { QuantumAdapterFactory } from "../stack-explorer";

/**
 * Callbacks from the match runner back to the host UI.
 * This is the bridge between the SDK's game loop and the existing
 * AppEngine state management + UI rendering.
 */
export interface MatchBridgeCallbacks {
  /** Called on every move. Update AppEngine state, play sounds, etc. */
  onMove(event: QCMatchMoveEvent): void | Promise<void>;

  /** Called when the game ends. Dispatch END_GAME, navigate to game over screen. */
  onGameOver(result: QCGameResult): void;

  /** Called on clock update. Update timer display. */
  onClockUpdate(whiteMs: number, blackMs: number): void;

  /** Called on error. Show toast or status text. */
  onError(message: string): void;
}

/**
 * Manages the lifecycle of a QCMatchRunner within a GamePlayScreen.
 * Handles starting, event bridging, and cleanup.
 *
 * Usage in GamePlayScreen.mount():
 *   this.matchBridge = new MatchBridge(config, callbacks);
 *   this.matchBridge.start(quantum);
 *
 * Usage in GamePlayScreen.dispose():
 *   this.matchBridge?.stop();
 */
export class MatchBridge {
  private runner: QCMatchRunner | null = null;
  private runPromise: Promise<QCGameResult> | null = null;
  private readonly stopController = new AbortController();
  /**
   * Aborted by stop(). The runner itself unwinds only once the player it is
   * waiting on answers, so anything that keeps a player waiting (a bot's
   * think-time pause) listens here to let go.
   */
  readonly stopSignal: AbortSignal = this.stopController.signal;

  constructor(
    private readonly config: QCMatchConfig,
    private readonly callbacks: MatchBridgeCallbacks
  ) {}

  /**
   * Start the match. Non-blocking -- the game loop runs in the background.
   * @param quantum The quantum adapter for this game.
   * @param adapterFactory Optional factory for creating fresh adapters (enables QCExplorer for AI players).
   */
  /**
   * Start the match. Non-blocking -- the game loop runs in the background.
   * Returns the initial board state after position initialization (before any
   * moves are played). This allows the caller to update the display immediately
   * without touching the quantum adapter directly.
   */
  start(quantum: QuantumChessAdapter, adapterFactory?: QuantumAdapterFactory): QChessGameData | null {
    const runner = new QCMatchRunner(this.config);
    this.runner = runner;

    // Initialize synchronously so we can return the initial board state
    runner.initialize(quantum, this.config);
    const initialState = runner.getEngine()?.getGameData() ?? null;

    const handler: QCMatchEventHandler = async (event) => {
      switch (event.type) {
        case "move":
          await this.callbacks.onMove(event);
          break;
        case "game_over":
          this.callbacks.onGameOver(event.result);
          break;
        case "clock":
          this.callbacks.onClockUpdate(event.whiteMs, event.blackMs);
          break;
        case "error":
          this.callbacks.onError(event.message);
          break;
      }
    };

    this.runPromise = runner.runLoop(handler, adapterFactory).catch((err) => {
      this.callbacks.onError(`Match error: ${err?.message ?? err}`);
      return {
        result: null,
        reason: "abort" as const,
        // The board's ply from the starting FEN, as every result gives it.
        totalPly: runner.getEngine()?.getGameData().board.ply ?? 0,
        moveHistory: []
      };
    });

    return initialState;
  }

  /** Abort the match. */
  stop(): void {
    this.stopController.abort();
    this.runner?.abort();
    this.runner = null;
    this.runPromise = null;
  }

  /** Get the underlying runner (for spectating, getting current view). */
  getRunner(): QCMatchRunner | null {
    return this.runner;
  }

  /** Whether the match is currently running. */
  get isRunning(): boolean {
    return this.runner !== null;
  }
}
