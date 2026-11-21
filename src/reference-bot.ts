// The reference bot: one pinned build of the aqaqaq engine, searching to a
// fixed depth behind the one-ply king guard, so its moves are the same on
// any machine and a paper can name the opponent it measured against. It
// repeats a game's moves when it plays that game from its start: each search
// begins from the hash, killer and history tables the bot's earlier searches
// in the game left, so a fresh bot handed a position from the middle of a
// game can choose another move there. Nothing it does reads a clock: it ignores the
// game's, the engine does not ponder, the guard runs to the end, and a
// search that runs out of its safety cap is an error, not a move.
// Node only. The build ships in the package's ai/ folder and is checked
// against its SHA-256 before it runs.
//
// Its strength table (the match between each pair of depths, measured by
// this SDK's own runner and statistics) is in the rating paper, which
// research/reference-bot/table.ts writes from the run.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { AqaqaqAdapter, NEUTRAL_AQAQAQ_TASTE } from "./adapters/aqaqaq-adapter";
import { findAqaqaqFiles } from "./adapters/aqaqaq-loader";
import { NodeXBoardAdapter } from "./adapters/node-xboard-adapter";
import { rulesForRuleset } from "./rules-presets";
import type { QCClock, QCEngineView, QCExplorer, QCGameResult, QCMoveChoice, QCPlayer } from "./types";

/**
 * The pinned engine build the reference bot plays with: its id, the SHA-256
 * of its binary and of its glue code, and the search settings every depth
 * shares.
 */
export const REFERENCE_BOT_BUILD = Object.freeze({
  engine: "aqaqaq",
  build: "6482cf39",
  wasmSha256: "84c689357781a9e04cdc09c690f3a4253cdf2cf7fa8834bd116ee6e785cc534d",
  jsSha256: "0d91e9b0c71f8ab45e63fa870958b16f8ced6239b306b102701adc2a0b1ee014",
  /** Plies searched with quantum correction and plies searched with full move generation. */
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
   * Take a certain king capture without searching. When the searched move's
   * king risk (the chance the opponent's best single reply takes the king)
   * is above 0.99, play instead a move whose risk is below 0.01, if one
   * exists: the one with the lowest risk among the moves the bot may play
   * (past the quantum cutoff, standard moves only) (king-risk.ts,
   * KING_MARGIN). The bot searches one line, so the guard has no engine
   * alternatives to try first.
   */
  kingGuard: true,
  /** The guard runs to the end, never to a deadline. */
  guardTimeLimit: false,
  /** The game's clock is not read. */
  readsClock: false,
  /**
   * With more squares than this in superposition, the bot considers no
   * split or merge for either side, in its search or in its move, until
   * measurements bring the count back down. When the bot has no standard
   * move there, it keeps its quantum moves and its search generates splits
   * and merges for both sides, as below the cutoff. A fixed-depth search
   * grows with every quantum move it tries on a heavily superposed board.
   * Measured at depth 4 on the development tree, not in a run this package
   * ships: every sampled search at 15 superposed squares or fewer took
   * under five seconds, and some at 19 ran past a minute (one ran past the
   * safety cap).
   */
  quantumCutoff: 12,
  /**
   * The safety cap on one move's thinking, in ms: thirty minutes. It only
   * stops a search that runs away; a search it cuts short is the bot's
   * error, never a move.
   */
  safetyCapMs: 1_800_000,
});

/**
 * Search depths with a measured strength. Other depths run, but have no row
 * in the table. In an earlier strength run on the development tree, not
 * one this package ships, depth 6 and 8 searches on entangled boards ran
 * past a ten-minute cap 30 times in the 730 games that had them, so the
 * table stops at 4.
 */
export const REFERENCE_BOT_DEPTHS = [1, 2, 3, 4] as const;

/** The depth a bot is rated against, and the depth a reference bot plays at unless told otherwise. */
export const RATING_DEPTH = 2;

export interface ReferenceBotOptions {
  /** Search depth in plies, 1 to 20. Default 2. The table covers REFERENCE_BOT_DEPTHS. */
  depth?: number;
  /**
   * The engine's seed, 1 or more. Default 1. It seeds the engine's two random
   * draws, and the reference bot makes neither: one weakens a search below
   * full strength (the bot plays at full strength), and the other picks a
   * measurement's outcome the engine wasn't given (the match gives it every
   * outcome). So the seed changes no move; it is recorded so a run names
   * its bots fully. It has no say in the game's measurements, which the
   * match draws.
   */
  seed?: number;
  /** Display name. Default "aqaqaq-<build> d<depth>". */
  name?: string;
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
  readonly author = "Quantum Chess";
  readonly description: string;
  private readonly inner: AqaqaqAdapter;

  constructor(options: ReferenceBotOptions) {
    const depth = options.depth ?? RATING_DEPTH;
    if (!Number.isInteger(depth) || depth < 1 || depth > 20) throw new RangeError(`reference bot: depth ${depth} is not an integer 1..20`);
    const seed = options.seed ?? 1;
    if (!Number.isInteger(seed) || seed < 1) throw new RangeError(`reference bot: seed ${seed} is not an integer 1 or more`);
    verifyReferenceBotBuild(DEFAULT_WASM_DIR);
    this.name = options.name ?? `aqaqaq-${REFERENCE_BOT_BUILD.build} d${depth}`;
    this.description = `Reference bot: aqaqaq ${REFERENCE_BOT_BUILD.build}, depth ${depth}, seed ${seed}`;
    const port = new NodeXBoardAdapter(DEFAULT_WASM_DIR, {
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
      maxTimeMs: REFERENCE_BOT_POLICY.safetyCapMs,
      quantumEnabled: true,
      taste: NEUTRAL_AQAQAQ_TASTE,
      // A refused or cut-short search throws, and the match ends with the
      // bot's player_exception, which a measurement counts as a failed game.
      strict: REFERENCE_BOT_POLICY.strict,
      kingGuard: REFERENCE_BOT_POLICY.kingGuard,
      guardTimeLimit: REFERENCE_BOT_POLICY.guardTimeLimit,
      fixedDepthOnly: REFERENCE_BOT_POLICY.fixedDepthOnly,
      quantumCutoff: REFERENCE_BOT_POLICY.quantumCutoff,
    });
  }

  initialize(): Promise<void> {
    return this.inner.initialize();
  }

  /** The game's clock is not read: the depth decides how long a move takes. */
  chooseMove(view: QCEngineView, explorer: QCExplorer, _clock: QCClock | null): Promise<QCMoveChoice> {
    // The bot reads its rules from the view's ruleset name, as the
    // specification gives a position's rules, never from a game's own config.
    const rules = rulesForRuleset(view.ruleset);
    if (!rules) throw new RangeError(`ReferenceBot: "${view.ruleset}" is not a ruleset`);
    return this.inner.chooseMove({ ...view, rules }, explorer, null);
  }

  onGameOver(result: QCGameResult): void {
    this.inner.onGameOver?.(result);
  }

  dispose(): void {
    this.inner.dispose();
  }
}

/**
 * A reference bot, at depth 2 unless told otherwise. Each one runs its engine in its own
 * worker thread, which `dispose()` stops. A Node process stays up until every
 * bot it made is disposed.
 */
export function createReferenceBot(options: ReferenceBotOptions = {}): QCPlayer & { dispose(): void } {
  return new ReferenceBot(options);
}
