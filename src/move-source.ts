/**
 * The code paths the game's own bots name in a move's meta. A move's
 * QCMoveMeta.source is any string; the game reads it through moveSourceOf.
 */
export type QCMoveSource =
  | "engine"          // the engine's primary best move
  | "candidate"       // a MultiPV alternative after the primary was refused
  | "retry"           // a second search with the refused move excluded
  | "king_guard"      // the king-safety guard replaced a move that loses the king
  | "certain_capture" // a certain king capture, played without searching
  | "fallback_d3"     // PureSDK depth-3 search after the engine failed
  | "fallback_d1"     // PureSDK depth-1 search after the engine failed
  | "random"          // a random legal move, the last resort
  | "pure_sdk"        // a PureSDK player's own search
  | "custom";         // any other player: a community AI, a researcher's bot

const MOVE_SOURCES: ReadonlySet<string> = new Set<QCMoveSource>([
  "engine", "candidate", "retry", "king_guard", "certain_capture",
  "fallback_d3", "fallback_d1", "random", "pure_sdk", "custom",
]);

/** A move meta's source as the game names it: one of its bots' paths, or "custom". */
export function moveSourceOf(source: string): QCMoveSource {
  return MOVE_SOURCES.has(source) ? (source as QCMoveSource) : "custom";
}
