// One worker of playMatchesInParallel: loads the engine and the player
// module once, then plays the jobs it is sent, one at a time.

import { parentPort, workerData } from "node:worker_threads";

import { createGameRunner } from "./game-runner";
import type { MatchJob } from "./parallel-matches";
import type { QCPlayer } from "./types";

type CreatePlayer = (spec: string, color: "white" | "black", job: MatchJob) => QCPlayer | Promise<QCPlayer>;

const port = parentPort;
if (!port) throw new Error("parallel-match-worker runs only as a worker thread");

const { playersModule } = workerData as { playersModule: string };
const loaded = (await import(playersModule)) as { createPlayer?: CreatePlayer; default?: { createPlayer?: CreatePlayer } };
const createPlayer = loaded.createPlayer ?? loaded.default?.createPlayer;
if (typeof createPlayer !== "function") throw new Error(`${playersModule} exports no createPlayer(spec, color, job)`);
const runner = await createGameRunner();

port.on("message", async ({ index, job }: { index: number; job: MatchJob }) => {
  const players: QCPlayer[] = [];
  try {
    const white = await createPlayer(job.white, "white", job);
    players.push(white);
    const black = await createPlayer(job.black, "black", job);
    players.push(black);
    const { forcedOutcomes, ...rest } = job.options ?? {};
    const played = await runner.playMatch(white, black, {
      ...rest,
      ...(forcedOutcomes ? { forcedOutcome: (_choice, ply) => forcedOutcomes[ply] ?? null } : {}),
    });
    port.postMessage({ type: "done", index, played });
  } catch (e) {
    port.postMessage({ type: "failed", index, error: e instanceof Error ? e.message : String(e) });
  } finally {
    for (const p of players) p.dispose?.();
  }
});

port.postMessage({ type: "ready" });
