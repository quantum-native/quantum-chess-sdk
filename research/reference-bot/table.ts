// Write the rating paper's strength table from a measured run, so no number in
// it is typed by hand: the match between each pair of depths.
//
//   npx tsx research/reference-bot/table.ts [<run folder>]
//
// A relative run folder is read from the working directory, or else from
// beside this script (so runs/<build> works from anywhere); with none, it is
// runs/<build> beside this script. Reads <run>/strength.json (from measure.ts) and writes
// docs/papers/qc-rating/strength-table.tex, which the paper inputs. The SDK's
// public repository carries this script without the paper's folder, and there
// it prints the table's rows as plain text, to compare with the paper.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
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
  pairs: { deeper: number; shallower: number; wins: number; draws: number; losses: number; elo: number; low: number; high: number }[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const here = dirname(fileURLToPath(import.meta.url));
const arg = process.argv[2];
const run = arg === undefined
  ? resolve(here, `runs/${REFERENCE_BOT_BUILD.build}`)
  : [resolve(arg), resolve(here, arg)].find((d) => existsSync(resolve(d, "strength.json"))) ?? resolve(arg);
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
// `|| 0` turns -0 into 0, so a difference that rounds to zero prints as 0.
const nearest = (x: number) => Math.sign(x) * Math.round(Math.abs(x)) || 0;
const fmt = (x: number) => {
  const n = nearest(x);
  return n < 0 ? `$-${-n}$` : `${n}`;
};
const games = s.pairs.reduce((a, p) => a + p.wins + p.draws + p.losses, 0);
if (!s.reasons) throw new Error(`${run} has no count of how its games ended`);
// measure.ts passes the opening's ply plus plyCap as the runner's maxPly, so
// the cap counts the plies played after the opening: a capped game is
// opening + cap long.
const capped = s.reasons.max_ply ?? 0;
const cap = `the cap of ${s.method.plyCap} plies after the opening`;
const cappedText = capped === 0
  ? `No game reached ${cap}.`
  : capped === 1
    ? `One game reached ${cap} and counts as a draw.`
    : `Of these games, ${capped} reached ${cap} and count as draws.`;

// Each match from the deeper side. Its Elo and interval are measure.ts's:
// eloFromPairs over the openings, each opening's two games scored together.
const score = (p: Strength["pairs"][number]) => ((100 * (p.wins + p.draws / 2)) / (p.wins + p.draws + p.losses)).toFixed(1);
const pairRows = s.pairs.map((p) =>
  `${p.deeper} & ${p.shallower} & ${p.wins} & ${p.draws} & ${p.losses} & ${score(p)}\\% & ${fmt(p.elo)} & ${fmt(p.low)} to ${fmt(p.high)} \\\\`);
const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const pairCount = WORDS[s.pairs.length] ?? String(s.pairs.length);

// The run as a path from the package root, or in full when it lies outside.
const fromPkg = relative(resolve(here, "../.."), run);
const shown = fromPkg.startsWith("..") || isAbsolute(fromPkg) ? run : fromPkg;
const matchesText = s.pairs.length === 1
  ? `the one match of the round robin, ${games} games`
  : `the ${pairCount} matches of the round robin, ${s.method.gamesPerPair} games each and ${games} in all`;
const from = `${shown}/strength.json (${s.date}, commit ${s.source.commit})`;
const tex = `% Generated by web-native/research/reference-bot/table.ts from
% ${from}. Do not edit by hand.
\\begin{table}[ht]
\\centering
\\caption{Reference bot \\mv{${s.build.build}}: ${matchesText}. For the deeper side, its wins, draws and losses, its score, and the Elo difference that score gives with its 95\\% interval, both from \\mv{eloFromPairs} with each opening's two games as one pair. ${cappedText}}\\label{tab:h2h}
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
/** The .tex table's rows as plain text: the same columns, right-aligned as the paper sets them. */
function plainTable(): string {
  const head = ["Deeper", "Shallower", "Wins", "Draws", "Losses", "Score", "Elo", "95% interval"];
  const body = s.pairs.map((p) => [p.deeper, p.shallower, p.wins, p.draws, p.losses, `${score(p)}%`, nearest(p.elo), `${nearest(p.low)} to ${nearest(p.high)}`].map(String));
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((c, i) => c.padStart(widths[i])).join("  ");
  return [
    `Reference bot ${s.build.build}: ${matchesText}.`,
    `For the deeper side, its wins, draws, losses, score, and the Elo difference with its 95% interval (eloFromPairs, each opening's two games as one pair).`,
    cappedText,
    `From ${from}.`,
    "",
    line(head),
    ...body.map(line),
  ].join("\n");
}

// The paper's folder is beside this script in the monorepo only. The SDK's
// public repository carries the script without it, and there the table goes to stdout.
const outPath = resolve(here, "../../../../../docs/papers/qc-rating/strength-table.tex");
if (existsSync(dirname(outPath))) {
  writeFileSync(outPath, tex);
  console.log(`wrote ${outPath}`);
} else {
  console.log(plainTable());
}
