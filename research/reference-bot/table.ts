// Write the rating paper's strength table and the numbers its prose quotes
// from a measured run, so no number in either is typed by hand: the match
// between each pair of depths.
//
//   npx tsx research/reference-bot/table.ts [<run folder>]
//
// A relative run folder is read from the working directory, or else from
// beside this script (so runs/<build> works from anywhere); with none, it is
// runs/<build> beside this script. Reads <run>/strength.json, games.json and
// games.pgn (from measure.ts). Every pair's counts, Elo and interval are
// computed again from the games with eloFromMatches, and any difference from
// strength.json stops the script. It also fits one Elo per depth to the
// matches (fit.ts), from the games' scores and their pairs' errors. Writes
// docs/papers/qc-rating/strength-table.tex and strength-macros.tex, which the
// paper inputs. The SDK's public repository
// carries this script without the paper's folder, and there it prints the
// table's rows and the fit as plain text, to compare with the paper.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { REFERENCE_BOT_BUILD, REFERENCE_BOT_POLICY } from "../../src/reference-bot";
import { fitDepths } from "./fit";
import { eloFromRecordedMatches, type RecordedMatch } from "../../src/research/stats";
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

/** A row of games.json. */
interface GameRow {
  round: number;
  white: number;
  black: number;
  result: string;
  reason: string;
}

/** What table.ts writes from a run. */
export interface StrengthFiles {
  /** strength-table.tex. */
  table: string;
  /** strength-macros.tex: the numbers the paper's prose quotes. */
  macros: string;
  /** The table as plain text. */
  plain: string;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const here = dirname(fileURLToPath(import.meta.url));

/** The paper's folder, beside this script in the monorepo only. */
export const PAPER_DIR = resolve(here, "../../../../../docs/papers/qc-rating");

const PGN_RESULT: Record<string, RecordedMatch["result"]> = { "1-0": "white_win", "0-1": "black_win", "1/2-1/2": "draw", "*": null };

/** A pair's numbers from its games: strength.json's, and its score per game with that score's standard error from the opening pairs. */
export type RecomputedPair = Strength["pairs"][number] & { score: number; scoreError: number };

/**
 * Each pair's counts, Elo and interval from the run's games, as measure.ts
 * computes them: eloFromMatches for the deeper side over the pair's games.
 * Throws when a game's row and its record disagree.
 */
export function recomputePairs(run: string, s: Pick<Strength, "pairs" | "method">): RecomputedPair[] {
  const rows = JSON.parse(readFileSync(resolve(run, "games.json"), "utf8")) as GameRow[];
  const pgns = readFileSync(resolve(run, "games.pgn"), "utf8").trim().split(/\n\n(?=\[Event)/);
  if (pgns.length !== rows.length) throw new Error(`${run}: games.pgn holds ${pgns.length} records for ${rows.length} rows of games.json`);
  const matches = rows.map((row, i) => {
    const pgn = pgns[i]!.trim();
    const tag = (name: string) => new RegExp(`^\\[${name} "([^"]*)"\\]$`, "m").exec(pgn)?.[1];
    if (tag("Round") !== String(row.round) || tag("White") !== `d${row.white}` || tag("Black") !== `d${row.black}` || tag("Result") !== row.result) {
      throw new Error(`${run}: round ${row.round}'s record doesn't match its row in games.json`);
    }
    const result = PGN_RESULT[row.result];
    if (result === undefined) throw new Error(`${run}: round ${row.round} has the result ${row.result}`);
    return { row, match: { pgn, result, reason: row.reason, openingPlies: s.method.openings.plies } };
  });
  return s.pairs.map((p) => {
    const games = matches.filter(({ row }) => (row.white === p.deeper && row.black === p.shallower) || (row.white === p.shallower && row.black === p.deeper));
    const { counts, paired } = eloFromRecordedMatches(games.map((g) => g.match), `d${p.deeper}`);
    if (!paired) throw new Error(`${run}: depth ${p.deeper} against depth ${p.shallower} has no opening pairs`);
    return { deeper: p.deeper, shallower: p.shallower, ...counts, elo: paired.elo, low: paired.eloLow, high: paired.eloHigh, score: paired.score, scoreError: paired.scoreError };
  });
}

/** The run folder table.ts reads: `arg` from the working directory or beside this script, else runs/<build>. */
export function runFolder(arg: string | undefined): string {
  return arg === undefined
    ? resolve(here, `runs/${REFERENCE_BOT_BUILD.build}`)
    : [resolve(arg), resolve(here, arg)].find((d) => existsSync(resolve(d, "strength.json"))) ?? resolve(arg);
}

/** Check a run and write the paper's files from it. Throws on a run the paper can't use. */
export function strengthFiles(run: string): StrengthFiles {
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
  // strength.json's numbers are measure.ts's; the games must give them again.
  const again = recomputePairs(run, s);
  for (const [i, p] of s.pairs.entries()) {
    const q = again[i]!;
    for (const k of ["wins", "draws", "losses", "elo", "low", "high"] as const) {
      if (p[k] !== q[k]) throw new Error(`${run}: depth ${p.deeper} against depth ${p.shallower} has ${k} ${p[k]} in strength.json, but its games give ${q[k]}`);
    }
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
    ? `the one head-to-head of the round robin, ${games} games`
    : `the ${pairCount} head-to-heads of the round robin, ${s.method.gamesPerPair} games each and ${games} in all`;
  const from = `${shown}/strength.json (${s.date}, commit ${s.source.commit})`;
  const tex = `% Generated by the SDK's research/reference-bot/table.ts from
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
  // The numbers the prose quotes, each as the table prints it. A depth is
  // named in words, since a macro's name is letters only: \eloThreeOverTwo
  // is depth 3's Elo against depth 2, with \eloThreeOverTwoLow and
  // \eloThreeOverTwoHigh its interval.
  const NAMES = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
  const name = (d: number) => {
    const n = NAMES[d];
    if (!n) throw new Error(`${run}: depth ${d} has no macro name`);
    return n;
  };
  const macro = (cmd: string, value: string) => `\\newcommand{\\${cmd}}{${value}}`;
  const signed = (x: number) => {
    const n = nearest(x);
    return n < 0 ? `\\ensuremath{-${-n}}` : `${n}`;
  };
  // One Elo per depth fitted to the matches, the shallowest at 0 (fit.ts),
  // from the games' scores and their pairs' errors, not the rounded table.
  const anchor = Math.min(...again.map((p) => p.shallower));
  const fit = fitDepths(again.map((p) => ({ deeper: p.deeper, shallower: p.shallower, games: p.wins + p.draws + p.losses, score: p.score, scoreError: p.scoreError })), anchor);
  const fitMacros = [
    ...[...fit.elo].flatMap(([d, { elo, se }]) => [macro(`fitDepth${name(d)}`, signed(elo)), macro(`fitDepth${name(d)}SE`, signed(se))]),
    macro("fitAnchor", String(anchor)),
    macro("fitChiSq", fit.chiSquared.toFixed(1)),
    macro("fitDf", String(fit.df)),
    macro("fitP", fit.p.toFixed(2)),
  ];
  const macros = `% Generated by the SDK's research/reference-bot/table.ts from
% ${from}. Do not edit by hand.
${macro("strengthGames", String(games))}
${macro("strengthGamesPerPair", String(s.method.gamesPerPair))}
${macro("strengthOpenings", String(s.method.openings.count))}
${macro("strengthOpeningPlies", String(s.method.openings.plies))}
${macro("strengthPlyCap", String(s.method.plyCap))}
${macro("strengthCapped", String(capped))}
${s.pairs.flatMap((p) => {
  const pair = `elo${name(p.deeper)}Over${name(p.shallower)}`;
  return [macro(pair, signed(p.elo)), macro(`${pair}Low`, signed(p.low)), macro(`${pair}High`, signed(p.high))];
}).join("\n")}
${fitMacros.join("\n")}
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
      "",
      // The fit the paper's prose quotes, rounded as its macros are.
      `One Elo per depth fitted to the matches, depth ${anchor} at 0 (fit.ts):`,
      ...[...fit.elo].map(([d, { elo, se }]) => `  depth ${d}: ${nearest(elo)} (SE ${nearest(se)})`),
      `Chi-squared ${fit.chiSquared.toFixed(1)} on ${fit.df} degrees of freedom, p ${fit.p.toFixed(2)}.`,
    ].join("\n");
  }

  return { table: tex, macros, plain: plainTable() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = strengthFiles(runFolder(process.argv[2]));
  // The SDK's public repository carries the script without the paper's
  // folder, and there the table goes to stdout.
  if (existsSync(PAPER_DIR)) {
    for (const [file, text] of [["strength-table.tex", files.table], ["strength-macros.tex", files.macros]] as const) {
      writeFileSync(resolve(PAPER_DIR, file), text);
      console.log(`wrote ${resolve(PAPER_DIR, file)}`);
    }
  } else {
    console.log(files.plain);
  }
}
