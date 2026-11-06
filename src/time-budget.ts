/**
 * How long an AI may think for one move, from the live clock (D5).
 *
 * A twenty-fifth of what is left plus most of the increment, so the spend
 * tracks the clock instead of a flat cap. Never under a floor (a search
 * needs some time to return anything), never over the caller's cap, and
 * never into a reserve kept back for the overhead around the search: the
 * history replay, the hand-off to the UI, the guard.
 */

import type { QCClock } from "./types";

/** Fraction of the remaining time one move may use. */
const REMAINING_DIVISOR = 25;
/** Share of the increment one move may use. */
const INCREMENT_SHARE = 0.8;
/** The least a search is given while the clock allows it. */
export const BUDGET_FLOOR_MS = 100;
/** Kept back from every move: at least this, or 5% of what remains. */
const RESERVE_MIN_MS = 200;
const RESERVE_FRACTION = 0.05;

/**
 * The move budget in ms. Without a clock it is the cap. With one it is
 * `remaining/25 + 0.8*increment`, clamped to [100 ms, cap], and then held
 * under `remaining - max(200 ms, 5% of remaining)`. That last limit wins
 * over the floor: a side nearly out of time moves at once rather than
 * flagging. Never negative.
 */
export function budgetMs(clock: QCClock | null, capMs: number): number {
  if (!clock) return capMs;
  const remaining = Math.max(0, clock.remainingMs);
  const increment = Math.max(0, clock.incrementMs);
  const share = remaining / REMAINING_DIVISOR + INCREMENT_SHARE * increment;
  const clamped = Math.min(capMs, Math.max(BUDGET_FLOOR_MS, share));
  const reserve = Math.max(RESERVE_MIN_MS, RESERVE_FRACTION * remaining);
  return Math.max(0, Math.floor(Math.min(clamped, remaining - reserve)));
}
