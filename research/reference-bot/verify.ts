// Check a strength run's games against fresh reference bots: replay each game
// from its opening with every measurement forced to its recorded outcome and
// report any move that differs from the record. The bot repeats a game it
// plays from the start, so a clean run replays move for move. It also checks
// the quantum cutoff on every position a bot moved from: past
// REFERENCE_BOT_POLICY.quantumCutoff squares in superposition, a bot with a
// standard move played one.
//
//   npx tsx research/reference-bot/verify.ts [<run folder>] [--rounds 1,2,5 | --sample 30] [--workers 4]
//
// The run folder is found as table.ts finds it (runs/<build> by default) and
// must hold games.json, games.pgn and strength.json from measure.ts. Without
// --rounds or --sample every game is replayed: 600 games take some 15 minutes
// on 4 workers. --sample N takes N games spread across the lengths of each
// pair of depths. Exits 1 when any game differs, breaks the cutoff or fails.
// The bot's search is cut by depth, not time, so a loaded machine replays the
// same games, slower; mind --workers when a ladder is running.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CLASSICAL_START_FEN } from "../../src/core";

import { superposedSquareCount } from "../../src/adapters/aqaqaq-adapter";
import { playMatchesInParallel, type MatchJob } from "../../src/parallel-matches";
import { REFERENCE_BOT_BUILD, REFERENCE_BOT_POLICY } from "../../src/reference-bot";
import { readRecord } from "../../src/standalone";
import type { QCForcedOutcome } from "../../src/types";

const here = dirname(fileURLToPath(import.meta.url));

/** One game of a run: its row in games.json, its record and its opening's moves. */
export interface RunGame {
  round: number;
  white: number;
  black: number;
  reason: string;
  pgn: string;
  opening: readonly string[];
}

/** A run as verify reads it. */
export interface Run {
  games: RunGame[];
  /** Plies a game plays after its opening before it stops. */
  plyCap: number;
}

/** What replaying one game found. */
export interface GameCheck {
  round: number;
  white: number;
  black: number;
  plies: number;
  /** The first ply the replay played another move, or null when every move matched. */
  differs: { ply: number; replayed: string | null; recorded: string | null } | null;
  /** Positions past the cutoff where a bot with a standard move played a split or merge. */
  cutoffBreaks: { ply: number; move: string; superposed: number }[];
  /** Why the replay couldn't play the game. */
  error?: string;
}

/** The moves of a record, outcome marks included. */
export function recordMoves(pgn: string): string[] {
  const body = pgn.split(/\n\n/).slice(1).join(" ");
  return body.split(/\s+/).filter((t) => t && !/^\d+\.$/.test(t) && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t));
}

/** Read a run folder: games.json, games.pgn, strength.json and the openings beside this script. */
export function readRun(dir: string): Run {
  const rows = JSON.parse(readFileSync(resolve(dir, "games.json"), "utf8")) as { round: number; opening: number; white: number; black: number; reason: string }[];
  const pgns = readFileSync(resolve(dir, "games.pgn"), "utf8").split(/\n\n(?=\[Event)/);
  const strength = JSON.parse(readFileSync(resolve(dir, "strength.json"), "utf8")) as { method: { plyCap: number } };
  const openings = new Map(
    (JSON.parse(readFileSync(resolve(here, "openings.json"), "utf8")) as { openings: { id: number; moves: string[] }[] }).openings.map((o) => [o.id, o.moves]),
  );
  const games = rows.map((row) => {
    const pgn = pgns[row.round - 1];
    const opening = openings.get(row.opening);
    if (!pgn || !pgn.includes(`[Round "${row.round}"]`)) throw new Error(`verify: games.pgn has no record for round ${row.round}`);
    if (!opening) throw new Error(`verify: openings.json has no opening ${row.opening}`);
    return { round: row.round, white: row.white, black: row.black, reason: row.reason, pgn: pgn.trim(), opening };
  });
  return { games, plyCap: strength.method.plyCap };
}

/** The bot's moves past the cutoff that were splits or merges though it had a standard move. */
async function cutoffBreaks(game: RunGame, cutoff: number): Promise<GameCheck["cutoffBreaks"]> {
  const record = await readRecord(game.pgn);
  const moves = recordMoves(game.pgn);
  const out: GameCheck["cutoffBreaks"] = [];
  try {
    for (let ply = 0; ply < record.moves.length; ply++) {
      const move = record.moves[ply]!;
      // The opening's moves are the run's, not a bot's.
      if (ply >= game.opening.length) {
        const view = record.explorer.view;
        const superposed = superposedSquareCount(view);
        if (superposed > cutoff && move.choice.type !== "standard" && view.legalMoves.some((m) => m.type === "standard")) {
          out.push({ ply, move: moves[ply]!, superposed });
        }
      }
      const applied = record.explorer.apply(move.choice, move.outcome ? { outcome: move.outcome } : undefined);
      if (!applied.success) throw new Error(`verify: round ${game.round}'s record doesn't replay at ply ${ply} (${applied.refusal ?? "refused"})`);
    }
  } finally {
    record.explorer.dispose();
  }
  return out;
}

/**
 * Replay `games` on fresh reference bots, `workers` at a time, each
 * measurement forced to its recorded outcome, and check each one's moves and
 * the cutoff (REFERENCE_BOT_POLICY.quantumCutoff unless `cutoff` names
 * another). Resolves with one check per game, in the order given.
 */
export async function verifyGames(
  games: readonly RunGame[],
  plyCap: number,
  options: { workers?: number; cutoff?: number; onGame?: (check: GameCheck) => void } = {},
): Promise<GameCheck[]> {
  const recorded = games.map((g) => recordMoves(g.pgn));
  const jobs: MatchJob[] = games.map((g, i) => {
    const forcedOutcomes: Record<number, QCForcedOutcome> = {};
    recorded[i]!.forEach((t, ply) => {
      const m = /\.(m[01])$/.exec(t);
      if (m) forcedOutcomes[ply] = m[1] as QCForcedOutcome;
    });
    return {
      white: `d${g.white}`,
      black: `d${g.black}`,
      options: { start: { startingFen: CLASSICAL_START_FEN, history: [...g.opening] }, maxPly: g.opening.length + plyCap, forcedOutcomes },
    };
  });
  const results = await playMatchesInParallel(jobs, { players: new URL("./players.ts", import.meta.url), workers: options.workers ?? 4 });
  const checks: GameCheck[] = [];
  for (let i = 0; i < games.length; i++) {
    const g = games[i]!;
    const want = recorded[i]!;
    const res = results[i]!;
    const got = res.played?.moveHistory.map((m) => m.moveString) ?? [];
    let differs: GameCheck["differs"] = null;
    const k = got.findIndex((m, j) => m !== want[j]);
    if (k >= 0 || got.length !== want.length) {
      const ply = k >= 0 ? k : Math.min(got.length, want.length);
      differs = { ply, replayed: got[ply] ?? null, recorded: want[ply] ?? null };
    }
    let breaks: GameCheck["cutoffBreaks"] = [];
    let error = res.error;
    try {
      breaks = await cutoffBreaks(g, options.cutoff ?? REFERENCE_BOT_POLICY.quantumCutoff);
    } catch (e) {
      error ??= (e as Error).message;
    }
    const check: GameCheck = { round: g.round, white: g.white, black: g.black, plies: want.length, differs, cutoffBreaks: breaks, ...(error ? { error } : {}) };
    options.onGame?.(check);
    checks.push(check);
  }
  return checks;
}

/** `n` games spread across the lengths of each pair of depths. */
export function sampleGames(games: readonly RunGame[], n: number): RunGame[] {
  const byPair = new Map<string, RunGame[]>();
  for (const g of games) {
    const key = [g.white, g.black].sort().join("v");
    (byPair.get(key) ?? byPair.set(key, []).get(key)!).push(g);
  }
  const per = Math.max(1, Math.ceil(n / byPair.size));
  const picked = new Set<RunGame>();
  for (const list of byPair.values()) {
    const sorted = [...list].sort((a, b) => recordMoves(a.pgn).length - recordMoves(b.pgn).length);
    for (let i = 0; i < per && i < sorted.length; i++) picked.add(sorted[per === 1 ? 0 : Math.floor((i * (sorted.length - 1)) / (per - 1))]!);
  }
  return [...picked].sort((a, b) => a.round - b.round).slice(0, n);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flag = (name: string): string | undefined => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const arg = process.argv[2]?.startsWith("--") ? undefined : process.argv[2];
  const dir = arg === undefined
    ? resolve(here, `runs/${REFERENCE_BOT_BUILD.build}`)
    : [resolve(arg), resolve(here, arg)].find((d) => existsSync(resolve(d, "games.json"))) ?? resolve(arg);
  const run = readRun(dir);
  const rounds = flag("rounds")?.split(",").map(Number);
  const sample = flag("sample");
  const games = rounds
    ? rounds.map((r) => run.games.find((g) => g.round === r) ?? (() => { throw new Error(`verify: the run has no round ${r}`); })())
    : sample ? sampleGames(run.games, Number(sample)) : run.games;
  const started = Date.now();
  let done = 0;
  const checks = await verifyGames(games, run.plyCap, {
    workers: flag("workers") === undefined ? 4 : Number(flag("workers")),
    onGame: (c) => {
      done++;
      if (c.differs || c.cutoffBreaks.length || c.error) {
        const what = [
          c.differs ? `ply ${c.differs.ply}: replayed ${c.differs.replayed ?? "(nothing)"}, recorded ${c.differs.recorded ?? "(nothing)"}` : "",
          ...c.cutoffBreaks.map((b) => `ply ${b.ply}: ${b.move} with ${b.superposed} squares superposed`),
          c.error ?? "",
        ].filter(Boolean).join("; ");
        console.log(`round ${c.round} (d${c.white} v d${c.black}): ${what}`);
      }
    },
  });
  const bad = checks.filter((c) => c.differs || c.cutoffBreaks.length || c.error).length;
  const plies = checks.reduce((a, c) => a + c.plies, 0);
  console.log(`${dir}: ${checks.length - bad} of ${checks.length} games replay move for move within the cutoff (${plies} plies, ${((Date.now() - started) / 1000).toFixed(1)} s, ${done} checked)`);
  process.exit(bad === 0 ? 0 : 1);
}
