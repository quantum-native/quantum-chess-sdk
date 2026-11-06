// The reference bot: one pinned build of the aqaqaq engine, searching to a
// fixed depth with a fixed seed for its own choices, so its strength is the
// same on any machine and a paper can name the opponent it measured against.
// Node only. The build ships in the package's ai/ folder and is checked
// against its SHA-256 before it runs.
//
// Its strength table (Elo by depth, measured by this SDK's own runner and
// statistics) lives in REFERENCE_BOT_STRENGTH; the SDK paper gives the
// method.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { AqaqaqAdapter, NEUTRAL_AQAQAQ_TASTE } from "./adapters/aqaqaq-adapter";
import { findAqaqaqFiles } from "./adapters/aqaqaq-loader";
import { NodeXBoardAdapter } from "./adapters/node-xboard-adapter";
import type { QCClock, QCEngineView, QCExplorer, QCGameResult, QCMoveChoice, QCPlayer } from "./types";

/** The pinned engine build: its id, the SHA-256 of its binary and glue, and the search settings every level shares. */
export const REFERENCE_BOT_BUILD = Object.freeze({
  engine: "aqaqaq",
  build: "aeb020ef",
  wasmSha256: "042814cff2978902db345302d23d7679d20ffc5d4b890c88224bd91ccc855841",
  jsSha256: "0d91e9b0c71f8ab45e63fa870958b16f8ced6239b306b102701adc2a0b1ee014",
  /** Quantum correction plies and full move generation plies, as the app's bots play. */
  qcePly: 3,
  movegenPly: 1,
  /** Engine strength setting: full strength, the depth is the only handicap. */
  strength: 100,
});

/** Search depths with a measured strength. Other depths run, but have no row in the table. */
export const REFERENCE_BOT_DEPTHS = [1, 2, 3, 4, 6, 8] as const;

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
   * Safety cap on one move's thinking, in ms. Default ten minutes, so the
   * depth, not the clock, ends every search; a search the cap cuts short
   * plays a weaker move than its depth's row says.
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
    });
    this.inner = new AqaqaqAdapter(port, {
      difficulty: REFERENCE_BOT_BUILD.strength,
      maxDepthPly: depth,
      maxTimeMs: options.maxTimeMs ?? 600_000,
      quantumEnabled: this.quantumEnabled,
      taste: this.quantumEnabled ? NEUTRAL_AQAQAQ_TASTE : { ...NEUTRAL_AQAQAQ_TASTE, ownQuantum: false },
      // A move the engine's search didn't produce is an error, not a
      // stand-in: the match scores it as the bot's loss, with its cause.
      strict: true,
    });
  }

  initialize(): Promise<void> {
    return this.inner.initialize();
  }

  chooseMove(view: QCEngineView, explorer: QCExplorer | null, clock: QCClock | null): Promise<QCMoveChoice> {
    return this.inner.chooseMove(view, explorer, clock);
  }

  onGameOver(result: QCGameResult): void {
    this.inner.onGameOver?.(result);
  }

  dispose(): void {
    this.inner.dispose();
  }
}

/** A reference bot at the given depth. Each one runs its engine in its own worker thread. */
export function createReferenceBot(options: ReferenceBotOptions): QCPlayer {
  return new ReferenceBot(options);
}
