// Match statistics: Elo with confidence intervals from game results or from
// seat-swapped pairs, a sequential probability ratio test, and a
// Bradley-Terry fit over many players. Written from the published methods:
//
//   Elo and the logistic score curve: A. Elo, The Rating of Chessplayers,
//     Past and Present (1978).
//   Sequential probability ratio test: A. Wald, "Sequential tests of
//     statistical hypotheses", Ann. Math. Stat. 16 (1945) 117-186, with the
//     log-likelihood ratio taken in its normal approximation.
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

/** Expected score of a player rated `elo` above its opponent. */
export function scoreFromElo(elo: number): number {
  return 1 / (1 + Math.pow(10, -elo / 400));
}

/** Elo difference that gives expected score `score`. Infinite at 0 and 1. */
export function eloFromScore(score: number): number {
  if (score <= 0) return Number.NEGATIVE_INFINITY;
  if (score >= 1) return Number.POSITIVE_INFINITY;
  return -400 * Math.log10(1 / score - 1);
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
  /** Standard error of `score`. */
  scoreError: number;
  elo: number;
  /** Elo at the interval's ends, from the score interval through the logistic curve. */
  eloLow: number;
  eloHigh: number;
  confidence: number;
}

function estimate(games: number, score: number, scoreError: number, confidence: number): EloEstimate {
  const z = normalQuantile(confidence);
  return {
    games,
    score,
    scoreError,
    elo: eloFromScore(score),
    eloLow: eloFromScore(score - z * scoreError),
    eloHigh: eloFromScore(score + z * scoreError),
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
 * Elo from independent games, with a normal-approximation interval on the
 * mean score. Use eloFromPairs when the games were played in seat-swapped
 * pairs: pairs are not independent games, and treating them as such gets the
 * interval wrong.
 */
export function eloFromGames(counts: GameCounts, confidence = 0.95): EloEstimate {
  const n = counts.wins + counts.draws + counts.losses;
  if (n === 0) throw new Error("eloFromGames: no games");
  const s = (counts.wins + 0.5 * counts.draws) / n;
  const m2 = (counts.wins + 0.25 * counts.draws) / n;
  const variance = Math.max(0, m2 - s * s);
  return estimate(n, s, Math.sqrt(variance / n), confidence);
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
    if (k < 0 || k > 4 || Math.abs(k - s * 2) > 1e-9) throw new Error(`pairCounts: ${s} is not a pair score`);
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
  let mean = 0;
  let m2 = 0;
  counts.forEach((c, k) => {
    const x = k / 4; // the pair's mean score per game
    mean += (c * x) / n;
    m2 += (c * x * x) / n;
  });
  const variance = Math.max(0, m2 - mean * mean);
  return estimate(2 * n, mean, Math.sqrt(variance / n), confidence);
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

/**
 * Wald's test of elo0 against elo1, with the log-likelihood ratio in its
 * normal approximation: for N independent units with mean score m and
 * variance v per unit, the expected scores s0 and s1 at elo0 and elo1 give
 * LLR = N ((m - s0)^2 - (m - s1)^2) / (2 v). Units are games for GameCounts
 * and pairs (scored per game) for PairCounts. Stop at the first decision;
 * looking after every unit is what the test is built for.
 */
export function sprt(counts: GameCounts | PairCounts, options: SprtOptions): SprtResult {
  const alpha = options.alpha ?? 0.05;
  const beta = options.beta ?? 0.05;
  if (!(options.elo1 > options.elo0)) throw new Error("sprt: elo1 must be greater than elo0");
  const lower = Math.log(beta / (1 - alpha));
  const upper = Math.log((1 - beta) / alpha);
  let n: number;
  let mean: number;
  let variance: number;
  if (Array.isArray(counts)) {
    const pairs = counts as PairCounts;
    n = pairs.reduce((a, b) => a + b, 0);
    let m = 0;
    let m2 = 0;
    pairs.forEach((c, k) => {
      m += (c * (k / 4)) / Math.max(n, 1);
      m2 += (c * (k / 4) ** 2) / Math.max(n, 1);
    });
    mean = m;
    variance = m2 - m * m;
  } else {
    const g = counts as GameCounts;
    n = g.wins + g.draws + g.losses;
    mean = n ? (g.wins + 0.5 * g.draws) / n : 0;
    variance = n ? (g.wins + 0.25 * g.draws) / n - mean * mean : 0;
  }
  if (n === 0 || variance <= 0) return { llr: 0, lower, upper, decision: "continue" };
  const s0 = scoreFromElo(options.elo0);
  const s1 = scoreFromElo(options.elo1);
  const llr = (n * ((mean - s0) ** 2 - (mean - s1) ** 2)) / (2 * variance);
  return { llr, lower, upper, decision: llr >= upper ? "H1" : llr <= lower ? "H0" : "continue" };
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
  maxIterations?: number;
}

/**
 * Elo ratings from a set of games by maximum likelihood under the
 * Bradley-Terry model, P(i beats j) = g_i / (g_i + g_j) with g = 10^(elo/400),
 * a draw counting half a win to each side. Fitted by Hunter's MM iteration.
 * Every player needs to have scored something and dropped something, and the
 * games must connect every player to every other, or a rating is infinite
 * (the first two are refused; a disconnected set is the caller's to avoid).
 */
export function bradleyTerry(games: readonly PlayedGame[], options: BradleyTerryOptions = {}): Map<string, number> {
  const names = [...new Set(games.flatMap((g) => [g.white, g.black]))];
  const index = new Map(names.map((n, i) => [n, i]));
  const k = names.length;
  const wins = new Float64Array(k);
  const played = new Float64Array(k);
  const pairs = new Map<number, number>(); // i * k + j (i < j) -> games played
  for (const g of games) {
    const i = index.get(g.white)!;
    const j = index.get(g.black)!;
    if (i === j) throw new Error("bradleyTerry: a player can't play itself");
    wins[i] += g.score;
    wins[j] += 1 - g.score;
    played[i]++;
    played[j]++;
    const key = Math.min(i, j) * k + Math.max(i, j);
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  }
  for (let i = 0; i < k; i++) {
    if (wins[i] <= 0) throw new Error(`bradleyTerry: ${names[i]} scored nothing, so its rating is not finite`);
    if (wins[i] >= played[i]) throw new Error(`bradleyTerry: ${names[i]} won every game, so its rating is not finite`);
  }
  let gamma = new Float64Array(k).fill(1);
  const tolerance = options.tolerance ?? 1e-6;
  const maxIterations = options.maxIterations ?? 10_000;
  for (let iter = 0; iter < maxIterations; iter++) {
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
    if (moved < tolerance) break;
  }
  const elo = names.map((_, i) => 400 * Math.log10(gamma[i]));
  const shift = options.anchor !== undefined ? elo[index.get(options.anchor) ?? -1] : 0;
  if (shift === undefined) throw new Error(`bradleyTerry: no games for anchor ${options.anchor}`);
  return new Map(names.map((n, i) => [n, elo[i] - shift]));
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
  const ms = samples.reduce((a, x) => a + x.score, 0) / n;
  const ml = samples.reduce((a, x) => a + x.luck, 0) / n;
  let cov = 0;
  let varL = 0;
  for (const x of samples) {
    cov += (x.score - ms) * (x.luck - ml);
    varL += (x.luck - ml) ** 2;
  }
  if (varL === 0) throw new Error("fitLuckWeight: the games have no luck to fit (no measured moves)");
  return cov / varL;
}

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
 * games, or a value set in advance); with that, the estimate is unbiased
 * and its interval honest.
 */
export function luckAdjustedElo(samples: readonly LuckSample[], weight: number, confidence = 0.95): LuckAdjustedEstimate {
  const n = samples.length;
  if (n < 2) throw new Error("luckAdjustedElo: needs two games or more");
  const meanSd = (xs: number[]) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
    return { m, se: Math.sqrt(v / xs.length) };
  };
  const plain = meanSd(samples.map((x) => x.score));
  const adjusted = meanSd(samples.map((x) => x.score - weight * x.luck));
  return {
    ...estimate(n, adjusted.m, adjusted.se, confidence),
    weight,
    plain: estimate(n, plain.m, plain.se, confidence),
  };
}
