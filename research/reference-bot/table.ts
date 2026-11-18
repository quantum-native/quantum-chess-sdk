// Write the rating paper's strength tables from a measured run, so no number in
// them is typed by hand: the rating by depth, and the match between each
// pair of depths that the ratings summarize.
//
//   npx tsx research/reference-bot/table.ts [runs/<build>]
//
// Reads <run>/strength.json (from measure.ts) and writes
// docs/papers/qc-rating/strength-table.tex, which the paper inputs, and
// src/reference-bot-strength.ts, which the SDK exports.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { REFERENCE_BOT_BUILD, REFERENCE_BOT_POLICY } from "../../src/reference-bot";
import { SDK_SPEC } from "../../src/spec";

interface Strength {
  build: typeof REFERENCE_BOT_BUILD;
  spec: Partial<typeof SDK_SPEC>;
  source: { commit: string; dirty: boolean };
  policy: typeof REFERENCE_BOT_POLICY;
  date: string;
  method: { gamesPerPair: number; plyCap: number; openings: { count: number; plies: number } };
  errors: number;
  reasons: Record<string, number>;
  table: { depth: number; elo: number; low: number; high: number; games: number }[];
  pairs: { deeper: number; shallower: number; wins: number; draws: number; losses: number; elo: number; low: number; high: number }[];
  /** Set when measure.ts --refit fitted the table again from the run's games. */
  refit?: { date: string; resamples: number };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const here = dirname(fileURLToPath(import.meta.url));
const run = resolve(here, process.argv[2] ?? `runs/${REFERENCE_BOT_BUILD.build}`);
const s = JSON.parse(readFileSync(resolve(run, "strength.json"), "utf8")) as Strength;
if (!same(s.build, REFERENCE_BOT_BUILD)) throw new Error(`${run} measured build ${JSON.stringify(s.build)}, not the pinned ${JSON.stringify(REFERENCE_BOT_BUILD)}`);
// SDK_SPEC has gained fields since the run. The run has to agree on every
// field it recorded: the rules, the record format and the engine's hash.
const specNow: Record<string, unknown> = { ...SDK_SPEC };
const specAgrees = Object.keys(s.spec).length > 0 && Object.entries(s.spec).every(([k, v]) => specNow[k] === v);
if (!specAgrees) throw new Error(`${run} ran on ${JSON.stringify(s.spec)}, not this SDK's ${JSON.stringify(SDK_SPEC)}`);
if (!same(s.policy, REFERENCE_BOT_POLICY)) throw new Error(`${run} ran the policy ${JSON.stringify(s.policy)}, not this SDK's ${JSON.stringify(REFERENCE_BOT_POLICY)}`);
if (!s.source || s.source.dirty) throw new Error(`${run} ran on sources with uncommitted changes, so no commit reproduces it`);
if (s.errors > 0) throw new Error(`${run} has ${s.errors} games that errored; the table needs a clean run`);
for (const r of s.table) {
  for (const k of ["elo", "low", "high"] as const) {
    if (!Number.isFinite(r[k])) throw new Error(`${run}: depth ${r.depth} has ${k} ${r[k]}; the table needs finite ratings`);
  }
}
if (!s.pairs?.length) throw new Error(`${run} has no match results by pair of depths`);
for (const p of s.pairs) {
  const match = `${run}: depth ${p.deeper} against depth ${p.shallower}`;
  for (const k of ["elo", "low", "high"] as const) {
    if (!Number.isFinite(p[k])) throw new Error(`${match} has ${k} ${p[k]}; the table needs finite differences`);
  }
  const played = p.wins + p.draws + p.losses;
  if (played !== s.method.gamesPerPair) throw new Error(`${match} has ${played} games, not the ${s.method.gamesPerPair} the caption states`);
}

// To the nearest Elo, a half going away from zero: -52.5 is -53 as 52.5 is
// 53. Math.round alone sends every half up, so it printed -52.5 as -52.
const fmt = (x: number) => {
  const n = Math.sign(x) * Math.round(Math.abs(x));
  return n < 0 ? `$-${-n}$` : `${Math.abs(n)}`;
};
// The first depth is the anchor: its rating is 0 by definition, not measured.
const rows = s.table.map((r, i) =>
  `${r.depth} & ${fmt(r.elo)} & ${i === 0 ? "fixed" : `${fmt(r.low)} to ${fmt(r.high)}`} \\\\`);
const games = s.table.reduce((a, r) => a + r.games, 0) / 2;
if (!s.reasons) throw new Error(`${run} has no count of how its games ended`);
// measure.ts passes plyCap as the runner's maxPly, which counts the plies
// played after the opening it replays: a capped game is opening + cap long.
const capped = s.reasons.max_ply ?? 0;
const cap = `the cap of ${s.method.plyCap} plies after the opening`;
const cappedText = capped === 0
  ? `No game reached ${cap}.`
  : capped === 1
    ? `One game reached ${cap} and counts as a draw.`
    : `Of these games, ${capped} reached ${cap} and count as draws.`;

// Each match from the deeper side. Its Elo and interval are measure.ts's:
// eloFromPairs over the openings, each opening's two games scored together.
const pairRows = s.pairs.map((p) => {
  const score = (100 * (p.wins + p.draws / 2)) / (p.wins + p.draws + p.losses);
  return `${p.deeper} & ${p.shallower} & ${p.wins} & ${p.draws} & ${p.losses} & ${score.toFixed(1)}\\% & ${fmt(p.elo)} & ${fmt(p.low)} to ${fmt(p.high)} \\\\`;
});
const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const pairCount = WORDS[s.pairs.length] ?? String(s.pairs.length);

const from = `${run.slice(run.indexOf("research/"))}/strength.json (${s.date}, commit ${s.source.commit}${s.refit ? `; ratings refit ${s.refit.date} with ${s.refit.resamples} resamples` : ""})`;
const tex = `% Generated by web-native/research/reference-bot/table.ts from
% ${from}. Do not edit by hand.
\\begin{table}[ht]
\\centering
\\caption{Reference bot \\mv{${s.build.build}}: Elo by search depth from the round robin's ${games} games, depth ${s.table[0].depth} at 0, with percentile bootstrap intervals over openings. ${cappedText}}\\label{tab:strength}
\\small
\\begin{tabular}{@{}rrr@{}}
\\toprule
Depth & Elo & 95\\% interval \\\\
\\midrule
${rows.join("\n")}
\\bottomrule
\\end{tabular}
\\end{table}

\\begin{table}[ht]
\\centering
\\caption{The ${pairCount} matches of the round robin, ${s.method.gamesPerPair} games each: the deeper side's wins, draws and losses, its score, and the Elo difference that score gives with its 95\\% interval, both from \\mv{eloFromPairs} with each opening's two games as one pair.}\\label{tab:h2h}
\\small
\\begin{tabular}{@{}rrrrrrrr@{}}
\\toprule
Deeper & Shallower & Wins & Draws & Losses & Score & Elo & 95\\% interval \\\\
\\midrule
${pairRows.join("\n")}
\\bottomrule
\\end{tabular}
\\end{table}
`;
// The paper's folder is beside this script in the monorepo only. The SDK's
// public repository carries the script without it, and there the table is skipped.
const outPath = resolve(here, "../../../../../docs/papers/qc-rating/strength-table.tex");
if (existsSync(dirname(outPath))) {
  writeFileSync(outPath, tex);
  console.log(`wrote ${outPath}`);
} else {
  console.log("no paper folder beside this copy, so strength-table.tex is not written");
}

const row = (r: Strength["table"][number]) =>
  `    Object.freeze({ depth: ${r.depth}, elo: ${r.elo}, low: ${r.low}, high: ${r.high}, games: ${r.games} }),`;
const pair = (p: Strength["pairs"][number]) =>
  `    Object.freeze({ deeper: ${p.deeper}, shallower: ${p.shallower}, wins: ${p.wins}, draws: ${p.draws}, losses: ${p.losses}, elo: ${p.elo}, low: ${p.low}, high: ${p.high} }),`;
const ts = `// Generated by research/reference-bot/table.ts from
// ${from}. Do not edit by hand.

/**
 * The reference bot's measured strength: Elo by search depth, the first
 * depth fixed at 0, with 95% bootstrap intervals over openings. The SDK
 * paper's strength section gives the method. Each depth
 * played every other depth from ${s.method.openings.count} openings, each from both sides.
 */
export const REFERENCE_BOT_STRENGTH = Object.freeze({
  /** The build measured; REFERENCE_BOT_BUILD.build names the one shipped. */
  build: "${s.build.build}",
  games: ${games},
  openings: ${s.method.openings.count},
  plyCap: ${s.method.plyCap},
  /** Games stopped at the ply cap, rated as draws. */
  capped: ${capped},
  rows: Object.freeze([
${s.table.map(row).join("\n")}
  ]),
  /**
   * The match behind the ratings for each pair of depths, from the deeper
   * side: its wins, draws and losses over ${s.method.gamesPerPair} games, and the Elo difference
   * its score gives with a 95% interval over opening pairs (eloFromPairs).
   * The ratings fit all of these with one number per depth, so a match can
   * differ from the difference of its two depths' ratings.
   */
  pairs: Object.freeze([
${s.pairs.map(pair).join("\n")}
  ]),
});
`;
const tsPath = resolve(here, "../../src/reference-bot-strength.ts");
writeFileSync(tsPath, ts);
console.log(`wrote ${tsPath}`);
