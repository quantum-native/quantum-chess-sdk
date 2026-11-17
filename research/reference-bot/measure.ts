// Measure the reference bot's strength by depth: a round robin between the
// depths in REFERENCE_BOT_DEPTHS. Every pair of depths plays every opening
// in openings.json twice, once from each side, rated by Bradley-Terry with
// depth 1 fixed at 0, and 95% intervals from a bootstrap over the openings.
// Every game is kept as a PGN 1.0 record: the corpus the SDK ships.
//
//   npx tsx research/reference-bot/measure.ts \
//     [--openings 50] [--workers 3] [--ply-cap 300] [--depths 1,2,3,4] [--out <dir>]
//
// Writes <out>/games.pgn, <out>/games.json (one row per game),
// <out>/guard.json (every move the king guard or a certain capture chose,
// with the position before it) and <out>/strength.json. While it runs it
// appends each finished game to <out>/progress.jsonl, its record to
// <out>/progress.pgn and its guard moves to <out>/guard.jsonl. The record
// goes to disk as soon as the game ends, failed games too: the engine draws
// measurements without a seed, so a game that is lost cannot be played
// again, and a run killed before its end (2026-11-10, game 578's exception)
// kept only results. The bot's search is cut by depth, not time, so a
// loaded machine plays the same games, slower; it does slow everyone else's
// time-limited searches, so mind --workers when a ladder is running.
//
// The bot is deterministic: from one position two depths play the same game
// until a measurement, drawn by the engine, sends it elsewhere. One start
// would give the same few games over and over (the run of 2026-11-08 played
// one game 50 times for some pairs), so the openings are the unit of
// sampling: each pair's two games from an opening are scored together, and
// the bootstrap resamples openings with all their games. Each seat still
// gets its own engine seed.
//
// strength.json names what was run: SDK_SPEC (rules, record format,
// engine hash), the git revision and whether the SDK's sources had
// uncommitted changes, the bot's policy, and the Node version. table.ts
// refuses a run that doesn't match the SDK it is built from.
//
// The ratings need only the results, so they can be fitted again without
// playing a game:
//
//   npx tsx research/reference-bot/measure.ts --refit \
//     [--resamples 10000] [--out <dir>]
//
// reads <out>/games.json and <out>/strength.json, fits the table again and
// rewrites strength.json's "table" and the resample count in its method,
// leaving every other field as the run wrote it and adding a "refit" field
// that says when and with how many resamples.

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { playMatchesInParallel, type MatchJob, type MatchJobResult } from "../../src/parallel-matches";
import { REFERENCE_BOT_BUILD, REFERENCE_BOT_DEPTHS, REFERENCE_BOT_POLICY } from "../../src/reference-bot";
import { CLASSICAL_START_FEN as START_FEN, positionToString } from "../../src/core";

import { SDK_SPEC } from "../../src/spec";
import { bradleyTerry, eloFromPairs, pairCounts, type PlayedGame } from "../../src/research/stats";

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
const out = resolve(flag("out", new URL(`./runs/${REFERENCE_BOT_BUILD.build}`, import.meta.url).pathname));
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

// Endings that mean the match failed, not that a player lost or drew.
const FAILED = new Set(["illegal_move", "player_exception", "oom", "abort", "disconnect", "timeout"]);

/** Why a job's game is not a result, or null when it is one. */
function failure(r: MatchJobResult): string | null {
  if (r.error) return r.error;
  const p = r.played!;
  if (FAILED.has(p.reason)) return `ended by ${p.reason}${p.diagnostics ? `: ${JSON.stringify(p.diagnostics)}` : ""}`;
  if (p.diagnostics) return `diagnostics: ${JSON.stringify(p.diagnostics)}`;
  return null;
}

/** Git revision and whether the sources the run depends on have uncommitted changes. */
function revision(): { commit: string; dirty: boolean } {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = execFileSync("git", ["-C", here, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  for (const p of ["web-native/packages/qc-sdk/src", "web-native/package-lock.json"]) {
    if (git("ls-files", "--", p) === "") throw new Error(`measure: ${root}/${p} isn't tracked; the revision check is looking in the wrong place`);
  }
  const paths = ["web-native/packages/qc-core", "web-native/packages/qc-quantum", "web-native/packages/qc-sdk", "web-native/package-lock.json"];
  return { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain", "--", ...paths) !== "" };
}

// A game the cap stopped counts as a draw in the rating; the table says how many.
const scoreOf = (r: Row) => (r.result === "1-0" ? 1 : r.result === "0-1" ? 0 : 0.5);

function lcg(seed: number) {
  let x = seed >>> 0;
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

// One virtual draw per pair that played keeps every fit finite, the full
// sample's and each resample's alike, so no resample is dropped: dropping
// the ones where a depth won every game would cut the tail the interval
// needs. With 100 games a pair it moves a rating by well under an Elo.
// A resample draws openings with replacement and keeps all of each one's
// games: the games of one opening share it, so they are not independent.
// Across twenty seeds an interval's ends moved by up to 10 Elo at 1,000
// resamples and by under 3 at 10,000.
const PRIOR_DRAWS = 1;
const BOOTSTRAP = 10_000;
const BOOTSTRAP_SEED = 20261106;
const intervalText = (resamples: number) =>
  `95% percentile bootstrap over openings (all of an opening's games together), ${resamples} resamples, the same prior in each`;

/** Elo by depth, the first depth fixed at 0, with the bootstrap's 95% interval. */
function ratingTable(rows: Row[], depths: number[], openingIds: number[], resamples: number) {
  const scored: PlayedGame[] = rows
    .filter((r) => r.result !== "error")
    .map((r) => ({ white: `d${r.white}`, black: `d${r.black}`, score: scoreOf(r) }));
  const byOpening = new Map<number, PlayedGame[]>(openingIds.map((id) => [id, []]));
  for (const r of rows) {
    if (r.result !== "error") byOpening.get(r.opening)!.push({ white: `d${r.white}`, black: `d${r.black}`, score: scoreOf(r) });
  }
  const clusters = [...byOpening.values()];
  const anchor = `d${depths[0]}`;
  const elo = bradleyTerry(scored, { anchor, priorDraws: PRIOR_DRAWS });
  const rand = lcg(BOOTSTRAP_SEED);
  const samples = new Map<string, number[]>([...elo.keys()].map((k) => [k, []]));
  for (let b = 0; b < resamples; b++) {
    const resample = clusters.flatMap(() => clusters[Math.floor(rand() * clusters.length)]);
    for (const [k, v] of bradleyTerry(resample, { anchor, priorDraws: PRIOR_DRAWS })) samples.get(k)!.push(v);
  }
  const pct = (xs: number[], q: number) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))];
  };
  return depths.map((d) => {
    const key = `d${d}`;
    const mine = rows.filter((r) => r.result !== "error" && (r.white === d || r.black === d));
    return {
      depth: d,
      elo: Math.round(elo.get(key)! * 10) / 10,
      low: Math.round(pct(samples.get(key)!, 0.025) * 10) / 10,
      high: Math.round(pct(samples.get(key)!, 0.975) * 10) / 10,
      games: mine.length,
    };
  });
}

// --refit: the table again from the games a run recorded. Nothing is played
// and no other file in the run is touched.
if (process.argv.includes("--refit")) {
  const file = resolve(out, "strength.json");
  const s = JSON.parse(readFileSync(file, "utf8")) as {
    method: { gamesPerPair: number; interval: string; openings: { count: number; seed: number } };
    table: { depth: number }[];
    [field: string]: unknown;
  };
  const rows = JSON.parse(readFileSync(resolve(out, "games.json"), "utf8")) as Row[];
  const ranDepths = s.table.map((r) => r.depth);
  const ranOpenings = openingFile.openings.slice(0, s.method.openings.count);
  if (openingFile.seed !== s.method.openings.seed || ranOpenings.length !== s.method.openings.count) {
    throw new Error(`measure --refit: openings.json (seed ${openingFile.seed}, ${openingFile.openings.length} openings) is not the file ${file} was run from`);
  }
  const expected = (ranDepths.length * (ranDepths.length - 1) / 2) * s.method.gamesPerPair;
  if (rows.length !== expected) throw new Error(`measure --refit: ${rows.length} games in ${out}/games.json, ${expected} in the run`);
  const resamples = Number(flag("resamples", String(BOOTSTRAP)));
  const table = ratingTable(rows, ranDepths, ranOpenings.map((o) => o.id), resamples);
  const refit = {
    date: new Date().toISOString().slice(0, 10),
    resamples,
    fields: "table, method.interval",
    from: "games.json, no game played again",
  };
  writeFileSync(file, JSON.stringify({ ...s, method: { ...s.method, interval: intervalText(resamples) }, table, refit }, null, 2) + "\n");
  console.table(table);
  console.log(`refit ${file} with ${resamples} resamples`);
  process.exit(0);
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
          maxPly: plyCap,
          record: { headers: { Event: `aqaqaq-${REFERENCE_BOT_BUILD.build} depth round robin`, Round: String(round) } },
        },
        meta: { round, opening: opening.id, white, black, whiteSeed, blackSeed },
      });
    }
  }
}

const source = revision();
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
  // The history starts with the opening; moveMeta covers the moves played after it.
  const start = jobs[r.index].options!.start as { history: string[] };
  const from = start.history.length;
  const out: GuardRow[] = [];
  p.moveMeta.forEach((m, j) => {
    if (!m || (m.source !== "king_guard" && m.source !== "certain_capture")) return;
    const i = from + j;
    const record = p.moveHistory[i];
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

const anchor = `d${depths[0]}`;
const table = ratingTable(rows, depths, openings.map((o) => o.id), BOOTSTRAP);

const pairs = [];
for (let a = 0; a < depths.length; a++) {
  for (let b = a + 1; b < depths.length; b++) {
    const lo = depths[a];
    const hi = depths[b];
    const games = rows.filter((r) => r.result !== "error" && ((r.white === lo && r.black === hi) || (r.white === hi && r.black === lo)));
    const counts = { wins: 0, draws: 0, losses: 0 };
    const hiScore = (r: Row) => (r.white === hi ? scoreOf(r) : 1 - scoreOf(r));
    for (const r of games) {
      const x = hiScore(r);
      if (x === 0.5) counts.draws++;
      else if (x === 1) counts.wins++;
      else counts.losses++;
    }
    // The deeper side's score over each opening's two games, 0 to 2.
    const pairScores = openings
      .map((o) => games.filter((r) => r.opening === o.id))
      .filter((g) => g.length === 2)
      .map((g) => hiScore(g[0]) + hiScore(g[1]));
    const e = eloFromPairs(pairCounts(pairScores));
    // How many of the pair's games differ, move for move, outcomes included.
    const rounds = new Set(games.map((g) => g.round));
    const distinct = new Set(results.filter((r) => r.played && rounds.has(jobs[r.index].meta.round)).map((r) => r.played!.moveHistory.map((h) => h.moveString).join(" "))).size;
    pairs.push({ deeper: hi, shallower: lo, ...counts, openingPairs: pairScores.length, distinctGames: distinct, capped: games.filter((r) => r.result === "*").length, elo: Math.round(e.elo * 10) / 10, low: Math.round(e.eloLow * 10) / 10, high: Math.round(e.eloHigh * 10) / 10 });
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
    rating: `Bradley-Terry (Hunter's MM), ${anchor} fixed at 0, ${PRIOR_DRAWS} virtual draw per pair; a capped game counts as a draw`,
    interval: intervalText(BOOTSTRAP),
    pairs: "per pair of depths: Elo of the deeper from opening pairs (eloFromPairs, adjusted Wald)",
  },
  minutes: Math.round((Date.now() - started) / 6000) / 10,
  errors: rows.filter((r) => r.error).length,
  guardMoves: guard.length,
  reasons,
  table,
  pairs,
};
writeFileSync(resolve(out, "strength.json"), JSON.stringify(summary, null, 2) + "\n");
console.table(table);
console.table(pairs);
console.log(`errors ${summary.errors}, guard moves ${guard.length}, reasons ${JSON.stringify(reasons)}, ${summary.minutes} min`);
process.exit(0);
