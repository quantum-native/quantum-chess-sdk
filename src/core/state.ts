import { indexToSquareName, isSuperposed, squareNameToIndex, totalPieceCount } from "./board";
import { repetitionKey } from "./repetition";
import { BOARD_SQUARES, type QChessGameData, type QChessBoardState, type QChessPosition } from "./types";

const STARTING_RANKS = "RNBQKBNRPPPPPPPP................................pppppppprnbqkbnr";

/** The standard classical starting position FEN. */
export const CLASSICAL_START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

export function createEmptyGameData(): QChessGameData {
  const data: QChessGameData = {
    position: {
      startingFen: "8/8/8/8/8/8/8/8 w - - 0 1",
      history: []
    },
    board: {
      pieces: Array.from({ length: BOARD_SQUARES }, () => "."),
      probabilities: Array.from({ length: BOARD_SQUARES }, () => 0),
      ply: 0,
      fiftyCount: 0,
      fiftyPieceCount: 0,
      castleFlags: 0,
      enPassantSquare: -1,
      repetitionPositions: []
    }
  };
  data.board.repetitionPositions = [repetitionKey(data.board)];
  return data;
}

export function createClassicalStartGameData(): QChessGameData {
  const pieces = STARTING_RANKS.split("");
  const data: QChessGameData = {
    position: {
      startingFen: CLASSICAL_START_FEN,
      history: []
    },
    board: {
      pieces,
      probabilities: pieces.map((piece) => (piece === "." ? 0 : 1)),
      ply: 0,
      fiftyCount: 0,
      fiftyPieceCount: 32,
      castleFlags: 15,
      enPassantSquare: -1,
      repetitionPositions: []
    }
  };
  data.board.repetitionPositions = [repetitionKey(data.board)];
  return data;
}

export function cloneGameData(gameData: QChessGameData): QChessGameData {
  return {
    position: {
      startingFen: gameData.position.startingFen,
      ...(gameData.position.setupMoves ? { setupMoves: [...gameData.position.setupMoves] } : {}),
      history: [...gameData.position.history],
      ...(gameData.position.endingMeasurement
        ? { endingMeasurement: gameData.position.endingMeasurement.map((m) => ({ ...m })) }
        : {}),
      ...(gameData.position.rulesVersion !== undefined ? { rulesVersion: gameData.position.rulesVersion } : {})
    },
    board: {
      pieces: [...gameData.board.pieces],
      probabilities: [...gameData.board.probabilities],
      ply: gameData.board.ply,
      fiftyCount: gameData.board.fiftyCount,
      fiftyPieceCount: gameData.board.fiftyPieceCount,
      castleFlags: gameData.board.castleFlags,
      enPassantSquare: gameData.board.enPassantSquare,
      repetitionPositions: [...gameData.board.repetitionPositions]
    }
  };
}

const FEN_PIECE_CHARS = "KQRBNPkqrbnp";

/**
 * The FEN of a classical board: every square empty or certain.
 *
 * Throws on a quantum board. A FEN has no way to say "half a knight", so
 * writing one for a superposed piece would record it as fully present and
 * lose the position (see "Position Representation" in CLAUDE.md). A quantum
 * position is its starting FEN plus moves: use gameDataToPositionString.
 * For a picture of a quantum board that nothing will replay, call
 * lossyBoardSnapshotFen and say so at the call site.
 */
export function classicalBoardToFen(board: QChessBoardState): string {
  for (let sq = 0; sq < BOARD_SQUARES; sq++) {
    const p = board.probabilities[sq];
    if (isSuperposed(p)) {
      throw new Error(
        `classicalBoardToFen: ${indexToSquareName(sq)} holds probability ${p}. ` +
        "A quantum position is its starting FEN plus moves; use gameDataToPositionString, " +
        "or lossyBoardSnapshotFen for a display-only picture."
      );
    }
  }
  return boardFen(board);
}

/**
 * A FEN-shaped picture of any board, quantum or not. LOSSY: every piece the
 * board shows is written as present, so both halves of a split knight appear
 * as two knights. Only for display fallbacks that nothing replays; never a
 * position to start a game or engine from.
 */
export function lossyBoardSnapshotFen(board: QChessBoardState): string {
  return boardFen(board);
}

function boardFen(board: QChessBoardState): string {
  const rows: string[] = [];
  for (let rank = 7; rank >= 0; rank--) {
    let row = "";
    let empty = 0;
    for (let file = 0; file < 8; file++) {
      const idx = rank * 8 + file;
      const piece = board.pieces[idx];
      if (piece === "." || !FEN_PIECE_CHARS.includes(piece)) {
        empty++;
      } else {
        if (empty > 0) { row += empty; empty = 0; }
        row += piece;
      }
    }
    if (empty > 0) row += empty;
    rows.push(row);
  }

  const activeColor = board.ply % 2 === 0 ? "w" : "b";

  let castling = "";
  if (board.castleFlags & 1) castling += "K";
  if (board.castleFlags & 2) castling += "Q";
  if (board.castleFlags & 4) castling += "k";
  if (board.castleFlags & 8) castling += "q";
  if (!castling) castling = "-";

  let ep = "-";
  if (board.enPassantSquare >= 0 && board.enPassantSquare < 64) {
    const file = String.fromCharCode(97 + (board.enPassantSquare % 8));
    const rank = Math.floor(board.enPassantSquare / 8) + 1;
    ep = `${file}${rank}`;
  }

  const halfmove = board.fiftyCount;
  const fullmove = Math.floor(board.ply / 2) + 1;

  return `${rows.join("/")} ${activeColor} ${castling} ${ep} ${halfmove} ${fullmove}`;
}

/**
 * One key per position for caches and change detection: equal keys when
 * two positions agree on every field a replay reads (the starting FEN, the
 * setup and game moves, the ending measurement's outcomes and the rules
 * version), different keys otherwise. It is not a position string, and
 * nothing parses it. The mapped type makes a new QChessPosition field a
 * compile error here until the key covers it.
 */
export function positionIdentity(position: QChessPosition): string {
  const fields: { [K in keyof Required<QChessPosition>]: string } = {
    startingFen: position.startingFen,
    setupMoves: (position.setupMoves ?? []).join(" "),
    history: position.history.join(" "),
    endingMeasurement: (position.endingMeasurement ?? []).map((m) => `${m.square}:${m.outcome}`).join(" "),
    rulesVersion: position.rulesVersion ?? "",
  };
  return JSON.stringify(fields);
}

/**
 * The position string of a position, the one writer of the format:
 *   "position fen <startingFen> [setup <m> ...] [moves <m> ...]"
 * An empty part is left out. The SDK specification defines the format
 * (docs/papers/qc-sdk, "The position string") and parsePositionString
 * reads it back. A position string doesn't carry an ending measurement's
 * outcomes or the rules version: a caller that needs them keeps the
 * QChessPosition or writes a PGN record.
 */
export function positionToString(position: QChessPosition): string {
  const { startingFen, setupMoves, history } = position;
  const parts = [`position fen ${startingFen}`];
  if (setupMoves?.length) {
    parts.push(`setup ${setupMoves.join(" ")}`);
  }
  if (history.length > 0) {
    parts.push(`moves ${history.join(" ")}`);
  }
  return parts.join(" ");
}

/** The position string of a game: positionToString of its position. */
export function gameDataToPositionString(gameData: QChessGameData): string {
  return positionToString(gameData.position);
}

const POSITION_KEYWORDS: ReadonlySet<string> = new Set(["position", "fen", "setup", "moves"]);

/**
 * Read a position string into a QChessPosition, the one reader of the
 * format positionToString writes:
 *   "[position] [fen] <fen> [setup <m> ...] [moves <m> ...]"
 * The grammar is the SDK specification's (docs/papers/qc-sdk, "The
 * position string"). The leading "position" and "fen" are optional, so a
 * FEN alone is a position string with no moves. The keywords are lower
 * case, as the specification writes them, and each of "setup" and "moves"
 * appears once at most, "setup" first. There is no "startpos": the usual
 * start is written as its FEN. After "fen" the FEN may have fewer than 6
 * fields; without it the FEN must be one fenToGameData reads, so that text
 * which isn't a position string isn't taken for a FEN.
 *
 * Returns null for text that isn't a position string: no FEN, or a keyword
 * in another case, out of order or repeated.
 *
 * Use with QCEngine.initializeFromPosition() to load a position copied
 * straight from the app (setup moves and history included).
 */
export function parsePositionString(str: string): QChessPosition | null {
  const tokens = str.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  if (tokens[i] === "position") i++;
  const namedFen = tokens[i] === "fen";
  if (namedFen) i++;

  const fenParts: string[] = [];
  const setupMoves: string[] = [];
  const history: string[] = [];
  let part = fenParts;
  for (const token of tokens.slice(i)) {
    if (token === "setup" && part === fenParts) {
      part = setupMoves;
    } else if (token === "moves" && part !== history) {
      part = history;
    } else if (POSITION_KEYWORDS.has(token.toLowerCase())) {
      // A keyword out of its place or in another case is neither a FEN
      // field nor a move: the text is not a position string.
      return null;
    } else {
      part.push(token);
    }
  }
  if (fenParts.length === 0) return null;
  const startingFen = fenParts.join(" ");
  if (!namedFen && !fenToGameData(startingFen)) return null;

  return {
    startingFen,
    ...(setupMoves.length > 0 ? { setupMoves } : {}),
    history,
  };
}

/**
 * A FEN's en passant field as a square, -1 for "-", or null when it names a
 * square no two-square advance could have passed (rules 1.0, En passant).
 * The side not to move made the advance, so the square is on the third rank
 * with Black to move or the sixth with White to move. It is empty, that
 * side's pawn stands on the square in front of it, and the square the pawn
 * started from is empty. Any other field is refused, not dropped: a starting
 * position that names an impossible en passant square is not a position.
 */
function fenEnPassantSquare(field: string, activeColor: string, pieces: readonly string[]): number | null {
  if (field === "-") return -1;
  if (!/^[a-h][1-8]$/.test(field)) return null;
  const square = squareNameToIndex(field);
  const rank = Math.floor(square / 8);
  const whiteAdvanced = activeColor === "b";
  if (rank !== (whiteAdvanced ? 2 : 5)) return null;
  const forward = whiteAdvanced ? 8 : -8;
  return pieces[square] === "."
    && pieces[square + forward] === (whiteAdvanced ? "P" : "p")
    && pieces[square - forward] === "."
    ? square
    : null;
}

/**
 * The ply a FEN's side to move and fullmove fields give: White's move in
 * fullmove n has ply 2(n-1), Black's one more. A missing or unreadable
 * fullmove field reads as 1.
 */
function fenFieldsPly(activeColor: string, fullmoveField: string | undefined): number {
  const fullmove = Number(fullmoveField) || 1;
  return (fullmove - 1) * 2 + (activeColor === "b" ? 1 : 0);
}

/**
 * A position's ply from its starting FEN: the FEN's ply plus one for each
 * history move. Setup moves don't count (the board's ply goes back to the
 * FEN's after them). This is the ply the position's next move gets, the
 * board's `ply` once the position is replayed.
 */
export function positionPly(position: Pick<QChessPosition, "startingFen" | "history">): number {
  const parts = position.startingFen.trim().split(/\s+/);
  return fenFieldsPly(parts[1] ?? "w", parts[5]) + position.history.length;
}

export function fenToGameData(fen: string): QChessGameData | null {
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 1) return null;

  const ranks = parts[0].split("/");
  if (ranks.length !== 8) return null;

  const pieces: string[] = new Array(BOARD_SQUARES).fill(".");
  const probabilities: number[] = new Array(BOARD_SQUARES).fill(0);

  for (let r = 0; r < 8; r++) {
    const rank = 7 - r;
    let file = 0;
    for (const ch of ranks[r]) {
      if (ch >= "1" && ch <= "8") {
        file += Number(ch);
      } else if (FEN_PIECE_CHARS.includes(ch)) {
        if (file >= 8) return null;
        const idx = rank * 8 + file;
        pieces[idx] = ch;
        probabilities[idx] = 1;
        file++;
      } else {
        return null;
      }
    }
    if (file !== 8) return null;
  }

  const activeColor = parts[1] ?? "w";

  let castleFlags = 0;
  const castling = parts[2] ?? "-";
  if (castling.includes("K")) castleFlags |= 1;
  if (castling.includes("Q")) castleFlags |= 2;
  if (castling.includes("k")) castleFlags |= 4;
  if (castling.includes("q")) castleFlags |= 8;

  const enPassantSquare = fenEnPassantSquare(parts[3] ?? "-", activeColor, pieces);
  if (enPassantSquare === null) return null;

  const fiftyCount = Number(parts[4]) || 0;
  const computedPly = fenFieldsPly(activeColor, parts[5]);

  const fiftyPieceCount = totalPieceCount(probabilities);

  const data: QChessGameData = {
    position: {
      startingFen: fen.trim(),
      history: []
    },
    board: {
      pieces,
      probabilities,
      ply: computedPly,
      fiftyCount,
      fiftyPieceCount,
      castleFlags,
      enPassantSquare,
      repetitionPositions: []
    }
  };
  data.board.repetitionPositions = [repetitionKey(data.board)];
  return data;
}
