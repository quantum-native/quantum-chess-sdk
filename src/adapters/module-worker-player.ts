import type {
  QCClock,
  QCEngineView,
  QCExplorer,
  QCGameResult,
  QCMoveChoice,
  QCMoveMeta,
  QCMoveRecord,
  QCMoveSource,
  QCPlayer
} from "../types";
import { SerialQueue } from "../serial-queue";

type WorkerResponse =
  | { type: "initialized"; name: string; author?: string; description?: string; quantumEnabled?: boolean }
  | { type: "move"; choice: QCMoveChoice }
  | { type: "error"; message: string };

/**
 * Loads a QCPlayer module inside a dedicated browser worker.
 *
 * This is the default browser execution model for custom module AIs: the AI's
 * search runs off the UI thread and receives a worker-local QCExplorer backed
 * by its own QuantumForge port.
 */
export class ModuleWorkerPlayer implements QCPlayer {
  readonly control = "ai" as const;

  name: string;
  author?: string;
  description?: string;
  quantumEnabled?: boolean;

  private worker: Worker | null = null;
  private initialized = false;
  /**
   * The worker protocol has no request ids: a reply is whatever message
   * arrives next. So requests are serialized — a chooseMove issued while an
   * earlier one is still being computed (an undo or restart superseded the
   * runner that asked) waits for that stale answer to arrive and be discarded
   * before it posts, or the stale answer would be taken as its own.
   */
  private readonly requests = new SerialQueue();

  constructor(
    private readonly url: string,
    fallbackName: string = "Custom AI"
  ) {
    this.name = fallbackName;
    this.description = "Custom AI Worker";
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.worker = new Worker(new URL("./module-worker-runtime.ts", import.meta.url), { type: "module" });
    const response = await this.requests.run(() => this.request({ type: "initialize", url: this.url }));
    if (response.type !== "initialized") throw new Error("Custom AI worker did not initialize.");
    this.name = response.name;
    this.author = response.author;
    this.description = response.description ?? this.description;
    this.quantumEnabled = response.quantumEnabled;
    this.initialized = true;
  }

  async chooseMove(
    view: QCEngineView,
    _explorer: QCExplorer | null,
    clock: QCClock | null
  ): Promise<QCMoveChoice> {
    const response = await this.requests.run(() => this.request({ type: "chooseMove", view, clock }));
    if (response.type !== "move") throw new Error("Custom AI worker did not return a move.");
    const { meta, ...choice } = response.choice;
    return { ...(choice as QCMoveChoice), meta: readMeta(meta) };
  }

  onOpponentMove(move: QCMoveRecord, view: QCEngineView): void {
    this.worker?.postMessage({ type: "opponentMove", move, view });
  }

  onGameOver(result: QCGameResult): void {
    this.worker?.postMessage({ type: "gameOver", result });
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.initialized = false;
  }

  private request(message: unknown): Promise<WorkerResponse> {
    const worker = this.worker;
    if (!worker) throw new Error("Custom AI worker not initialized");

    return new Promise<WorkerResponse>((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener("message", messageHandler);
        worker.removeEventListener("error", errorHandler);
      };
      const messageHandler = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        cleanup();
        if (msg.type === "error") {
          reject(new Error(msg.message));
          return;
        }
        resolve(msg);
      };
      const errorHandler = (event: ErrorEvent) => {
        cleanup();
        reject(new Error(`Custom AI worker error: ${event.message}`));
      };

      worker.addEventListener("message", messageHandler);
      worker.addEventListener("error", errorHandler);
      worker.postMessage(message);
    });
  }
}

const MOVE_SOURCES: ReadonlySet<QCMoveSource> = new Set<QCMoveSource>([
  "engine", "candidate", "retry", "king_guard", "certain_capture",
  "fallback_d3", "fallback_d1", "random", "pure_sdk", "custom"
]);

/**
 * The meta a worker AI sent, kept to the fields and types QCMoveMeta
 * allows, since the module is someone else's code. An AI that sent none,
 * or an unknown source, is recorded as "custom".
 */
function readMeta(raw: unknown): QCMoveMeta {
  const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const source = MOVE_SOURCES.has(m.source as QCMoveSource) ? (m.source as QCMoveSource) : "custom";
  const meta: QCMoveMeta = { source };
  if (typeof m.reason === "string" && m.reason) meta.reason = m.reason.slice(0, 32);
  for (const key of ["depth", "scoreCp", "engineMs", "kingRisk"] as const) {
    const v = m[key];
    if (typeof v === "number" && Number.isFinite(v)) meta[key] = v;
  }
  return meta;
}
