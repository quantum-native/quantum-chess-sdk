// Reading a start the caller gives: the one check playMatch and the
// explorers share before the start is replayed.

import { CLASSICAL_START_FEN, fenToGameData, parsePositionString, type QChessPosition } from "./core";

import { QCRefusalError } from "./refusal";

/** A position as a QChessPosition, or a position string (a FEN alone is one). */
export type PositionInput = string | QChessPosition;

/**
 * A caller's start as a QChessPosition; omitted, the classical start. A
 * position string is read as the rules write one, and a FEN alone as the
 * classical position it describes, with no moves. That is never a quantum
 * position: a FEN can't say a piece is partly there, and a quantum start is
 * written as a position string with its setup moves. A string that doesn't
 * read, or a FEN that doesn't (startFenReads), throws the QCRefusalError
 * "bad_start". Whether the start's moves replay is the engine's to say.
 */
export function readStart(input: PositionInput | undefined): QChessPosition {
  if (input === undefined) return { startingFen: CLASSICAL_START_FEN, history: [] };
  const position = typeof input === "string" ? parsePositionString(input) : input;
  if (!position) {
    throw new QCRefusalError(
      "bad_start",
      `could not read the position "${input}"; expected a FEN or "position fen <fen> [setup ...] [moves ...]"`,
    );
  }
  if (!startFenReads(position.startingFen)) {
    throw new QCRefusalError("bad_start", `could not read the start position's FEN "${position.startingFen}"`);
  }
  return position;
}


/**
 * Whether a start position's FEN reads: six fields, a board of eight ranks
 * of eight squares, side to move w or b, castling "-" or KQkq in that order
 * with none repeated, an en passant square on rank 3 or 6 or "-", a halfmove
 * clock of 0 or more and a move number of 1 or more. A start whose FEN
 * doesn't read is refused as bad_start.
 */
export function startFenReads(fen: string): boolean {
  const fields = fen.trim().split(/\s+/);
  if (fields.length !== 6) return false;
  const [, side, castling, enPassant, halfmove, fullmove] = fields;
  return (
    /^[wb]$/.test(side) &&
    /^(-|K?Q?k?q?)$/.test(castling) && castling !== "" &&
    /^(-|[a-h][36])$/.test(enPassant) &&
    /^\d+$/.test(halfmove) &&
    /^\d+$/.test(fullmove) && Number(fullmove) >= 1 &&
    fenToGameData(fen) !== null
  );
}
