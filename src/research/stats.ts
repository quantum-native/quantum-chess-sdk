// Match statistics: Elo with confidence intervals from game results or from
// seat-swapped pairs, a sequential probability ratio test, and a
// Bradley-Terry fit over many players. Written from the published methods:
//
//   Elo and the logistic score curve: A. Elo, The Rating of Chessplayers,
//     Past and Present (1978).
//   Score intervals: the adjusted Wald interval of A. Agresti and B. A.
//     Coull, "Approximate is better than 'exact' for interval estimation of
//     binomial proportions", Am. Stat. 52 (1998) 119-126, applied to the
//     multinomial mean score.
//   Sequential probability ratio test: A. Wald, "Sequential tests of
//     statistical hypotheses", Ann. Math. Stat. 16 (1945) 117-186, in the
//     generalized form over the outcomes' multinomial distribution that
//     Fishtest runs, each hypothesis's distribution the empirical-likelihood
//     maximum under its mean (A. B. Owen, "Empirical Likelihood", Chapman &
//     Hall/CRC, 2001).
//   Bradley-Terry by minorization-maximization: D. R. Hunter, "MM
//     algorithms for generalized Bradley-Terry models", Ann. Stat. 32 (2004)
//     384-406.
//
// Luck from measurements doesn't bias these estimates: each draw is fair for
// whoever makes it, so it averages out over games. It widens the intervals.
// luckAdjustedElo narrows them again with a control variate, the games'
// measurement luck (S. S. Lavenberg and P. D. Welch, "A perspective on the
// use of control variables to increase the efficiency of Monte Carlo
// simulations", Management Science 27 (1981) 322-335).
// It reads the odds the simulator gives each measurement, so it is a
// simulator measure; report it beside the plain estimate, not in its place.
// eloFromMatches gives all three for one player from the matches it played.

import { parsePgn, pgnPosition } from "../core";

import type { PlayedMatch } from "../game-runner";

/** Expected score of a player rated `elo` above its opponent. */
export function scoreFromElo(elo: number): number {
  return 1 / (1 + Math.pow(10, -elo / 400));
}

/** Elo difference that gives expected score `score`. Infinite at 0 and 1. */
export function eloFromScore(score: number): number {
  if (score <= 0) return Number.NEGATIVE_INFINITY;
  if (score >= 1) return Number.POSITIVE_INFINITY;
  return 0 - 400 * Math.log10(1 / score - 1);
}

/** Two-sided standard normal quantile for a confidence level (0.95 gives 1.96). */
export function normalQuantile(confidence: number): number {
  if (!(confidence > 0 && confidence < 1)) throw new Error("normalQuantile: confidence must be in (0, 1)");
  return inverseNormalCdf(0.5 + confidence / 2);
}

// Acklam's rational approximation of the inverse normal CDF, relative error
// below 1.2e-9 (P. J. Acklam, 2003).
function inverseNormalCdf(p: number): number {
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** A score estimate: mean score per game, its standard error, and the Elo interval it implies. */
export interface EloEstimate {
  /** Games (or, for pairs, games: twice the pairs). */
  games: number;
  /** Mean score per game, 0..1. */
  score: number;
  /** Standard error of `score`, from the sample variance. Zero when every unit scored the same. */
  scoreError: number;
  /** Elo of `score`; infinite when it is 0 or 1. */
  elo: number;
  /**
   * Elo at the interval's ends: the score interval through the logistic
   * curve. An end past a score of 0 or 1 is infinite.
   */
  eloLow: number;
  eloHigh: number;
  confidence: number;
}

/**
 * The estimate, with an adjusted Wald interval (Agresti and Coull, 1998):
 * z^2/2 units at the lowest score and z^2/2 at the highest are added before
 * the interval's centre and width are taken, so a sample whose units all
 * scored the same (every game won, every game drawn) still gets an interval
 * of honest width. `xs` and `counts` give each unit's score and how many
 * units scored it.
 */
function estimate(games: number, xs: readonly number[], counts: readonly number[], confidence: number): EloEstimate {
  const z = normalQuantile(confidence);
  const n = counts.reduce((a, b) => a + b, 0);
  const moments = (cs: readonly number[]) => {
    const total = cs.reduce((a, b) => a + b, 0);
    let mean = 0;
    let m2 = 0;
    cs.forEach((c, k) => {
      mean += (c * xs[k]) / total;
      m2 += (c * xs[k] * xs[k]) / total;
    });
    return { total, mean, variance: Math.max(0, m2 - mean * mean) };
  };
  const raw = moments(counts);
  const adjusted = [...counts];
  adjusted[0] += (z * z) / 2;
  adjusted[adjusted.length - 1] += (z * z) / 2;
  const adj = moments(adjusted);
  const half = z * Math.sqrt(adj.variance / adj.total);
  return {
    games,
    score: raw.mean,
    scoreError: Math.sqrt(raw.variance / n),
    elo: eloFromScore(raw.mean),
    eloLow: eloFromScore(adj.mean - half),
    eloHigh: eloFromScore(adj.mean + half),
    confidence,
  };
}

/** Game results from one player's side. */
export interface GameCounts {
  wins: number;
  draws: number;
  losses: number;
}

/**
 * Elo from independent games, a draw half a win, with an adjusted Wald
 * interval on the mean score (see `estimate`). Use eloFromPairs when the
 * games were played in seat-swapped pairs: pairs are not independent games,
 * and treating them as such gets the interval wrong.
 */
export function eloFromGames(counts: GameCounts, confidence = 0.95): EloEstimate {
  const n = counts.wins + counts.draws + counts.losses;
  if (n === 0) throw new Error("eloFromGames: no games");
  return estimate(n, [0, 0.5, 1], [counts.losses, counts.draws, counts.wins], confidence);
}

/**
 * Seat-swapped pairs by total score: index k counts the pairs in which the
 * player scored k/2 over its two games (0, 0.5, 1, 1.5, 2 points). The
 * "pentanomial" counts.
 */
export type PairCounts = readonly [number, number, number, number, number];

/** Pentanomial counts from a list of pair scores (each 0, 0.5, 1, 1.5 or 2). */
export function pairCounts(pairScores: readonly number[]): PairCounts {
  const c: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  for (const s of pairScores) {
    const k = Math.round(s * 2);
    // Written so that NaN fails it: every comparison with NaN is false.
    if (!(k >= 0 && k <= 4 && Math.abs(k - s * 2) <= 1e-9)) throw new Error(`pairCounts: ${s} is not a pair score`);
    c[k]++;
  }
  return c;
}

/**
 * Elo from seat-swapped pairs. The unit of independence is the pair, so the
 * variance is the variance of the pair's mean score, which seat swapping and
 * shared openings make smaller than two independent games' would be.
 */
export function eloFromPairs(counts: PairCounts, confidence = 0.95): EloEstimate {
  const n = counts.reduce((a, b) => a + b, 0);
  if (n === 0) throw new Error("eloFromPairs: no pairs");
  // Each pair scored as its mean per game: 0, 1/4, 1/2, 3/4 or 1.
  return estimate(2 * n, [0, 0.25, 0.5, 0.75, 1], counts, confidence);
}

// ---------------------------------------------------------------------------
// Sequential probability ratio test
// ---------------------------------------------------------------------------

export interface SprtOptions {
  /** Elo under the null hypothesis H0. */
  elo0: number;
  /** Elo under the alternative H1 (greater than elo0). */
  elo1: number;
  /** Chance of accepting H1 when H0 holds. Default 0.05. */
  alpha?: number;
  /** Chance of accepting H0 when H1 holds. Default 0.05. */
  beta?: number;
}

export interface SprtResult {
  /** Log-likelihood ratio of H1 against H0. */
  llr: number;
  /** Wald's bounds: accept H0 at or below `lower`, H1 at or above `upper`. */
  lower: number;
  upper: number;
  decision: "H0" | "H1" | "continue";
}

/** Count added to every outcome before the fit, so an outcome not yet seen keeps a little weight. */
const SPRT_PRIOR_COUNT = 1e-3;

/**
 * Wald's test of elo0 against elo1, as a generalized SPRT on the outcomes'
 * multinomial distribution (the test Fishtest runs), each hypothesis's
 * distribution the empirical-likelihood maximum under its mean (Owen 2001). Each unit's outcome is one of
 * a few scores x_k: a game's 0, 1/2 or 1 for GameCounts, a seat-swapped
 * pair's mean 0, 1/4, 1/2, 3/4 or 1 for PairCounts. With observed shares
 * p_k over N units, each hypothesis takes the distribution closest to p (by
 * likelihood) whose mean score is that hypothesis's, s0 = E(elo0) or
 * s1 = E(elo1), which is p_k / (1 + lambda (x_k - s)) for the one lambda that
 * gives mean s. Then LLR = N sum_k p_k log(q1_k / q0_k).
 *
 * Every count gets SPRT_PRIOR_COUNT added first, so a run of identical
 * results (all wins) still has a finite ratio and can decide. Alpha and beta
 * are Wald's approximate error rates for a test that looks after every
 * unit, and the GSPRT reaches them asymptotically. In simulation with
 * alpha = beta = 0.05, looking after every game, with elo1 from 40 to 200
 * and draw rates from 0 to 80 percent, the error rates measured 3.1 to 5.9
 * percent (research/sprt-simulation.ts). A normal approximation with the
 * running variance plugged in, the usual shortcut, measured up to 14 percent
 * on the same runs.
 */
export function sprt(counts: GameCounts | PairCounts, options: SprtOptions): SprtResult {
  const alpha = options.alpha ?? 0.05;
  const beta = options.beta ?? 0.05;
  if (!(options.elo1 > options.elo0)) throw new Error("sprt: elo1 must be greater than elo0");
  if (!(alpha > 0 && alpha < 1 && beta > 0 && beta < 1)) throw new Error("sprt: alpha and beta must be in (0, 1)");
  // An Elo so far out that its expected score is 0 or 1 as a double has no
  // outcome distribution with that mean. Refused here, before the counts are
  // looked at, so the answer doesn't depend on whether any game was played.
  for (const elo of [options.elo0, options.elo1]) {
    const s = scoreFromElo(elo);
    if (!(s > 0 && s < 1)) throw new Error(`sprt: an Elo of ${elo} has the expected score ${s}, and no outcome distribution has that mean`);
  }
  const lower = Math.log(beta / (1 - alpha));
  const upper = Math.log((1 - beta) / alpha);
  const [xs, cs] = Array.isArray(counts)
    ? [[0, 0.25, 0.5, 0.75, 1], [...(counts as PairCounts)]]
    : [[0, 0.5, 1], [(counts as GameCounts).losses, (counts as GameCounts).draws, (counts as GameCounts).wins]];
  const n = cs.reduce((a, b) => a + b, 0);
  if (n === 0) return { llr: 0, lower, upper, decision: "continue" };
  const reg = cs.map((c) => c + SPRT_PRIOR_COUNT);
  const total = reg.reduce((a, b) => a + b, 0);
  const p = reg.map((c) => c / total);
  const llr = n * (logLikelihoodAtMean(xs, p, scoreFromElo(options.elo1)) - logLikelihoodAtMean(xs, p, scoreFromElo(options.elo0)));
  return { llr, lower, upper, decision: llr >= upper ? "H1" : llr <= lower ? "H0" : "continue" };
}

/**
 * sum_k p_k log q_k for the q nearest p (in likelihood) with mean `s`:
 * q_k = p_k / (1 + lambda (x_k - s)), lambda the root of
 * sum_k p_k (x_k - s) / (1 + lambda (x_k - s)) = 0 inside the interval that
 * keeps every q_k positive. Found by bisection; the sum falls as lambda rises.
 */
function logLikelihoodAtMean(xs: readonly number[], p: readonly number[], s: number): number {
  const d = xs.map((x) => x - s);
  const f = (lambda: number) => p.reduce((a, pk, k) => a + (pk * d[k]) / (1 + lambda * d[k]), 0);
  const dMax = Math.max(...d);
  const dMin = Math.min(...d);
  if (!(dMax > 0 && dMin < 0)) throw new Error(`sprt: no outcome distribution has mean score ${s}`);
  let lo = -1 / dMax + 1e-12;
  let hi = -1 / dMin - 1e-12;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > 0) lo = mid;
    else hi = mid;
  }
  const lambda = (lo + hi) / 2;
  return p.reduce((a, pk, k) => a + pk * Math.log(pk / (1 + lambda * d[k])), 0);
}

// ---------------------------------------------------------------------------
// Bradley-Terry over many players
// ---------------------------------------------------------------------------

/** One game between two players, by name: 1 white won, 0.5 drawn, 0 black won. */
export interface PlayedGame {
  white: string;
  black: string;
  score: 0 | 0.5 | 1;
}

export interface BradleyTerryOptions {
  /** A player whose rating is fixed at 0 (default: ratings average to 0). */
  anchor?: string;
  /** Stop when no rating moves by more than this many Elo. Default 1e-6. */
  tolerance?: number;
  /** Iterations before the fit is refused as not converged. Default 10,000. */
  maxIterations?: number;
  /**
   * Virtual draws added between every pair of players that met, a prior
   * that pulls each pair's ratings toward each other by about as much as
   * that many drawn games would. Default 0, the plain maximum likelihood
   * fit. With 1 or more every connected set of games has finite ratings.
   */
  priorDraws?: number;
}

/**
 * Elo ratings from a set of games by maximum likelihood under the
 * Bradley-Terry model, P(i beats j) = g_i / (g_i + g_j) with g = 10^(elo/400),
 * a draw counting half a win to each side. Fitted by Hunter's MM iteration.
 *
 * The fit has finite ratings exactly when, however the players are split in
 * two, someone in each half took points from someone in the other (Ford's
 * condition): every player must reach every other along "scored against"
 * steps, a draw being a step both ways. Games that fail it are refused, as is
 * a fit that hasn't settled within maxIterations, rather than returning
 * ratings that depend on when the iteration stopped. `priorDraws` makes any
 * connected set of games pass.
 */
export function bradleyTerry(games: readonly PlayedGame[], options: BradleyTerryOptions = {}): Map<string, number> {
  const names = [...new Set(games.flatMap((g) => [g.white, g.black]))];
  const index = new Map(names.map((n, i) => [n, i]));
  const k = names.length;
  const wins = new Float64Array(k);
  const played = new Float64Array(k);
  const pairs = new Map<number, number>(); // i * k + j (i < j) -> games played
  const prior = options.priorDraws ?? 0;
  if (!(prior >= 0) || !Number.isFinite(prior)) throw new RangeError(`bradleyTerry: priorDraws ${prior} is not a finite number 0 or more`);
  /** took[i] holds every j that i took points from. */
  const took = names.map(() => new Set<number>());
  for (const g of games) {
    const i = index.get(g.white)!;
    const j = index.get(g.black)!;
    if (i === j) throw new Error("bradleyTerry: a player can't play itself");
    wins[i] += g.score;
    wins[j] += 1 - g.score;
    played[i]++;
    played[j]++;
    if (g.score > 0) took[i].add(j);
    if (g.score < 1) took[j].add(i);
    const key = Math.min(i, j) * k + Math.max(i, j);
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  }
  if (prior > 0) {
    for (const [key, n] of pairs) {
      const i = Math.floor(key / k);
      const j = key % k;
      pairs.set(key, n + prior);
      wins[i] += prior / 2;
      wins[j] += prior / 2;
      played[i] += prior;
      played[j] += prior;
      took[i].add(j);
      took[j].add(i);
    }
  }
  const unreached = unreachedByScoring(took);
  if (unreached !== null) {
    throw new Error(`bradleyTerry: ${names[unreached.to]} can't be reached from ${names[unreached.from]} by players scoring against each other, so the ratings are not finite (Ford's condition)`);
  }
  let gamma = new Float64Array(k).fill(1);
  const tolerance = options.tolerance ?? 1e-6;
  const maxIterations = options.maxIterations ?? 10_000;
  let converged = k < 2;
  for (let iter = 0; iter < maxIterations && !converged; iter++) {
    const denom = new Float64Array(k);
    for (const [key, n] of pairs) {
      const i = Math.floor(key / k);
      const j = key % k;
      const t = n / (gamma[i] + gamma[j]);
      denom[i] += t;
      denom[j] += t;
    }
    const next = new Float64Array(k);
    let logMean = 0;
    for (let i = 0; i < k; i++) {
      next[i] = wins[i] / denom[i];
      logMean += Math.log(next[i]) / k;
    }
    for (let i = 0; i < k; i++) next[i] /= Math.exp(logMean);
    let moved = 0;
    for (let i = 0; i < k; i++) moved = Math.max(moved, Math.abs(400 * Math.log10(next[i] / gamma[i])));
    gamma = next;
    if (moved < tolerance) {
      converged = true;
      break;
    }
  }
  if (!converged) throw new Error(`bradleyTerry: the fit hadn't settled to ${tolerance} Elo after ${maxIterations} iterations`);
  const elo = names.map((_, i) => 400 * Math.log10(gamma[i]));
  const shift = options.anchor !== undefined ? elo[index.get(options.anchor) ?? -1] : 0;
  if (shift === undefined) throw new Error(`bradleyTerry: no games for anchor ${options.anchor}`);
  return new Map(names.map((n, i) => [n, elo[i] - shift]));
}

/**
 * A pair (from, to) where `to` can't be reached from `from` along took[]
 * steps, in either direction of the check, or null when every player reaches
 * every other (the step graph is strongly connected).
 */
function unreachedByScoring(took: readonly Set<number>[]): { from: number; to: number } | null {
  const k = took.length;
  if (k < 2) return null;
  const back = took.map(() => new Set<number>());
  took.forEach((outs, i) => outs.forEach((j) => back[j].add(i)));
  for (const [edges, forward] of [[took, true], [back, false]] as const) {
    const seen = new Set<number>([0]);
    const queue = [0];
    while (queue.length > 0) {
      for (const j of edges[queue.pop()!]) if (!seen.has(j)) { seen.add(j); queue.push(j); }
    }
    for (let i = 0; i < k; i++) {
      if (!seen.has(i)) return forward ? { from: 0, to: i } : { from: i, to: 0 };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Measurement luck
// ---------------------------------------------------------------------------

/** A move as measurementLuck reads it: QCMoveRecord has these fields. */
export interface LuckMove {
  /** The board's ply before the move: even when White moved. */
  ply: number;
  wasMeasurement: boolean;
  measurementPassed?: boolean;
  measurementPassProbability?: number;
}

export interface GameLuck {
  /** White's luck: the sum over measured moves of outcome less expectation, for the mover. */
  luck: number;
  /** Measured moves counted. */
  measured: number;
  /** Measured moves whose odds weren't recorded, left out of `luck`. */
  unknown: number;
}

/**
 * White's measurement luck over a game: for each move that measured,
 * (passed ? 1 : 0) - p, added when White moved and subtracted when Black
 * did, p being the chance the move had of passing. Each term has mean 0
 * given everything before it, whatever the players choose, so a game's luck
 * has mean 0. A move's odds come from QCMoveRecord.measurementPassProbability,
 * which the match runner records; a measured ending (fifty-move, repetition)
 * is not counted.
 */
export function measurementLuck(moves: readonly LuckMove[]): GameLuck {
  let luck = 0;
  let measured = 0;
  let unknown = 0;
  for (const m of moves) {
    if (!m.wasMeasurement || m.measurementPassed === undefined) continue;
    if (m.measurementPassProbability === undefined) {
      unknown++;
      continue;
    }
    measured++;
    const term = (m.measurementPassed ? 1 : 0) - m.measurementPassProbability;
    luck += m.ply % 2 === 0 ? term : -term;
  }
  return { luck, measured, unknown };
}

/** One game from one player's side: its score (0, 0.5 or 1) and its measurement luck. */
export interface LuckSample {
  score: number;
  luck: number;
}

/**
 * The weight that best removes luck from score in these games, cov(score,
 * luck) / var(luck). Fit it on games other than the ones it adjusts (an
 * earlier run, a calibration set): a weight fitted on the same games makes
 * the adjusted mean biased by a term of order 1/n and its interval too
 * narrow.
 */
export function fitLuckWeight(samples: readonly LuckSample[]): number {
  const n = samples.length;
  if (n < 2) throw new Error("fitLuckWeight: needs two games or more");
  // Compared as given, not through the variance: the variance of equal
  // numbers is often a rounding residue and not 0, and cov / residue is noise.
  if (samples.every((x) => x.luck === samples[0].luck)) {
    throw new Error("fitLuckWeight: every game has the same luck, so there is nothing to fit");
  }
  const ms = samples.reduce((a, x) => a + x.score, 0) / n;
  const ml = samples.reduce((a, x) => a + x.luck, 0) / n;
  let cov = 0;
  let varL = 0;
  for (const x of samples) {
    cov += (x.score - ms) * (x.luck - ml);
    varL += (x.luck - ml) ** 2;
  }
  return cov / varL;
}

/** Adjusted scores no further apart than this are equal (SDK specification, the statistics' refusals). */
const LUCK_EQUAL_TOLERANCE = 1e-12;

export interface LuckAdjustedEstimate extends EloEstimate {
  /** The weight the adjustment used. */
  weight: number;
  /** The estimate from the same games without adjustment, for reporting beside it. */
  plain: EloEstimate;
}

/**
 * Elo from scores with measurement luck taken out: each game scores
 * score - weight * luck, whose mean is the plain mean score's (luck has mean
 * 0) and whose spread is smaller when luck explains part of the result. The
 * weight must be fixed before these games are seen (fitLuckWeight on other
 * games, or a value set in advance); with that, the adjusted mean score is
 * unbiased and its interval honest. Its Elo, through the logistic curve, is
 * consistent but not unbiased, like the plain estimate's.
 */
export function luckAdjustedElo(samples: readonly LuckSample[], weight: number, confidence = 0.95): LuckAdjustedEstimate {
  const n = samples.length;
  if (n < 2) throw new Error("luckAdjustedElo: needs two games or more");
  const meanSd = (xs: number[]) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
    return { m, se: Math.sqrt(v / xs.length) };
  };
  const adjustedScores = samples.map((x) => x.score - weight * x.luck);
  const adjusted = meanSd(adjustedScores);
  const counts = [0, 0, 0];
  for (const x of samples) {
    const k = x.score === 0 ? 0 : x.score === 0.5 ? 1 : x.score === 1 ? 2 : -1;
    if (k < 0) throw new Error(`luckAdjustedElo: a game scored ${x.score}, not 0, 0.5 or 1`);
    counts[k]++;
  }
  const z = normalQuantile(confidence);
  // Scores that are equal on paper come out of score - weight * luck apart by
  // rounding, and their spread is then a residue that reads as an interval a
  // hair wide. Equal within LUCK_EQUAL_TOLERANCE is equal.
  // Found by a loop: a spread call takes every score as an argument, and a
  // few hundred thousand of them is more than a call can hold.
  let lowest = Infinity;
  let highest = -Infinity;
  for (const s of adjustedScores) {
    if (s < lowest) lowest = s;
    if (s > highest) highest = s;
  }
  const spread = highest - lowest;
  if (!(spread > LUCK_EQUAL_TOLERANCE)) throw new Error("luckAdjustedElo: the adjusted scores have no spread, so they give no interval");
  return {
    games: n,
    score: adjusted.m,
    scoreError: adjusted.se,
    elo: eloFromScore(adjusted.m),
    eloLow: eloFromScore(adjusted.m - z * adjusted.se),
    eloHigh: eloFromScore(adjusted.m + z * adjusted.se),
    confidence,
    weight,
    plain: estimate(n, [0, 0.5, 1], counts, confidence),
  };
}

// ---------------------------------------------------------------------------
// A player's Elo from played matches
// ---------------------------------------------------------------------------

/** A match as eloFromMatches reads it: PlayedMatch has these fields. */
export type RatedMatch = Pick<PlayedMatch, "pgn" | "result" | "reason" | "moveHistory" | "moveMeta">;

export interface MatchElo {
  /** The player's wins, draws and losses. */
  counts: GameCounts;
  /** Elo from the games one by one (eloFromGames). */
  plain: EloEstimate;
  /** Elo from the seat-swapped pairs (eloFromPairs); null when no two games make a pair. */
  paired: EloEstimate | null;
  /** Elo with measurement luck taken out (luckAdjustedElo); null unless a luck weight was given. */
  luckAdjusted: LuckAdjustedEstimate | null;
}

export interface MatchEloOptions {
  confidence?: number;
  /** The weight for luckAdjustedElo, fixed before these games were seen. */
  luckWeight?: number;
}

/**
 * A player's Elo over the matches it played, against whoever it met. The
 * player is named as the records' White and Black tags name it; a match
 * whose record names it in neither is not its game. A match cut off at the
 * ply limit, with no result, counts as a draw; a match stopped with the
 * reason "abort" is refused. Two matches make a pair when they start from
 * the same position, the same opening moves included, against the same
 * opponent, the player White in one and Black in the other, and no other
 * match of the player's starts there against that opponent. A game's luck
 * is measurementLuck over its history, from the player's side.
 */
export function eloFromMatches(matches: readonly RatedMatch[], player: string, options: MatchEloOptions = {}): MatchElo {
  const confidence = options.confidence ?? 0.95;
  const counts: GameCounts = { wins: 0, draws: 0, losses: 0 };
  const samples: LuckSample[] = [];
  const byStart = new Map<string, { white: boolean; score: number }[]>();
  for (const m of matches) {
    const game = parsePgn(m.pgn);
    const position = game ? pgnPosition(game) : null;
    if (!game || !position) throw new Error("eloFromMatches: a match's record doesn't read as a game record");
    const white = game.headers.White;
    const black = game.headers.Black;
    if (white !== player && black !== player) continue;
    if (white === black) throw new Error(`eloFromMatches: ${player} plays both sides of a match`);
    if (m.reason === "abort") throw new Error("eloFromMatches: a match was aborted, and an aborted match has no score");
    const asWhite = white === player;
    const whiteScore = m.result === "white_win" ? 1 : m.result === "black_win" ? 0 : 0.5;
    const score = asWhite ? whiteScore : 1 - whiteScore;
    if (score === 1) counts.wins++;
    else if (score === 0) counts.losses++;
    else counts.draws++;
    const opening = m.moveHistory.length - m.moveMeta.length;
    const whiteLuck = measurementLuck(m.moveHistory).luck;
    samples.push({ score, luck: asWhite ? whiteLuck : -whiteLuck });
    const key = JSON.stringify([asWhite ? black : white, position.startingFen, position.setupMoves ?? [], position.history.slice(0, opening)]);
    const games = byStart.get(key) ?? [];
    games.push({ white: asWhite, score });
    byStart.set(key, games);
  }
  const pairScores = [...byStart.values()]
    .filter((g) => g.length === 2 && g[0]!.white !== g[1]!.white)
    .map((g) => g[0]!.score + g[1]!.score);
  return {
    counts,
    plain: eloFromGames(counts, confidence),
    paired: pairScores.length > 0 ? eloFromPairs(pairCounts(pairScores), confidence) : null,
    luckAdjusted: options.luckWeight === undefined ? null : luckAdjustedElo(samples, options.luckWeight, confidence),
  };
}
