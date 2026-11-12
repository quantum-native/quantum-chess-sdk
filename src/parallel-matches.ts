// Many matches at once, one worker thread per core you give it. Each worker
// loads its own engine and plays its matches one after another; players are
// built inside the worker by a module you name, since a player object can't
// cross threads. Node only.
//
// The player module exports
//
//   export function createPlayer(spec: string, color: "white" | "black", job: MatchJob): QCPlayer | Promise<QCPlayer>
//
// and each job names its two players by spec ("random", "mybot:depth=3", a
// path to weights: whatever your createPlayer reads).

import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";
import { Worker, type WorkerOptions } from "node:worker_threads";

import type { PlayMatchOptions, PlayedMatch } from "./game-runner";
import type { QCForcedOutcome } from "./types";

/**
 * A match's options as data, since a job crosses threads by structured
 * clone: everything but onEvent and signal, and fixed outcomes by ply
 * instead of a function. A new option that isn't plain data is left out
 * here too.
 */
export interface MatchJobOptions extends Omit<PlayMatchOptions, "onEvent" | "forcedOutcome" | "signal"> {
  /**
   * Measurement outcomes fixed by ply, numbered as QCMatchConfig.forcedOutcome
   * numbers them; a ply not listed is drawn by the engine.
   */
  forcedOutcomes?: Readonly<Record<number, QCForcedOutcome>>;
}

/** One match to play. */
export interface MatchJob {
  /** Handed to createPlayer for White. */
  white: string;
  /** Handed to createPlayer for Black. */
  black: string;
  options?: MatchJobOptions;
}

/** What became of a job: the match as played, or why it couldn't be. */
export interface MatchJobResult {
  job: MatchJob;
  /** The job's place in the list you passed. */
  index: number;
  played?: PlayedMatch;
  /** Set when the worker failed to build a player, threw, or died. */
  error?: string;
}

export interface ParallelMatchOptions {
  /** The player module: a path or file URL. */
  players: string | URL;
  /**
   * Worker threads. Default: half the cores, at most one per job. A player
   * that searches for a fixed time searches less deep when cores are
   * shared, so for comparisons between players keep the count below the
   * core count, or give the players fixed depths or node counts.
   */
  workers?: number;
  /** Called as each job finishes, in finishing order. */
  onResult?: (result: MatchJobResult) => void;
}

type FromWorker =
  | { type: "ready" }
  | { type: "done"; index: number; played: PlayedMatch }
  | { type: "failed"; index: number; error: string };

/**
 * How to start a worker: the script beside this file, .js in a build. From
 * the TypeScript source tree the worker first registers tsx itself, since a
 * loader passed in a worker's execArgv doesn't reach its imports.
 */
function workerScript(): { script: string | URL; eval?: true } {
  if (!import.meta.url.endsWith(".ts")) return { script: new URL("./parallel-match-worker.js", import.meta.url) };
  const api = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
  const target = new URL("./parallel-match-worker.ts", import.meta.url).href;
  return {
    script: `const { register } = await import(${JSON.stringify(api)}); register(); await import(${JSON.stringify(target)});`,
    eval: true,
  };
}

/** Where a job holds something structured clone can't carry (a function, a class instance), or null. */
function uncloneable(value: unknown, path: string): string | null {
  if (typeof value === "function" || typeof value === "symbol") return path;
  if (value === null || typeof value !== "object") return null;
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return path;
  for (const [k, v] of Object.entries(value)) {
    const found = uncloneable(v, `${path}.${k}`);
    if (found) return found;
  }
  return null;
}

/**
 * Play every job, at most `workers` at a time, and resolve with one result
 * per job in the order given. A job that fails gets an error and the rest
 * carry on; a worker that dies is replaced. Rejects, before playing
 * anything, when a job holds something that can't cross to a worker.
 */
export async function playMatchesInParallel(jobs: readonly MatchJob[], options: ParallelMatchOptions): Promise<MatchJobResult[]> {
  const results: MatchJobResult[] = new Array(jobs.length);
  if (jobs.length === 0) return results;
  for (let i = 0; i < jobs.length; i++) {
    const found = uncloneable(jobs[i], `jobs[${i}]`);
    if (found) throw new Error(`playMatchesInParallel: ${found} can't cross to a worker thread; jobs are plain data (fixed outcomes go in options.forcedOutcomes)`);
  }
  const playersModule = options.players instanceof URL
    ? options.players.href
    : /^[a-z]+:/i.test(options.players) ? options.players : pathToFileURL(options.players).href;
  const count = Math.max(1, Math.min(jobs.length, options.workers ?? Math.floor(availableParallelism() / 2)));
  const script = workerScript();
  let next = 0;
  let finished = 0;

  return new Promise((resolve) => {
    const finish = (result: MatchJobResult) => {
      results[result.index] = result;
      finished++;
      options.onResult?.(result);
      if (finished === jobs.length) resolve(results);
    };

    const start = () => {
      const worker = new Worker(script.script, { workerData: { playersModule }, ...(script.eval ? { eval: true, type: "module" } : {}) } as WorkerOptions);
      let current: number | null = null;
      let ready = false;
      const feed = () => {
        if (next >= jobs.length) {
          current = null;
          void worker.terminate();
          return;
        }
        current = next++;
        try {
          worker.postMessage({ index: current, job: jobs[current] });
        } catch (e) {
          const index = current;
          current = null;
          finish({ job: jobs[index], index, error: `job could not be sent to a worker: ${e instanceof Error ? e.message : String(e)}` });
          feed();
        }
      };
      worker.on("message", (msg: FromWorker) => {
        if (msg.type === "ready") {
          ready = true;
          return feed();
        }
        if (msg.index !== current) return;
        current = null;
        finish(msg.type === "done"
          ? { job: jobs[msg.index], index: msg.index, played: msg.played }
          : { job: jobs[msg.index], index: msg.index, error: msg.error });
        feed();
      });
      let reported = false;
      const died = (why: string) => {
        if (reported) return;
        reported = true;
        if (current !== null) {
          const index = current;
          current = null;
          finish({ job: jobs[index], index, error: `worker died: ${why}` });
        }
        if (!ready) {
          // It never started (the player module failed to load, say), so
          // another would fail the same way: the jobs left fail with it.
          while (next < jobs.length) {
            const index = next++;
            finish({ job: jobs[index], index, error: `worker failed to start: ${why}` });
          }
          return;
        }
        if (next < jobs.length) start();
      };
      worker.on("error", (e) => died(e instanceof Error ? e.message : String(e)));
      worker.on("exit", (code) => {
        if (current !== null || next < jobs.length) died(`exit code ${code}`);
      });
    };

    for (let i = 0; i < count; i++) start();
  });
}
