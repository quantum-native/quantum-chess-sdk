// The reference bot: one pinned build of the aqaqaq engine, searching to a
// fixed depth with a fixed seed for its own choices, behind the one-ply king
// guard, so its moves are the same on any machine and a paper can name the
// opponent it measured against. Nothing it does reads a clock: it ignores the
// game's, the engine does not ponder, the guard runs to the end, and a
// search that runs out of its safety cap is an error, not a move.
// Node only. The build ships in the package's ai/ folder and is checked
// against its SHA-256 before it runs.
//
// Its strength table (Elo by depth, measured by this SDK's own runner and
// statistics) is REFERENCE_BOT_STRENGTH in reference-bot-strength.ts, which
// research/reference-bot/table.ts writes from the run; the SDK paper gives
// the method.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { AqaqaqAdapter, NEUTRAL_AQAQAQ_TASTE } from "./adapters/aqaqaq-adapter";
import { findAqaqaqFiles } from "./adapters/aqaqaq-loader";
import { NodeXBoardAdapter } from "./adapters/node-xboard-adapter";
import type { QCClock, QCEngineView, QCExplorer, QCGameResult, QCMoveChoice, QCPlayer } from "./types";

/**
 * The pinned engine build: its id, the SHA-256 of its binary and glue, and the search settings every level shares.
 *
 * 6482cf39 is built from commit a0fb2895 on branch sdk/reference-bot-1.0
 * against QuantumForge 8e5b8466 with emcc 5.0.3; two builds at different
 * paths give the same bytes. It is the 1.22.0 app engine aeb020ef's source
 * (b3693605) with four fixes, each also on main:
 * - the game library's move size limit fix (main 7b8cd709 and 8e2de86a):
 *   aeb020ef threw part way through a split slide the limit allowed
 *   (strength run of 2026-11-09, game 523);
 * - the QF board samples a position the same way whatever the search tried
 *   on it before (main 1255b9bf): on game 503 a search that took six minutes
 *   on a fresh board had not finished depth 3 in thirty on the board that
 *   had played the game;
 * - a fixed-depth search no longer stops its quantum sacrifice probes on a
 *   clock (main 7fb09f99), so the move does not depend on the machine's
 *   speed or load;
 * - a move the board refuses for its state size reads in the search as lost
 *   for the side that tried it, not won (main 41950c4b, from engine/qf-app
 *   4718a364): 02472c4c
 *   chose such a move and answered no move (strength run of 2026-11-10,
 *   game 432, ply 241).
 */
export const REFERENCE_BOT_BUILD = Object.freeze({
  engine: "aqaqaq",
  build: "6482cf39",
  wasmSha256: "84c689357781a9e04cdc09c690f3a4253cdf2cf7fa8834bd116ee6e785cc534d",
  jsSha256: "0d91e9b0c71f8ab45e63fa870958b16f8ced6239b306b102701adc2a0b1ee014",
  /** Quantum correction plies and full move generation plies, as the app's bots play. */
  qcePly: 3,
  movegenPly: 1,
  /** Engine strength setting: full strength, the depth is the only handicap. */
  strength: 100,
});

/**
 * How the bot turns a search into a move, as data a run's record can carry.
 * The constructor builds the bot from these values, so the record and the
 * bot can't disagree.
 */
export const REFERENCE_BOT_POLICY = Object.freeze({
  /** The engine does not think between moves. */
  ponder: false,
  /** Every search runs to the bot's depth; one the safety cap cuts short is an error. */
  fixedDepthOnly: true,
  /** A move the engine's search didn't produce is an error, not a stand-in. */
  strict: true,
  /**
   * Take a certain king capture without searching, and replace a searched
   * move that loses the king for certain when one that doesn't exists.
   */
  kingGuard: true,
  /** The guard runs to the end, never to a deadline. */
  guardTimeLimit: false,
  /** The game's clock is not read. */
  readsClock: false,
  /**
   * The safety cap on one move's thinking, in ms: thirty minutes. It only
   * stops a search that runs away; a search it cuts short is the bot's
   * error, never a move.
   */
  safetyCapMs: 1_800_000,
});

/**
 * Search depths with a measured strength. Other depths run, but have no row
 * in the table. Depth 6 and 8 searches on entangled boards ran past a
 * ten-minute cap 30 times in the 730 games that had them (strength run of
 * 2026-11-08), so the table stops at 4.
 */
export const REFERENCE_BOT_DEPTHS = [1, 2, 3, 4] as const;

export interface ReferenceBotOptions {
  /** Search depth in plies, 1 to 20. The table covers REFERENCE_BOT_DEPTHS. */
  depth: number;
  /**
   * Seed for the engine's own random choices (tie breaks, sampling inside
   * its search), 1 or more. Default 1. Two bots with the same depth and
   * seed, given the same game, play the same moves. It has no say in the
   * game's measurements, which the match draws.
   */
  seed?: number;
  /** Own splits and merges. Default true; false gives a bot that never plays one. */
  quantum?: boolean;
  /** Display name. Default "aqaqaq-<build> d<depth>". */
  name?: string;
  /**
   * Safety cap on one move's thinking, in ms. Default
   * REFERENCE_BOT_POLICY.safetyCapMs (thirty minutes), so the depth ends
   * every search; a bot given another cap is not the policy's bot. A search the cap cuts short throws
   * AqaqaqFallbackError("search_timed_out"), and the match scores it as an
   * error of the bot's, never as a move.
   */
  maxTimeMs?: number;
  /** Folder holding the engine build. Default the package's own ai/ folder. */
  wasmDir?: string;
}

const DEFAULT_WASM_DIR = fileURLToPath(new URL("../ai/", import.meta.url));
const verifiedDirs = new Set<string>();

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Throws unless `wasmDir` holds exactly the pinned build. */
export function verifyReferenceBotBuild(wasmDir: string = DEFAULT_WASM_DIR): void {
  if (verifiedDirs.has(wasmDir)) return;
  const { jsGluePath, wasmPath } = findAqaqaqFiles(wasmDir);
  const want = `aqaqaq-${REFERENCE_BOT_BUILD.build}`;
  if (!wasmPath.endsWith(`${want}.wasm`)) throw new Error(`reference bot: ${wasmDir} holds ${wasmPath}, not the pinned ${want}`);
  if (sha256(wasmPath) !== REFERENCE_BOT_BUILD.wasmSha256) throw new Error(`reference bot: ${wasmPath} is not the pinned binary (SHA-256 differs)`);
  if (sha256(jsGluePath) !== REFERENCE_BOT_BUILD.jsSha256) throw new Error(`reference bot: ${jsGluePath} is not the pinned glue (SHA-256 differs)`);
  verifiedDirs.add(wasmDir);
}

class ReferenceBot implements QCPlayer {
  readonly name: string;
  readonly control = "ai" as const;
  readonly author = "Quantum Chess";
  readonly description: string;
  readonly quantumEnabled: boolean;
  private readonly inner: AqaqaqAdapter;

  constructor(options: ReferenceBotOptions) {
    const { depth } = options;
    if (!Number.isInteger(depth) || depth < 1 || depth > 20) throw new RangeError(`reference bot: depth ${depth} is not an integer 1..20`);
    const seed = options.seed ?? 1;
    if (!Number.isInteger(seed) || seed < 1) throw new RangeError(`reference bot: seed ${seed} is not an integer 1 or more`);
    const wasmDir = options.wasmDir ?? DEFAULT_WASM_DIR;
    verifyReferenceBotBuild(wasmDir);
    this.quantumEnabled = options.quantum ?? true;
    this.name = options.name ?? `aqaqaq-${REFERENCE_BOT_BUILD.build} d${depth}`;
    this.description = `Reference bot: aqaqaq ${REFERENCE_BOT_BUILD.build}, depth ${depth}, seed ${seed}${this.quantumEnabled ? "" : ", no own quantum moves"}`;
    const port = new NodeXBoardAdapter(wasmDir, {
      useWorker: true,
      qcePly: REFERENCE_BOT_BUILD.qcePly,
      movegenPly: REFERENCE_BOT_BUILD.movegenPly,
      seed,
      difficulty: REFERENCE_BOT_BUILD.strength,
      // Pondering fills the hash table for as long as the gap before the
      // next command lasts, which a busy machine stretches.
      ponder: REFERENCE_BOT_POLICY.ponder,
    });
    this.inner = new AqaqaqAdapter(port, {
      difficulty: REFERENCE_BOT_BUILD.strength,
      maxDepthPly: depth,
      maxTimeMs: options.maxTimeMs ?? REFERENCE_BOT_POLICY.safetyCapMs,
      quantumEnabled: this.quantumEnabled,
      taste: this.quantumEnabled ? NEUTRAL_AQAQAQ_TASTE : { ...NEUTRAL_AQAQAQ_TASTE, ownQuantum: false },
      // A refused or cut-short search throws, and the match ends with the
      // bot's player_exception, which a measurement counts as a failed game.
      strict: REFERENCE_BOT_POLICY.strict,
      kingGuard: REFERENCE_BOT_POLICY.kingGuard,
      guardTimeLimit: REFERENCE_BOT_POLICY.guardTimeLimit,
      fixedDepthOnly: REFERENCE_BOT_POLICY.fixedDepthOnly,
    });
  }

  initialize(): Promise<void> {
    return this.inner.initialize();
  }

  /** The game's clock is not read: the depth decides how long a move takes. */
  chooseMove(view: QCEngineView, explorer: QCExplorer | null, _clock: QCClock | null): Promise<QCMoveChoice> {
    // The king guard looks with the match's explorer; without one the bot
    // would be a different player.
    if (!explorer) return Promise.reject(new Error("reference bot: the match gave no explorer, which its king guard needs"));
    return this.inner.chooseMove(view, explorer, null);
  }

  onGameOver(result: QCGameResult): void {
    this.inner.onGameOver?.(result);
  }

  dispose(): void {
    this.inner.dispose();
  }
}

/**
 * A reference bot at the given depth. Each one runs its engine in its own
 * worker thread, which `dispose()` stops. A Node process stays up until every
 * bot it made is disposed.
 */
export function createReferenceBot(options: ReferenceBotOptions): QCPlayer & { dispose(): void } {
  return new ReferenceBot(options);
}
