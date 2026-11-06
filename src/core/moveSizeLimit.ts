/**
 * The move size limit is this game's own safeguard, not a rule of Quantum
 * Chess: the rules paper allows every move this limit refuses. Past its cap
 * the simulator throws part way through a move, so the app, the relay and
 * the correspondence server all refuse such a move before any gate runs.
 * Normal play never reaches it. Because the rules do not know the limit, a
 * move it refuses still counts as legal (for the no-legal-move draw too),
 * and a replay does not apply it.
 *
 * The rules guide's "Move size limit" section tells players the same.
 */

/** What a player sees when the limit refuses a move. One text everywhere. */
export function moveSizeLimitMessage(cap: number): string {
  return `The game can't play this move. It could grow the quantum state past ${cap.toLocaleString("en-US")} branches, the most the game simulates in one move. The rules allow it, but normal games never get this big. Capture or merge something first.`;
}
