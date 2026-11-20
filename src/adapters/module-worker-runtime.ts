import {
  QuantumChessQuantumAdapterWasm,
  loadQCGameModule,
} from "../quantum";
import { LazyStackExplorer } from "../stack-explorer";
import type { AppEngineView, QCClock, QCEngineView, QCGameResult, QCMoveRecord, QCPlayer } from "../types";
import { validatePlayerShape } from "../ai-validation";

type WorkerRequest =
  | { type: "initialize"; url: string }
  | { type: "chooseMove"; view: AppEngineView; clock: QCClock | null }
  | { type: "opponentMove"; move: QCMoveRecord; view: QCEngineView }
  | { type: "gameOver"; result: QCGameResult };

let modulePromise: ReturnType<typeof loadQCGameModule> | null = null;
let player: QCPlayer | null = null;

let cachedModule: Awaited<ReturnType<typeof loadQCGameModule>> | null = null;

async function ensureQuantumForge(): Promise<void> {
  if (cachedModule) return;
  modulePromise ??= loadQCGameModule();
  cachedModule = await modulePromise;
}

function createAdapter(): QuantumChessQuantumAdapterWasm {
  if (!cachedModule) throw new Error("qc-game module not loaded; call ensureQuantumForge first");
  return new QuantumChessQuantumAdapterWasm(cachedModule);
}

/**
 * The AI's explorer at the view's position. Lazy, so an AI that never
 * touches it costs no replay; the view arrived by postMessage, so its
 * position is already this worker's own copy.
 */
function createExplorer(view: AppEngineView): LazyStackExplorer {
  return new LazyStackExplorer(view.gameData.position, view.rules, createAdapter);
}

self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  void (async () => {
    if (msg.type === "initialize") {
      await ensureQuantumForge();
      const mod = await import(/* @vite-ignore */ msg.url);
      const error = validatePlayerShape(mod.default);
      if (error) throw new Error(`Invalid AI module at ${msg.url}: ${error}`);
      player = mod.default as QCPlayer;
      await player.initialize?.();
      self.postMessage({
        type: "initialized",
        name: player.name,
        author: player.author,
        description: player.description,
        quantumEnabled: player.quantumEnabled
      });
      return;
    }

    if (!player) throw new Error("Custom AI worker was not initialized.");

    if (msg.type === "chooseMove") {
      await ensureQuantumForge();
      const explorer = createExplorer(msg.view);
      try {
        const choice = await player.chooseMove(msg.view, explorer, msg.clock);
        // Plain data only, meta included: a stray function or class
        // instance on the AI's object would make postMessage throw.
        self.postMessage({ type: "move", choice: JSON.parse(JSON.stringify(choice)) });
      } finally {
        explorer.dispose();
      }
      return;
    }

    if (msg.type === "opponentMove") {
      player.onOpponentMove?.(msg.move, msg.view);
      return;
    }

    player.onGameOver?.(msg.result);
  })().catch((err) => {
    self.postMessage({
      type: "error",
      message: err instanceof Error ? err.message : String(err)
    });
  });
});
