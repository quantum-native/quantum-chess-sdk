// Match statistics: Elo with confidence intervals from game results or from
// seat-swapped pairs. Written from the published methods:
//
//   Elo and the logistic score curve: A. Elo, The Rating of Chessplayers,
//     Past and Present (1978).
//   Score intervals: the adjusted Wald interval of A. Agresti and B. A.
//     Coull, "Approximate is better than 'exact' for interval estimation of
//     binomial proportions", Am. Stat. 52 (1998) 119-126, applied to the
//     multinomial mean score.
//
// Luck from measurements doesn't bias these estimates: each draw is fair for
// whoever makes it, so it averages out over games. It widens the intervals.
// eloFromMatches gives one player's paired estimate from the matches it played.

import { MoveType, formatRiderSuffix, parseMoveString, parsePgn, pgnPosition, pgnRuleset } from "../core";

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
  if (!(confidence > 0 && confidence < 1)) throw new RangeError("normalQuantile: confidence must be in (0, 1)");
  // From the lower tail, (1 - confidence) / 2, where a double keeps its
  // digits: 0.5 + confidence / 2 rounds to 1 for a confidence a hair below 1.
  return 0 - inverseNormalCdf((1 - confidence) / 2);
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

/** The confidence level of an estimate's interval, 0.95 unless given. */
export interface EloOptions {
  confidence?: number;
}

/**
 * The confidence level the options give, 0.95 unless given, after checking
 * it is in (0, 1). `fn` names the caller in the refusal.
 */
export function eloConfidence(options: EloOptions, fn: string): number {
  const confidence: unknown = options.confidence ?? 0.95;
  // A string such as "0.95" compares as a number would; it is refused all the same.
  if (typeof confidence !== "number" || !(confidence > 0 && confidence < 1)) throw new RangeError(`${fn}: confidence must be in (0, 1)`);
  return confidence;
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
export function eloFromGames(counts: GameCounts, options: EloOptions = {}): EloEstimate {
  const n = checkCounts("eloFromGames", [counts.losses, counts.draws, counts.wins]);
  if (n === 0) throw new Error("eloFromGames: no games");
  return estimate(n, [0, 0.5, 1], [counts.losses, counts.draws, counts.wins], eloConfidence(options, "eloFromGames"));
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
export function eloFromPairs(counts: PairCounts, options: EloOptions = {}): EloEstimate {
  if (!Array.isArray(counts) || counts.length !== 5) throw new Error("eloFromPairs: a pair count is five numbers");
  const n = checkCounts("eloFromPairs", counts);
  if (n === 0) throw new Error("eloFromPairs: no pairs");
  // Each pair scored as its mean per game: 0, 1/4, 1/2, 3/4 or 1.
  return estimate(2 * n, [0, 0.25, 0.5, 0.75, 1], counts, eloConfidence(options, "eloFromPairs"));
}

/** The counts' sum, after checking each is a whole number, 0 or more. */
function checkCounts(fn: string, counts: readonly number[]): number {
  for (const c of counts) {
    if (!(Number.isSafeInteger(c) && c >= 0)) throw new Error(`${fn}: a count of ${c} isn't a whole number, 0 or more`);
  }
  return counts.reduce((a, b) => a + b, 0);
}

// ---------------------------------------------------------------------------
// A player's Elo from played matches
// ---------------------------------------------------------------------------

/** A match as eloFromMatches reads it: PlayedMatch has these fields. */
export type RatedMatch = Pick<PlayedMatch, "pgn" | "result" | "reason" | "moveHistory" | "startPly">;

/**
 * A match as the strength paper defines it, in any language: its record, its
 * result (null when the ply limit stopped it), the reason it ended, and how
 * many of the record's first moves were its opening, given rather than
 * played. The test vectors give matches this way.
 */
export interface RecordedMatch {
  pgn: string;
  result: "white_win" | "black_win" | "draw" | null;
  reason: string;
  openingPlies: number;
}

export interface MatchElo {
  /** The player's wins, draws and losses. */
  counts: GameCounts;
  /** Elo from the seat-swapped pairs (eloFromPairs); null when no two games make a pair. */
  paired: EloEstimate | null;
}


/**
 * A player's Elo over the matches it played, against whoever it met. The
 * player is named as the records' White and Black tags name it; a match
 * whose record names it in neither is not its game. A match cut off at the
 * ply limit, with no result, counts as a draw; a match stopped with the
 * reason "abort" is refused. Two matches make a pair when they start from
 * the same position under the same ruleset, the same opening moves
 * included however the records write them, against the same opponent, the
 * player White in one and Black in the other, and no other match of the
 * player's starts there against that opponent. A record with no QCRuleset
 * tag, or one that doesn't read, is refused.
 */
export function eloFromMatches(matches: readonly RatedMatch[], player: string, options: EloOptions = {}): MatchElo {
  // A match's opening is the moves its history has before the ones it played:
  // those with a ply below the match's start.
  return eloFromRecordedMatches(
    matches.map((m) => ({
      pgn: m.pgn,
      result: m.result,
      reason: m.reason,
      openingPlies: m.moveHistory.filter((r) => r.ply < m.startPly).length,
    })),
    player,
    options,
  );
}

/**
 * A move as a pairing compares it, whichever way the record wrote it: its
 * squares, whether it splits or merges, its promotion piece, its outcome and
 * its riders. A piece letter, an x, an ep and the promotion letter's case
 * are left out, since the board decides them; a record that reads has
 * every one right.
 */
function moveKey(text: string): string {
  const m = parseMoveString(text);
  if (!m) throw new Error(`eloFromMatches: ${text} is not a move`);
  const kind = m.type === MoveType.SplitJump || m.type === MoveType.SplitSlide ? "split"
    : m.type === MoveType.MergeJump || m.type === MoveType.MergeSlide ? "merge" : "move";
  const promotion = m.promotionPiece ? String.fromCharCode(m.promotionPiece).toLowerCase() : "";
  const outcome = m.doesMeasurement ? `m${m.measurementOutcome}` : "";
  return [m.square1, m.square2, m.square3, kind, promotion, outcome, formatRiderSuffix(m)].join(" ");
}

/** eloFromMatches over matches given as the strength paper defines them. */
export function eloFromRecordedMatches(matches: readonly RecordedMatch[], player: string, options: EloOptions = {}): MatchElo {
  // The refusals come before any estimate, so they hold whichever estimates it returns.
  const confidence = eloConfidence(options, "eloFromMatches");
  const counts: GameCounts = { wins: 0, draws: 0, losses: 0 };
  const byStart = new Map<string, { white: boolean; score: number }[]>();
  for (const m of matches) {
    const game = parsePgn(m.pgn);
    const position = game ? pgnPosition(game) : null;
    if (!game || !position) throw new Error("eloFromMatches: a match's record doesn't read as a game record");
    // The movetext's layout too, as readRecord checks it: no result at its
    // end, or a move numbered where the game isn't, is no record.
    if (game.movetextProblem !== null) throw new Error(`eloFromMatches: a match's record doesn't read as a game record: ${game.movetextProblem}`);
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
    const opening = m.openingPlies;
    if (!(Number.isInteger(opening) && opening >= 0 && opening <= position.history.length)) {
      throw new Error(`eloFromMatches: an opening of ${opening} plies doesn't fit a record of ${position.history.length}`);
    }
    // PGN 1.0 requires the QCRuleset tag, so a record without one is refused,
    // as one whose tag doesn't read is.
    const ruleset = pgnRuleset(game);
    if (ruleset === undefined) throw new Error("eloFromMatches: a match's record has no QCRuleset tag");
    if (ruleset === null) throw new Error("eloFromMatches: a match's record has a QCRuleset tag that doesn't read");
    const key = JSON.stringify([
      asWhite ? black : white,
      ruleset,
      position.startingFen.trim().split(/\s+/).join(" "),
      (position.setupMoves ?? []).map(moveKey),
      position.history.slice(0, opening).map(moveKey),
    ]);
    const games = byStart.get(key) ?? [];
    games.push({ white: asWhite, score });
    byStart.set(key, games);
  }
  if (counts.wins + counts.draws + counts.losses === 0) throw new Error(`eloFromMatches: ${player} plays in none of the matches`);
  const pairScores = [...byStart.values()]
    .filter((g) => g.length === 2 && g[0]!.white !== g[1]!.white)
    .map((g) => g[0]!.score + g[1]!.score);
  return {
    counts,
    paired: pairScores.length > 0 ? eloFromPairs(pairCounts(pairScores), { confidence }) : null,
  };
}
