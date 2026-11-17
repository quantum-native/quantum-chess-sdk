import { fenToGameData } from "./core";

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
