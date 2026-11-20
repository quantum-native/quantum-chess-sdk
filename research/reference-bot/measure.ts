// Measure the reference bot's strength by depth: a round robin between the
// depths in REFERENCE_BOT_DEPTHS. Every pair of depths plays every opening
// in openings.json twice, once from each side, and each pair's match is
// scored over its opening pairs with eloFromMatches.
// Every game is kept as a PGN 1.0 record: the corpus the SDK ships.
//
//   npx tsx research/reference-bot/measure.ts \
//     [--openings 50] [--workers 3] [--ply-cap 300] [--depths 1,2,3,4] [--out <dir>]
//
// <out> is runs/<build>-<commit> by default: the build, then the first 8
// characters of the commit the run plays from, with -dirty when its inputs
// have uncommitted changes. runs/<build> is the published run, so a run
// writes there only when --out names it. measure.ts refuses to start in a
// folder that already holds any file it writes, rather than truncate it.
//
// Writes <out>/games.pgn, <out>/games.json (one row per game),
// <out>/guard.json (every move the king guard or a certain capture chose,
// with the position before it) and <out>/strength.json. While it runs it
// appends each finished game to <out>/progress.jsonl, its record to
// <out>/progress.pgn and its guard moves to <out>/guard.jsonl. The record
// goes to disk as soon as the game ends, failed games too: the engine draws
// measurements without a seed, so a game that is lost cannot be played
// again, and a run killed before its end would otherwise keep only results. The bot's search is cut by depth, not time, so a
// loaded machine plays the same games, slower; it does slow everyone else's
// time-limited searches, so mind --workers when a ladder is running.
//
// The bot is deterministic: from one position two depths play the same game
// until a measurement, drawn by the engine, sends it elsewhere. One start
// would give the same few games over and over (some pairs would play one
// game 50 times), so the openings are the unit of
// sampling: each pair's two games from an opening are scored together as one
// pair. Each seat still gets its own engine seed.
//
// strength.json names what was run: SDK_SPEC (rules, record format,
// engine hash), the git revision and whether the SDK's sources had
// uncommitted changes, the bot's policy, and the Node version. The script
// runs in the monorepo and in the public SDK repository, which vendors this
// package at its root; the revision is that repository's HEAD. table.ts
// refuses a run that doesn't match the SDK it is built from.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { playMatchesInParallel, type MatchJob, type MatchJobResult } from "../../src/parallel-matches";
import { REFERENCE_BOT_BUILD, REFERENCE_BOT_DEPTHS, REFERENCE_BOT_POLICY } from "../../src/reference-bot";
import { CLASSICAL_START_FEN as START_FEN, positionPly, positionToString } from "../../src/core";

import { SDK_SPEC } from "../../src/spec";
import { eloFromMatches } from "../../src/research/stats";
import type { QCGameResult } from "../../src/types";

function flag(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const openingFile = JSON.parse(readFileSync(new URL("./openings.json", import.meta.url), "utf8")) as {
  seed: number;
  plies: number;
  openings: { id: number; moves: string[] }[];
};
const openings = openingFile.openings.slice(0, Number(flag("openings", String(openingFile.openings.length))));
const workers = Number(flag("workers", "3"));
const plyCap = Number(flag("ply-cap", "300"));
const depths = flag("depths", REFERENCE_BOT_DEPTHS.join(",")).split(",").map(Number);

interface Row {
  round: number;
  opening: number;
  white: number;
  black: number;
  whiteSeed: number;
  blackSeed: number;
  result: string;
  reason: string;
  plies: number;
  error?: string;
}

/** A move the bot's king guard chose, or a certain king capture it played without searching. */
interface GuardRow {
  round: number;
  opening: number;
  ply: number;
  side: "white" | "black";
  depth: number;
  seed: number;
  source: string;
  reason?: string;
  /** King-capture chance of the move played. */
  kingRisk?: number;
  /** For king_guard: the king-capture chance of the move the search picked. */
  engineKingRisk?: number;
  /** The move played. */
  move: string;
  /** The position before it: the start and every move up to it, outcomes included. */
  position: string;
}

// Endings that mean the match failed, not that a player lost or drew. Typed
// by the result's reasons, so a reason the SDK drops is a compile error here.
const FAILED = new Set<QCGameResult["reason"]>(["illegal_move", "player_exception", "abort", "timeout"]);

/** Why a job's game is not a result, or null when it is one. */
function failure(r: MatchJobResult): string | null {
  if (r.error) return r.error;
  const p = r.played!;
  if (FAILED.has(p.reason)) return `ended by ${p.reason}${p.diagnostics ? `: ${JSON.stringify(p.diagnostics)}` : ""}`;
  if (p.diagnostics) return `diagnostics: ${JSON.stringify(p.diagnostics)}`;
  return null;
}

const here = dirname(fileURLToPath(import.meta.url));

// The repositories this script runs in, as paths from the SDK package's
// folder, two levels above this script. The monorepo has the package at
// web-native/packages/qc-sdk beside qc-core and qc-quantum, with the lockfile
// in web-native/. The public SDK repository is the package: it vendors
// qc-core and qc-quantum under src/ and keeps its lockfile at its root.
// A layout matches when git tracks every one of its `tracked` paths; its
// `inputs` are what a run plays from, so a change there makes the run dirty.
const LAYOUTS = [
  {
    name: "monorepo",
    tracked: ["src", "../qc-core/src", "../qc-quantum/src", "../../package-lock.json"],
    inputs: ["../qc-core", "../qc-quantum", ".", "../../package-lock.json"],
  },
  {
    name: "public SDK repository",
    tracked: ["src/core", "src/quantum", "package-lock.json"],
    inputs: ["src", "ai", "reference", "research", "package.json", "package-lock.json"],
  },
];
// Runs are outputs, not inputs: an earlier run's folder doesn't make the next run dirty.
const RUNS = "research/reference-bot/runs";

/** The repository's HEAD commit and whether the inputs the run plays from have uncommitted changes. */
function revision(): { commit: string; dirty: boolean } {
  const pkg = resolve(here, "../..");
  const root = execFileSync("git", ["-C", here, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 }).trim();
  /** A path from the package's folder as git names it from the repository's root, or null when it is outside the repository. */
  const fromRoot = (p: string): string | null => {
    const r = relative(root, resolve(pkg, p));
    return r.startsWith("..") || isAbsolute(r) ? null : r || ".";
  };
  const tracked = (p: string) => {
    const r = fromRoot(p);
    return r !== null && git("ls-files", "--", r) !== "";
  };
  const matched = LAYOUTS.filter((l) => l.tracked.every(tracked));
  if (matched.length !== 1) {
    const known = LAYOUTS.map((l) => `${l.name} (${l.tracked.join(", ")})`).join("; ");
    throw new Error(`measure: ${pkg} in the repository ${root} matches ${matched.length} of the known layouts, by the paths each tracks from the package's folder: ${known}. The revision check is looking in the wrong place`);
  }
  const paths = matched[0].inputs.map((p) => fromRoot(p)!);
  const dirty = git("status", "--porcelain", "--", ...paths, `:(exclude)${fromRoot(RUNS)}`) !== "";
  return { commit: git("rev-parse", "HEAD"), dirty };
}

const jobs: (MatchJob & { meta: Omit<Row, "result" | "reason" | "plies"> })[] = [];
for (let a = 0; a < depths.length; a++) {
  for (let b = a + 1; b < depths.length; b++) {
    for (const opening of openings) for (let side = 0; side < 2; side++) {
      const round = jobs.length + 1;
      const [white, black] = side === 0 ? [depths[a], depths[b]] : [depths[b], depths[a]];
      // Seeds 1.. by game: the seat's engine makes its own choices afresh each game.
      const whiteSeed = 2 * round - 1;
      const blackSeed = 2 * round;
      jobs.push({
        white: `d${white}:s${whiteSeed}`,
        black: `d${black}:s${blackSeed}`,
        options: {
          start: { startingFen: START_FEN, history: opening.moves },
          // The cap counts the plies played after the opening.
          maxPly: positionPly({ startingFen: START_FEN, history: opening.moves }) + plyCap,
          record: { headers: { Event: `aqaqaq-${REFERENCE_BOT_BUILD.build} depth round robin`, Round: String(round) } },
        },
        meta: { round, opening: opening.id, white, black, whiteSeed, blackSeed },
      });
    }
  }
}

const source = revision();
console.log(`source: commit ${source.commit}${source.dirty ? ", inputs dirty" : ", inputs clean"}`);
const outFlag = flag("out", "");
const out = outFlag
  ? resolve(outFlag)
  : resolve(here, `runs/${REFERENCE_BOT_BUILD.build}-${source.commit.slice(0, 8)}${source.dirty ? "-dirty" : ""}`);
const OUTPUTS = ["strength.json", "games.json", "games.pgn", "guard.json", "progress.jsonl", "progress.pgn", "guard.jsonl"];
const held = OUTPUTS.filter((f) => existsSync(resolve(out, f)));
if (held.length > 0) throw new Error(`measure: ${out} already holds ${held.join(", ")}; pass --out a new folder, or move that run away first`);
mkdirSync(out, { recursive: true });
for (const f of ["progress.jsonl", "progress.pgn", "guard.jsonl"]) writeFileSync(resolve(out, f), "");
console.log(`${jobs.length} games from ${openings.length} openings, ${workers} workers, depths ${depths.join(" ")}, cap ${plyCap} plies -> ${out}`);
if (source.dirty) console.warn("the SDK's sources have uncommitted changes: table.ts will refuse this run");
const started = Date.now();
let done = 0;

function toRow(r: MatchJobResult): Row {
  const meta = jobs[r.index].meta;
  const failed = failure(r);
  const p = r.played;
  return {
    ...meta,
    result: failed || !p ? "error" : p.reason === "max_ply" ? "*" : p.result === "white_win" ? "1-0" : p.result === "black_win" ? "0-1" : "1/2-1/2",
    reason: p?.reason ?? "error",
    plies: p?.totalPly ?? 0,
    ...(failed ? { error: failed } : {}),
  };
}

function guardRows(r: MatchJobResult): GuardRow[] {
  const p = r.played;
  if (!p) return [];
  const meta = jobs[r.index].meta;
  // The history starts with the opening; the moves the match played carry their player's meta.
  const out: GuardRow[] = [];
  p.moveHistory.forEach((record, i) => {
    const m = record.meta;
    if (!m || (m.source !== "king_guard" && m.source !== "certain_capture")) return;
    const side = i % 2 === 0 ? "white" : "black";
    const before = p.moveHistory.slice(0, i).map((h) => h.moveString);
    out.push({
      round: meta.round,
      opening: meta.opening,
      ply: i,
      side,
      depth: side === "white" ? meta.white : meta.black,
      seed: side === "white" ? meta.whiteSeed : meta.blackSeed,
      source: m.source,
      ...(m.reason ? { reason: m.reason } : {}),
      ...(m.kingRisk !== undefined ? { kingRisk: m.kingRisk } : {}),
      ...(m.engineKingRisk !== undefined ? { engineKingRisk: m.engineKingRisk } : {}),
      move: record.moveString,
      position: positionToString({ startingFen: START_FEN, history: before }),
    });
  });
  return out;
}

const results = await playMatchesInParallel(jobs, {
  players: new URL("./players.ts", import.meta.url),
  workers,
  onResult: (r) => {
    done++;
    const row = toRow(r);
    appendFileSync(resolve(out, "progress.jsonl"), JSON.stringify(row) + "\n");
    if (r.played) appendFileSync(resolve(out, "progress.pgn"), r.played.pgn.trim() + "\n\n");
    for (const g of guardRows(r)) appendFileSync(resolve(out, "guard.jsonl"), JSON.stringify(g) + "\n");
    if (done % 25 === 0 || row.error) {
      const mins = ((Date.now() - started) / 60_000).toFixed(1);
      console.log(`${done}/${jobs.length} after ${mins} min${row.error ? `; game ${r.index + 1}: ${row.error}` : ""}`);
    }
  },
});

const rows: Row[] = results.map(toRow);
const guard = results.flatMap(guardRows);
writeFileSync(resolve(out, "games.json"), JSON.stringify(rows, null, 0).replace(/\},\{/g, "},\n{") + "\n");
writeFileSync(resolve(out, "guard.json"), JSON.stringify(guard, null, 0).replace(/\},\{/g, "},\n{") + "\n");
writeFileSync(resolve(out, "games.pgn"), results.filter((r) => r.played).map((r) => r.played!.pgn.trim()).join("\n\n") + "\n");

const pairs = [];
for (let a = 0; a < depths.length; a++) {
  for (let b = a + 1; b < depths.length; b++) {
    const lo = depths[a];
    const hi = depths[b];
    const games = rows.filter((r) => r.result !== "error" && ((r.white === lo && r.black === hi) || (r.white === hi && r.black === lo)));
    // The deeper side's games and its score over each opening's two games.
    const rounds = new Set(games.map((g) => g.round));
    const played = results.filter((r) => r.played && rounds.has(jobs[r.index].meta.round)).map((r) => r.played!);
    const { counts, paired } = eloFromMatches(played, `d${hi}`);
    const e = paired!;
    // How many of the pair's games differ, move for move, outcomes included.
    const distinct = new Set(played.map((p) => p.moveHistory.map((h) => h.moveString).join(" "))).size;
    pairs.push({ deeper: hi, shallower: lo, ...counts, openingPairs: e.games / 2, distinctGames: distinct, capped: games.filter((r) => r.result === "*").length, elo: Math.round(e.elo * 10) / 10, low: Math.round(e.eloLow * 10) / 10, high: Math.round(e.eloHigh * 10) / 10 });
  }
}

const reasons: Record<string, number> = {};
for (const r of rows) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;

const summary = {
  build: REFERENCE_BOT_BUILD,
  spec: SDK_SPEC,
  source,
  policy: REFERENCE_BOT_POLICY,
  node: process.version,
  workers,
  date: new Date().toISOString().slice(0, 10),
  method: {
    gamesPerPair: 2 * openings.length,
    openings: { file: "openings.json", count: openings.length, seed: openingFile.seed, plies: openingFile.plies },
    plyCap,
    colours: "each opening once from each side",
    seeds: "each seat its own engine seed, by game",
    measurements: "drawn by the engine",
    pairs: "per pair of depths: Elo of the deeper from opening pairs (eloFromMatches, paired: eloFromPairs, adjusted Wald); a capped game counts as a draw",
  },
  minutes: Math.round((Date.now() - started) / 6000) / 10,
  errors: rows.filter((r) => r.error).length,
  guardMoves: guard.length,
  reasons,
  pairs,
};
writeFileSync(resolve(out, "strength.json"), JSON.stringify(summary, null, 2) + "\n");
console.table(pairs);
console.log(`errors ${summary.errors}, guard moves ${guard.length}, reasons ${JSON.stringify(reasons)}, ${summary.minutes} min`);
process.exit(0);
