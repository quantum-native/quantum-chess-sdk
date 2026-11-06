import { fenToGameData, parseMoveString, MoveType } from "./core";

/**
 * The FEN and move list an xboard engine replays to reach a quantum position.
 *
 * xboard has no setup phase. Every `usermove` must belong to the side to move
 * and the engine alternates sides after each one. A position's setup moves
 * build quantum state with turn order ignored (the sandbox lets either side
 * move), and after them the game starts with the FEN's side to move.
 *
 * The two agree when the setup moves alternate sides and hand the turn back
 * to the FEN's side. The engine then gets the FEN with its active colour set
 * to the first setup mover, followed by setup and history as one list, and
 * the setup's length: after setup the game clears the en passant right, and
 * a driver tells an engine that takes it where the setup ends
 * (historySyncLines).
 *
 * Any other setup is a position the engine cannot be given. Searching the
 * nearest one it can take scores a different board (setup dropped, or a
 * setup move the engine silently skips as out of turn), so callers refuse the
 * search instead.
 */
export type EngineReplay =
  | {
      readonly ok: true;
      readonly fen: string;
      readonly moves: readonly string[];
      /** How many of `moves` are setup; the driver tells the engine where they end. */
      readonly setupCount: number;
    }
  | { readonly ok: false; readonly reason: string };

/** Thrown by an engine port asked to search a position it cannot replay. */
export class UnreplayablePositionError extends Error {
  constructor(reason: string) {
    super(`engine cannot replay this position: ${reason}`);
    this.name = "UnreplayablePositionError";
  }
}

type Side = "w" | "b";

const sideOf = (piece: string): Side | null =>
  piece === "." || piece === "" ? null : piece === piece.toUpperCase() ? "w" : "b";

export function engineReplayOf(
  startingFen: string,
  setupMoves: readonly string[],
  history: readonly string[],
): EngineReplay {
  if (setupMoves.length === 0) {
    return { ok: true, fen: startingFen, moves: [...history], setupCount: 0 };
  }

  const start = fenToGameData(startingFen);
  if (!start) return { ok: false, reason: `invalid starting FEN "${startingFen}"` };
  const fenParts = startingFen.trim().split(/\s+/);
  const fenSide: Side = fenParts[1] === "b" ? "b" : "w";

  // What stands on each square, as far as whose move it is. A source square is
  // never cleared: a piece that slid past a superposed blocker, or a split
  // parent, can still be there, and nothing but that same piece can be moved
  // from it until another move lands on it and overwrites the entry.
  const pieces = [...start.board.pieces];
  const sides: Side[] = [];
  for (const moveString of setupMoves) {
    const move = parseMoveString(moveString);
    if (!move) return { ok: false, reason: `unparseable setup move "${moveString}"` };
    const piece = pieces[move.square1];
    const side = sideOf(piece);
    if (!side) return { ok: false, reason: `setup move "${moveString}" starts on an empty square` };
    sides.push(side);

    switch (move.type) {
      case MoveType.SplitJump:
      case MoveType.SplitSlide:
        pieces[move.square2] = piece;
        pieces[move.square3] = piece;
        break;
      case MoveType.MergeJump:
      case MoveType.MergeSlide:
        pieces[move.square3] = piece;
        break;
      default: {
        pieces[move.square2] = piece;
        const fileStep = (move.square2 % 8) - (move.square1 % 8);
        if (piece.toLowerCase() === "k" && Math.abs(fileStep) === 2) {
          const rookFrom = fileStep > 0 ? move.square1 + 3 : move.square1 - 4;
          const rookTo = fileStep > 0 ? move.square1 + 1 : move.square1 - 1;
          pieces[rookTo] = pieces[rookFrom];
        }
      }
    }
  }

  for (let i = 1; i < sides.length; i++) {
    if (sides[i] === sides[i - 1]) {
      return { ok: false, reason: `setup moves ${i} and ${i + 1} are by the same side` };
    }
  }
  if (sides[sides.length - 1] === fenSide) {
    return { ok: false, reason: "setup ends with the side the game starts with to move" };
  }

  const engineFen =
    sides[0] === fenSide
      ? startingFen
      : // The en passant field belongs to the FEN's side; it cannot stand for the other.
        [fenParts[0], sides[0], fenParts[2] ?? "-", "-", ...fenParts.slice(4)].join(" ");
  return { ok: true, fen: engineFen, moves: [...setupMoves, ...history], setupCount: setupMoves.length };
}
