// ---------------------------------------------------------------------------
// The game clock: one rule for the match runner, the relay and the web timer
// ---------------------------------------------------------------------------
//
// A timed game gives each side `initialSeconds` and adds `incrementSeconds`
// after each of its moves. Three rules, the same wherever a clock runs:
//
//   - The clock starts with the first move. Nobody is charged for the think
//     before the game's first move (White's, from the standard start).
//   - A side whose time reaches zero has lost on time.
//   - The increment is added in full after every move. There is no cap: a
//     side that moves faster than its increment banks the time.
//
// Only the arithmetic lives here. Each host measures a turn its own way (the
// runner times chooseMove, the relay reads wall time against an alarm, the
// web timer counts animation frames) and keeps its own state.
// Correspondence clocks are a separate rule and do not use this.
// ---------------------------------------------------------------------------

/**
 * Whether the clocks run, given how many moves of the game have been played.
 * The clock starts with the first move: before it, no one is charged.
 */
export function clockRuns(movesPlayed: number): boolean {
  return movesPlayed > 0;
}

/** The time left after spending `spentMs` of `remainingMs`: never below zero, and nothing for a negative span. */
export function spendClock(remainingMs: number, spentMs: number): number {
  return Math.max(0, remainingMs - Math.max(0, spentMs));
}

/** Whether a side's time has run out. */
export function isOutOfTime(remainingMs: number): boolean {
  return remainingMs <= 0;
}

/** The time left once a move's increment is added. No cap. */
export function withIncrement(remainingMs: number, incrementMs: number): number {
  return remainingMs + Math.max(0, incrementMs);
}

export type ClockAfterMove =
  | { outOfTime: true; remainingMs: 0 }
  | { outOfTime: false; remainingMs: number };

/**
 * The mover's clock after a move that took `turnMs`: the turn is spent
 * (nothing for the game's first move), the side is out of time at zero, and
 * otherwise the increment is added. `movesPlayedBefore` counts the game's
 * moves before this one.
 */
export function clockAfterMove(
  remainingMs: number,
  turnMs: number,
  incrementMs: number,
  movesPlayedBefore: number,
): ClockAfterMove {
  const left = spendClock(remainingMs, clockRuns(movesPlayedBefore) ? turnMs : 0);
  if (isOutOfTime(left)) return { outOfTime: true, remainingMs: 0 };
  return { outOfTime: false, remainingMs: withIncrement(left, incrementMs) };
}
