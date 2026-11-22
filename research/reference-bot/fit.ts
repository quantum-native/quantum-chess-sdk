// One Elo per depth, fitted to a round robin's matches: whether the matches
// sit on one scale.
//
// The fit is the maximum-likelihood logistic (Elo) fit on each match's score,
// wins plus half the draws over its games, with the first depth fixed at 0:
// each match's score is taken as its games' mean, its expectation
// 1 / (1 + 10^(-(Ra - Rb) / 400)). The uncertainty is each match's own: the
// standard error of its score from its seat-swapped pairs, as the table's
// intervals are (eloFromPairs), so the draws, which make a game's score vary
// less than a win or a loss would, and the pairs' shared openings both count.
// From those come each depth's standard error (the sandwich estimate, since
// that variance isn't the one the likelihood assumes) and the goodness of
// fit: the chi-squared of the observed scores against the fitted ones, with
// as many degrees of freedom as matches less fitted depths.

/** A match from the deeper side: its games, its score per game, and that score's standard error. */
export interface FitMatch {
  deeper: number;
  shallower: number;
  games: number;
  score: number;
  scoreError: number;
}

export interface DepthFit {
  /** The depth held at 0. */
  anchor: number;
  /** Each other depth's Elo above the anchor, and its standard error, by depth. */
  elo: Map<number, { elo: number; se: number }>;
  /** Each match's fitted score per game, in the matches' order. */
  fitted: number[];
  chiSquared: number;
  df: number;
  /** The chance of a chi-squared this large or larger if the matches lie on one scale. */
  p: number;
}

const K = Math.log(10) / 400;
const expected = (elo: number) => 1 / (1 + Math.exp(-K * elo));

/** Solve the small symmetric system A x = b by Gaussian elimination with partial pivoting. */
function solve(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(m[r]![i]!) > Math.abs(m[p]![i]!)) p = r;
    [m[i], m[p]] = [m[p]!, m[i]!];
    if (m[i]![i] === 0) throw new Error("fitDepths: the matches don't connect every depth to the anchor");
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = m[r]![i]! / m[i]![i]!;
      for (let c = i; c <= n; c++) m[r]![c]! -= f * m[i]![c]!;
    }
  }
  return m.map((row, i) => row[n]! / row[i]!);
}

const inverse = (a: number[][]) => {
  const cols = a.map((_, j) => solve(a, a.map((__, i) => (i === j ? 1 : 0))));
  return a.map((_, i) => cols.map((col) => col[i]!));
};
const multiply = (a: number[][], b: number[][]) => a.map((row) => b[0]!.map((_, j) => row.reduce((s, x, k) => s + x * b[k]![j]!, 0)));

/** ln Γ(x) for x > 0 (Lanczos, g = 7). */
function lnGamma(x: number): number {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let s = c[0]!;
  for (let i = 1; i < 9; i++) s += c[i]! / (x + i);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(s);
}

/** The regularized upper incomplete gamma Q(a, x): a series below a + 1, a continued fraction above. */
function gammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  const front = Math.exp(-x + a * Math.log(x) - lnGamma(a));
  if (x < a + 1) {
    let term = 1 / a;
    let sum = term;
    for (let n = 1; n < 1000 && Math.abs(term) > Math.abs(sum) * 1e-15; n++) {
      term *= x / (a + n);
      sum += term;
    }
    return 1 - sum * front;
  }
  // Lentz's method for the continued fraction.
  const tiny = 1e-300;
  let b = x + 1 - a;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 1000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const step = d * c;
    h *= step;
    if (Math.abs(step - 1) < 1e-15) break;
  }
  return h * front;
}

/** The chance a chi-squared with `df` degrees of freedom is `x` or more. */
export function chiSquaredSurvival(x: number, df: number): number {
  return gammaQ(df / 2, x / 2);
}

/** Fit one Elo per depth to the matches, `anchor` held at 0. */
export function fitDepths(matches: readonly FitMatch[], anchor: number): DepthFit {
  const depths = [...new Set(matches.flatMap((m) => [m.deeper, m.shallower]))].filter((d) => d !== anchor).sort((a, b) => a - b);
  if (depths.length === 0) throw new Error("fitDepths: no depth to fit beside the anchor");
  for (const m of matches) {
    if (!(m.games > 0 && m.score > 0 && m.score < 1 && m.scoreError > 0)) {
      throw new Error(`fitDepths: depth ${m.deeper} against depth ${m.shallower} needs a score strictly between 0 and 1 with an error above 0`);
    }
  }
  const index = (d: number) => depths.indexOf(d);
  // A match's row of the design: +1 for the deeper side, -1 for the shallower, nothing for the anchor.
  const row = (m: FitMatch) => {
    const x = depths.map(() => 0);
    if (m.deeper !== anchor) x[index(m.deeper)] = 1;
    if (m.shallower !== anchor) x[index(m.shallower)] = -1;
    return x;
  };
  const rating = (r: number[], d: number) => (d === anchor ? 0 : r[index(d)]!);
  const outer = (x: number[], w: number) => x.map((xi) => x.map((xj) => w * xi * xj));
  const add = (a: number[][], b: number[][]) => a.map((r, i) => r.map((v, j) => v + b[i]![j]!));
  const zero = () => depths.map(() => depths.map(() => 0));

  // Newton's method on the log-likelihood, from every depth at 0.
  let r = depths.map(() => 0);
  let information: number[][];
  for (let iteration = 0; ; iteration++) {
    if (iteration === 100) throw new Error("fitDepths: the fit doesn't converge");
    const gradient = depths.map(() => 0);
    information = zero();
    for (const m of matches) {
      const x = row(m);
      const e = expected(rating(r, m.deeper) - rating(r, m.shallower));
      x.forEach((xi, i) => (gradient[i]! += m.games * K * (m.score - e) * xi));
      information = add(information, outer(x, m.games * K * K * e * (1 - e)));
    }
    const step = solve(information, gradient);
    r = r.map((v, i) => v + step[i]!);
    if (Math.max(...step.map(Math.abs)) < 1e-10) break;
  }

  // The sandwich: the likelihood's information around each match's own variance.
  let meat = zero();
  for (const m of matches) meat = add(meat, outer(row(m), (m.games * K * m.scoreError) ** 2));
  const bread = inverse(information);
  const covariance = multiply(multiply(bread, meat), bread);

  const fitted = matches.map((m) => expected(rating(r, m.deeper) - rating(r, m.shallower)));
  const chiSquared = matches.reduce((sum, m, i) => sum + ((m.score - fitted[i]!) / m.scoreError) ** 2, 0);
  const df = matches.length - depths.length;
  if (df < 1) throw new Error(`fitDepths: ${matches.length} matches leave no degree of freedom for ${depths.length} depths`);
  return {
    anchor,
    elo: new Map(depths.map((d, i) => [d, { elo: r[i]!, se: Math.sqrt(covariance[i]![i]!) }])),
    fitted,
    chiSquared,
    df,
    p: chiSquaredSurvival(chiSquared, df),
  };
}
