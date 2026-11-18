// Simulate the error rates of the SDK's sequential test, `sprt` in
// src/research/stats.ts, so the rates its doc comment and the rating paper
// quote come from a script anyone can run:
//
//   npx tsx research/sprt-simulation.ts [--table-only]
//
// Writes research/sprt-simulation/results.json and the paper's
// docs/papers/qc-rating/sprt-table.tex. It takes under a minute.
//
// The test is H0: the Elo difference is 0, against H1: it is d1, with
// alpha = beta = 0.05, on single games with three outcomes, looked at after
// every game. For each d1 and draw rate r, RUNS runs play at a true
// difference of 0 and count the runs that accept H1 (the type I rate), and
// RUNS more play at a true difference of d1 and count the runs that accept
// H0 (the type II rate). At a true difference d the expected score is
// s = 1 / (1 + 10^(-d/400)), and a game is drawn with probability r, won
// with s - r/2 and lost with 1 - s - r/2. A draw rate r caps the expected
// score at 1 - r/2, so the cases whose s(d1) is above that don't exist and
// are left out.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { scoreFromElo, sprt } from "../src/research/stats";

const SEED = 20261112;
const RUNS = 1000;
const ELO0 = 0;
const ALPHA = 0.05;
const BETA = 0.05;
const ELO1S = [40, 100, 200];
const DRAW_RATES = [0, 0.2, 0.4, 0.6, 0.8];
// No run should come near this; one that does is counted and reported.
const GAME_CAP = 200_000;

/** Mulberry32: a 32-bit seeded generator, uniform on [0, 1). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

// One stream for the whole simulation: the cases run in the order of
// ELO1S, then DRAW_RATES, each at a true difference of 0 first, then d1.
const rand = mulberry32(SEED);

interface Tally {
  trueElo: number;
  acceptedH0: number;
  acceptedH1: number;
  /** Runs that reached GAME_CAP without a decision. */
  undecided: number;
  meanGames: number;
}

function simulate(trueElo: number, elo1: number, drawRate: number): Tally {
  const pWin = scoreFromElo(trueElo) - drawRate / 2;
  const tally: Tally = { trueElo, acceptedH0: 0, acceptedH1: 0, undecided: 0, meanGames: 0 };
  let games = 0;
  for (let i = 0; i < RUNS; i++) {
    const c = { wins: 0, draws: 0, losses: 0 };
    let decision: "H0" | "H1" | "continue" = "continue";
    let n = 0;
    while (decision === "continue" && n < GAME_CAP) {
      const u = rand();
      if (u < drawRate) c.draws++;
      else if (u < drawRate + pWin) c.wins++;
      else c.losses++;
      n++;
      decision = sprt(c, { elo0: ELO0, elo1, alpha: ALPHA, beta: BETA }).decision;
    }
    games += n;
    if (decision === "H0") tally.acceptedH0++;
    else if (decision === "H1") tally.acceptedH1++;
    else tally.undecided++;
  }
  tally.meanGames = Math.round((games / RUNS) * 10) / 10;
  return tally;
}

const percent = (count: number) => Math.round((count / RUNS) * 1000) / 10;

interface Case {
  elo1: number;
  drawRate: number;
  /** Runs at a true difference of 0 that accepted H1. */
  typeI: { count: number; percent: number };
  /** Runs at a true difference of elo1 that accepted H0. */
  typeII: { count: number; percent: number };
  atElo0: Tally;
  atElo1: Tally;
}

const here = dirname(fileURLToPath(import.meta.url));
const jsonPath = resolve(here, "sprt-simulation/results.json");

/** Run every case, write results.json, and report the ranges. */
function simulateAll(): { cases: Case[]; date: string } {
  const started = Date.now();
  const cases: Case[] = [];
  const infeasible: { elo1: number; drawRate: number; score: number; maxScore: number }[] = [];
  for (const elo1 of ELO1S) {
    for (const drawRate of DRAW_RATES) {
      const score = scoreFromElo(elo1);
      const maxScore = 1 - drawRate / 2;
      if (score > maxScore) {
        infeasible.push({ elo1, drawRate, score: Math.round(score * 1e4) / 1e4, maxScore });
        continue;
      }
      const atElo0 = simulate(ELO0, elo1, drawRate);
      const atElo1 = simulate(elo1, elo1, drawRate);
      cases.push({
        elo1,
        drawRate,
        typeI: { count: atElo0.acceptedH1, percent: percent(atElo0.acceptedH1) },
        typeII: { count: atElo1.acceptedH0, percent: percent(atElo1.acceptedH0) },
        atElo0,
        atElo1,
      });
      console.log(`d1 ${elo1}, draws ${drawRate}: type I ${percent(atElo0.acceptedH1)}% in ${atElo0.meanGames} games, type II ${percent(atElo1.acceptedH0)}% in ${atElo1.meanGames} games`);
    }
  }
  const seconds = (Date.now() - started) / 1000;

  const undecided = cases.reduce((a, c) => a + c.atElo0.undecided + c.atElo1.undecided, 0);
  const range = (xs: number[]) => ({ min: Math.min(...xs), max: Math.max(...xs) });
  const typeI = range(cases.map((c) => c.typeI.percent));
  const typeII = range(cases.map((c) => c.typeII.percent));
  const date = new Date().toISOString().slice(0, 10);

  const results = {
    about: "Simulated error rates of sprt (src/research/stats.ts); written by research/sprt-simulation.ts",
    date,
    seed: SEED,
    generator: "mulberry32, one stream; cases in the order listed, each at a true difference of elo0 first, then elo1",
    settings: {
      elo0: ELO0,
      alpha: ALPHA,
      beta: BETA,
      unit: "single games, three outcomes (GameCounts)",
      checked: "after every game",
      runs: RUNS,
      gameCap: GAME_CAP,
      outcomes: "at true difference d with s = scoreFromElo(d): P(draw) = r, P(win) = s - r/2, P(loss) = 1 - s - r/2",
    },
    summary: { typeIPercent: typeI, typeIIPercent: typeII, undecidedRuns: undecided },
    cases,
    infeasible,
  };
  mkdirSync(dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(results, null, 2) + "\n");
  console.log(`wrote ${jsonPath}`);
  const typeIText = `type I ${typeI.min} to ${typeI.max}%, type II ${typeII.min} to ${typeII.max}%`;
  console.log(`${typeIText}, ${undecided} runs undecided at ${GAME_CAP} games, ${seconds.toFixed(1)} s`);
  if (undecided > 0) process.exitCode = 1;
  return { cases, date };
}

// --table-only rewrites the paper's table from the saved results.json
// without simulating again.
const { cases, date } = process.argv.includes("--table-only")
  ? (JSON.parse(readFileSync(jsonPath, "utf8")) as { cases: Case[]; date: string })
  : simulateAll();

const cell = (elo1: number, drawRate: number) => {
  const c = cases.find((x) => x.elo1 === elo1 && x.drawRate === drawRate);
  return c ? `${c.typeI.percent.toFixed(1)} / ${c.typeII.percent.toFixed(1)}` : "--";
};
const lengthCell = (elo1: number, drawRate: number) => {
  const c = cases.find((x) => x.elo1 === elo1 && x.drawRate === drawRate);
  const n = (x: number) => String(Math.round(x)).replace(/\B(?=(\d{3})+$)/g, "{,}");
  return c ? `${n(c.atElo0.meanGames)} / ${n(c.atElo1.meanGames)}` : "--";
};
const cols = DRAW_RATES.length + 1;
const runsText = String(RUNS).replace(/\B(?=(\d{3})+$)/g, "{,}");
const tex = `% Generated by web-native/research/sprt-simulation.ts with
% research/sprt-simulation/results.json (${date}, seed ${SEED}). Do not edit by hand.
\\begin{table}[ht]
\\centering
\\caption{Simulated runs of \\mv{sprt} with $d_0=${ELO0}$ and $\\alpha=\\beta=${ALPHA}$ on single games, not pairs, checked after every game: ${runsText} runs at a true difference of 0 and ${runsText} at $d_1$. Each cell gives the runs at 0, then those at $d_1$. A draw rate $r$ caps the expected score at $1-r/2$, which rules out the empty cells.}\\label{tab:sprt}
\\small
\\begin{tabular}{@{}rccccc@{}}
\\toprule
 & \\multicolumn{${DRAW_RATES.length}}{c}{Draw rate $r$} \\\\
\\cmidrule(l){2-${DRAW_RATES.length + 1}}
$d_1$ & ${DRAW_RATES.map((r) => `${Math.round(r * 100)}\\%`).join(" & ")} \\\\
\\midrule
\\multicolumn{${cols}}{@{}l}{\\emph{Error rates, in percent: wrongly accepted $H_1$ / wrongly accepted $H_0$}} \\\\
${ELO1S.map((d) => `${d} & ${DRAW_RATES.map((r) => cell(d, r)).join(" & ")} \\\\`).join("\n")}
\\midrule
\\multicolumn{${cols}}{@{}l}{\\emph{Games to a decision, mean}} \\\\
${ELO1S.map((d) => `${d} & ${DRAW_RATES.map((r) => lengthCell(d, r)).join(" & ")} \\\\`).join("\n")}
\\bottomrule
\\end{tabular}
\\end{table}
`;
// The paper's folder is beside this script in the monorepo only. The SDK's
// public repository carries the script without it, and there the table is skipped.
const texPath = resolve(here, "../../../../docs/papers/qc-rating/sprt-table.tex");
if (existsSync(dirname(texPath))) {
  writeFileSync(texPath, tex);
  console.log(`wrote ${texPath}`);
} else {
  console.log("no paper folder beside this copy, so sprt-table.tex is not written");
}

if (ALPHA !== BETA) throw new Error("the table's caption states alpha and beta as one number");
