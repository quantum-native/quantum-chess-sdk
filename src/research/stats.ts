// Match statistics: Elo with confidence intervals from game results or from
// seat-swapped pairs, and a sequential probability ratio test. Written from
// the published methods:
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
//
// Luck from measurements doesn't bias these estimates: each draw is fair for
// whoever makes it, so it averages out over games. It widens the intervals.
// eloFromMatches gives one player's paired estimate from the matches it played.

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
// A player's Elo from played matches
// ---------------------------------------------------------------------------

/** A match as eloFromMatches reads it: PlayedMatch has these fields. */
export type RatedMatch = Pick<PlayedMatch, "pgn" | "result" | "reason" | "moveHistory" | "moveMeta">;

export interface MatchElo {
  /** The player's wins, draws and losses. */
  counts: GameCounts;
  /** Elo from the seat-swapped pairs (eloFromPairs); null when no two games make a pair. */
  paired: EloEstimate | null;
}

export interface MatchEloOptions {
  confidence?: number;
}

/**
 * A player's Elo over the matches it played, against whoever it met. The
 * player is named as the records' White and Black tags name it; a match
 * whose record names it in neither is not its game. A match cut off at the
 * ply limit, with no result, counts as a draw; a match stopped with the
 * reason "abort" is refused. Two matches make a pair when they start from
 * the same position, the same opening moves included, against the same
 * opponent, the player White in one and Black in the other, and no other
 * match of the player's starts there against that opponent.
 */
export function eloFromMatches(matches: readonly RatedMatch[], player: string, options: MatchEloOptions = {}): MatchElo {
  const confidence = options.confidence ?? 0.95;
  // The refusals come before any estimate, so they hold whichever estimates it returns.
  if (!(confidence > 0 && confidence < 1)) throw new Error("eloFromMatches: confidence must be in (0, 1)");
  const counts: GameCounts = { wins: 0, draws: 0, losses: 0 };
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
    const key = JSON.stringify([asWhite ? black : white, position.startingFen, position.setupMoves ?? [], position.history.slice(0, opening)]);
    const games = byStart.get(key) ?? [];
    games.push({ white: asWhite, score });
    byStart.set(key, games);
  }
  if (counts.wins + counts.draws + counts.losses === 0) throw new Error(`eloFromMatches: ${player} plays none of the matches`);
  const pairScores = [...byStart.values()]
    .filter((g) => g.length === 2 && g[0]!.white !== g[1]!.white)
    .map((g) => g[0]!.score + g[1]!.score);
  return {
    counts,
    paired: pairScores.length > 0 ? eloFromPairs(pairCounts(pairScores), confidence) : null,
  };
}
