import {
  enPassantRankFor,
  getFile,
  getPieceColor,
  getRank,
  indexToSquareName,
  isBlackPiece,
  isWhitePiece,
  squareNameToIndex
} from "./board";
import { MoveType, MoveVariant, type QChessGameData, type QChessMove } from "./types";
import { SPLIT_SHARE_ISWAP_FRACTIONS } from "./splitShareTable";

/**
 * The rules paper's notation, one form per kind of move (rules 1.0, Notation):
 *   standard  [P]s[-][v]t[ep][q][.m<k>][.p<k>]
 *   split     [P]s^tu[.s<n>][.p<k>]
 *   merge     [P]st^u[.s<n>][.p<k>]
 * `.p<k>` is a phase of k whole degrees, 1 to 359; `.s<n>` sends n whole
 * percent to the first target, 1 to 99. Both servers, the relay and the
 * correspondence engine, read moves with this reader.
 */
const PIECE = "(?<piece>[pnbrqkPNBRQK]?)";
const SQ = (name: string) => `(?<${name}>[a-h][1-8])`;
const PHASE = String.raw`(?<phase>\.p[1-9]\d{0,2})?`;
const SHARE = String.raw`(?<share>\.s[1-9]\d?)?`;
const STANDARD_MOVE_RE = new RegExp(
  `^${PIECE}${SQ("s")}-?(?<variant>[wx]?)${SQ("t")}(?<ep>ep)?(?<promotion>[nbrqNBRQ])?(?<measure>\\.m[01])?${PHASE}$`
);
const SPLIT_MOVE_RE = new RegExp(`^${PIECE}${SQ("s")}\\^${SQ("t")}${SQ("u")}${SHARE}${PHASE}$`);
const MERGE_MOVE_RE = new RegExp(`^${PIECE}${SQ("s")}${SQ("t")}\\^${SQ("u")}${SHARE}${PHASE}$`);

/** Rider resolution: whole degrees and whole percent. The phase dial and split slider snap to these steps. */
export const PHASE_DEGREES_PER_QUARTER = 90;
export const SPLIT_SHARE_SCALE = 100;
export const STANDARD_SPLIT_SHARE = 0.5;

/** Quarter turns to whole degrees in [0, 360). */
export function phaseQuartersToDegrees(phaseQuarters: number): number {
  const full = 4 * PHASE_DEGREES_PER_QUARTER;
  const deg = Math.round(phaseQuarters * PHASE_DEGREES_PER_QUARTER);
  return ((deg % full) + full) % full;
}

/** Canonical phase value: quarter turns in [0, 4), snapped to a whole degree. */
export function normalizePhaseQuarters(raw: number | undefined): number {
  if (!raw || !Number.isFinite(raw)) return 0;
  return phaseQuartersToDegrees(raw) / PHASE_DEGREES_PER_QUARTER;
}

/** True when the rider is a whole number of quarter turns (Alchemy's dial). */
export function isWholeQuarterPhase(phaseQuarters: number): boolean {
  return phaseQuartersToDegrees(phaseQuarters) % PHASE_DEGREES_PER_QUARTER === 0;
}

/**
 * Canonical split share snapped to 1/SPLIT_SHARE_SCALE, or undefined for the
 * standard split. Throws on a share that snaps to 0 or 1 or is not a number:
 * such a split sends nothing to one square, and every caller that reaches
 * here has already been told the range. The weakest share, 1/SPLIT_SHARE_SCALE,
 * is above PROBABILITY_EPSILON (pinned by test), so the projection after a
 * spellable split from a full square measures neither target.
 */
export function normalizeSplitShare(raw: number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!isSpellableSplitShare(raw)) throw new Error(`Split share ${raw} is outside (0, 1) at 1/${SPLIT_SHARE_SCALE} resolution`);
  const p = Math.round(raw * SPLIT_SHARE_SCALE) / SPLIT_SHARE_SCALE;
  return p === STANDARD_SPLIT_SHARE ? undefined : p;
}

/** Whether a split share snaps to a whole step strictly between 0 and 1. */
export function isSpellableSplitShare(raw: number): boolean {
  if (!Number.isFinite(raw)) return false;
  const n = Math.round(raw * SPLIT_SHARE_SCALE);
  return n >= 1 && n <= SPLIT_SHARE_SCALE - 1;
}

/**
 * The engine's first-iSwap fraction for a split share: a split of a piece on
 * one square, onto two empty squares, sends sin^2(f pi/2) of it to the first
 * square, so f = (2/pi) asin(sqrt(share)). A merge at the fraction undoes the
 * split at it, so the same share means the same thing on a merge. The
 * standard share maps to exactly 0.5.
 *
 * A share the notation spells, n / SPLIT_SHARE_SCALE for n = 1 to 99, reads
 * SPLIT_SHARE_ISWAP_FRACTIONS, the formula's doubles as V8 computes them.
 * JavaScriptCore's asin may round a last bit differently, and a Safari
 * player would then play a different gate from the engine and the servers.
 * Every share a move carries is spelled (parseMoveString, or a rider through
 * normalizeSplitShare); any other share is computed by the formula.
 */
export function splitShareToIswapFraction(share: number): number {
  const n = Math.round(share * SPLIT_SHARE_SCALE);
  if (n >= 1 && n < SPLIT_SHARE_SCALE && n / SPLIT_SHARE_SCALE === share) return SPLIT_SHARE_ISWAP_FRACTIONS[n - 1];
  return splitShareIswapFractionByFormula(share);
}

/**
 * (2/pi) asin(sqrt(share)) on this platform's Math, the standard share
 * exactly 0.5. packages/qc-quantum/scripts/split-share-table.ts writes
 * SPLIT_SHARE_ISWAP_FRACTIONS and the engine's table from it under V8.
 */
export function splitShareIswapFractionByFormula(share: number): number {
  if (share === STANDARD_SPLIT_SHARE) return 0.5;
  return (2 / Math.PI) * Math.asin(Math.sqrt(share));
}

/** The rider suffixes in order: `.s<n>` (percent) then `.p<k>` (degrees). The even split prints no share. */
export function formatRiderSuffix(move: Pick<QChessMove, "type" | "phaseQuarters" | "splitShare">): string {
  // Strength belongs to splits and merges; on any other move it is not
  // spelled, so a stray field can never format into a string the parser refuses.
  const takesStrength =
    move.type === MoveType.SplitJump || move.type === MoveType.SplitSlide ||
    move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide;
  const p = takesStrength ? normalizeSplitShare(move.splitShare) : undefined;
  const split = p === undefined ? "" : `.s${Math.round(p * SPLIT_SHARE_SCALE)}`;
  const deg = move.phaseQuarters ? phaseQuartersToDegrees(move.phaseQuarters) : 0;
  return deg === 0 ? split : `${split}.p${deg}`;
}

function hasExclusivePath(source: number, target: number): boolean {
  const sourceFile = getFile(source);
  const targetFile = getFile(target);
  const sourceRank = getRank(source);
  const targetRank = getRank(target);
  const fileDelta = targetFile - sourceFile;
  const rankDelta = targetRank - sourceRank;

  if (fileDelta === 0 && rankDelta === 0) {
    return false;
  }

  const absFileDelta = Math.abs(fileDelta);
  const absRankDelta = Math.abs(rankDelta);
  const isLine = fileDelta === 0 || rankDelta === 0 || absFileDelta === absRankDelta;
  if (!isLine) {
    return false;
  }

  return Math.max(absFileDelta, absRankDelta) > 1;
}

/**
 * Squares strictly between source and target along a rook/bishop line, in
 * order from source to target. Empty when the squares do not share a line or
 * are adjacent — the same geometry hasExclusivePath answers true/false for.
 * These are the squares a Slide move's exclusion measurement can interrogate.
 */
export function slidePathSquares(source: number, target: number): number[] {
  if (!hasExclusivePath(source, target)) return [];
  const fileStep = Math.sign(getFile(target) - getFile(source));
  const rankStep = Math.sign(getRank(target) - getRank(source));
  const step = rankStep * 8 + fileStep;
  const squares: number[] = [];
  for (let sq = source + step; sq !== target; sq += step) squares.push(sq);
  return squares;
}

function parseVariant(raw: string): MoveVariant {
  if (raw === "x") {
    return MoveVariant.Capture;
  }
  if (raw === "w") {
    return MoveVariant.Excluded;
  }
  return MoveVariant.Basic;
}

function inferStandardVariant(sourcePiece: string, targetPiece: string): MoveVariant {
  if (targetPiece === "." || targetPiece === sourcePiece) {
    return MoveVariant.Basic;
  }
  if ((isWhitePiece(sourcePiece) && isBlackPiece(targetPiece)) || (isBlackPiece(sourcePiece) && isWhitePiece(targetPiece))) {
    return MoveVariant.Capture;
  }
  return MoveVariant.Excluded;
}

function inferPawnForwardVariant(sourcePiece: string, targetPiece: string): MoveVariant {
  return targetPiece === "." || targetPiece === sourcePiece ? MoveVariant.Basic : MoveVariant.Excluded;
}

/**
 * Whether a king's move is castling: the two-file step from its starting
 * square, e1 for White and e8 for Black (rules, Castling). A two-file step
 * from anywhere else is a plain king move, which legality refuses; read as a
 * castle it would name rook squares off the board ("c1-a1" puts the rook on
 * a1-4).
 */
function isCastleStep(piece: string, square1: number, square2: number): boolean {
  if (piece !== "K" && piece !== "k") return false;
  const start = piece === "K" ? 4 : 60;
  return square1 === start && (square2 === start + 2 || square2 === start - 2);
}

function inferCastleVariant(square1: number, square2: number, sourcePiece: string, gameData: QChessGameData): MoveVariant {
  const rookPiece = isWhitePiece(sourcePiece) ? "R" : "r";
  const target1Piece = gameData.board.pieces[square2];
  const target2Square = square2 > square1 ? square1 + 1 : square1 - 1;
  const target2Piece = gameData.board.pieces[target2Square];
  return target1Piece !== "." || (target2Piece !== "." && target2Piece !== rookPiece) ? MoveVariant.Excluded : MoveVariant.Basic;
}

function inferMoveVariant(piece: string, square1: number, square2: number, gameData?: QChessGameData): MoveVariant {
  if (!gameData || piece === ".") {
    return MoveVariant.Basic;
  }
  const targetPiece = gameData.board.pieces[square2];
  const sourcePiece = gameData.board.pieces[square1] === "." ? piece : gameData.board.pieces[square1];
  const pieceType = sourcePiece.toLowerCase();
  if (pieceType === "p" && getFile(square1) === getFile(square2)) {
    return inferPawnForwardVariant(sourcePiece, targetPiece);
  }
  if (isCastleStep(sourcePiece, square1, square2)) {
    return inferCastleVariant(square1, square2, sourcePiece, gameData);
  }
  return inferStandardVariant(sourcePiece, targetPiece);
}

/**
 * Whether the board makes this pawn move en passant: a diagonal step onto the
 * en passant square, by a pawn of the side that did not make the two-square
 * advance (enPassantRankFor, rule D3). The advancing side's own pawn stepping
 * onto that square is a plain capture. The board decides, not the move
 * string, so a client that sends `e5d6` and one that sends `e5d6ep` name the
 * same move.
 */
function isEnPassantOnBoard(piece: string, source: number, target: number, gameData?: QChessGameData): boolean {
  const color = getPieceColor(piece);
  return piece.toLowerCase() === "p"
    && color !== null
    && getFile(source) !== getFile(target)
    && gameData?.board.enPassantSquare === target
    && getRank(target) === enPassantRankFor(color);
}

/** Whether `piece` moving to `target` is a pawn reaching its last rank: the only move that names a promotion. */
export function reachesLastRank(piece: string, target: number): boolean {
  if (piece === "P") return getRank(target) === 7;
  if (piece === "p") return getRank(target) === 0;
  return false;
}

function inferStandardMoveType(piece: string, square1: number, square2: number, isEnPassant: boolean): MoveType {
  const pieceType = piece.toLowerCase();
  if (pieceType === "p") {
    const forward = piece >= "A" && piece <= "Z" ? 8 : -8;
    if (isEnPassant) {
      return MoveType.PawnEnPassant;
    }
    if (square2 === square1 + forward) {
      return MoveType.Jump;
    }
    if (square2 === square1 + 2 * forward) {
      return MoveType.Slide;
    }
    return MoveType.PawnCapture;
  }

  if (isCastleStep(piece, square1, square2)) {
    return square2 > square1 ? MoveType.KingSideCastle : MoveType.QueenSideCastle;
  }
  if (pieceType === "k" || pieceType === "n") {
    return MoveType.Jump;
  }
  return hasExclusivePath(square1, square2) ? MoveType.Slide : MoveType.Jump;
}

/**
 * Build a QChessMove directly from square indices, bypassing string/regex parsing.
 * For standard moves only (not splits/merges — those use parseMoveString).
 * ~100x faster than parseMoveString for the hot path in AI search.
 */
/**
 * The variant of the standard move from `source` to `target` on this board,
 * Basic, Excluded or Capture: the one buildStandardMoveFromSquares gives it.
 */
export function standardMoveVariant(gameData: QChessGameData, source: number, target: number): MoveVariant {
  return inferMoveVariant(gameData.board.pieces[source], source, target, gameData);
}

export function buildStandardMoveFromSquares(
  source: number,
  target: number,
  gameData: QChessGameData
): QChessMove {
  const piece = gameData.board.pieces[source];
  const type = inferStandardMoveType(piece, source, target, isEnPassantOnBoard(piece, source, target, gameData));
  const variant = standardMoveVariant(gameData, source, target);

  // square3 for en passant: the captured pawn's square
  let square3 = -1;
  if (type === MoveType.PawnEnPassant) {
    const forward = piece >= "A" && piece <= "Z" ? 8 : -8;
    square3 = target - forward;
  }

  return {
    square1: source,
    square2: target,
    square3,
    type,
    variant,
    doesMeasurement: false,
    measurementOutcome: 0,
    promotionPiece: 0
  };
}

export function parseMoveString(moveString: string, gameData?: QChessGameData): QChessMove | null {
  const text = moveString.trim();
  const split = SPLIT_MOVE_RE.exec(text);
  const merge = split ? null : MERGE_MOVE_RE.exec(text);
  const standard = split || merge ? null : STANDARD_MOVE_RE.exec(text);
  const g = (split ?? merge ?? standard)?.groups;
  if (!g) {
    return null;
  }

  const square1 = squareNameToIndex(g.s);
  const square2 = squareNameToIndex(g.t);
  let square3 = g.u ? squareNameToIndex(g.u) : -1;
  const isSplit = split !== null;
  const isMerge = merge !== null;
  // A piece letter is the letter of the piece on the source square, upper
  // case for White and lower case for Black (rules 1.0, Notation). Without a
  // board there is nothing to check it against, and the squares carry the
  // move either way.
  if (g.piece && gameData && gameData.board.pieces[square1] !== g.piece) {
    return null;
  }
  const piece = gameData?.board.pieces[square1] || ".";
  const explicitVariant = g.variant;
  let variant = parseVariant(explicitVariant);
  const doesMeasurement = Boolean(g.measure);
  const measurementOutcome = g.measure === ".m1" ? 1 : 0;
  const promotionPiece = g.promotion ? g.promotion.charCodeAt(0) : 0;
  let splitShare: number | undefined;
  if (g.share) {
    // `.s<n>` sends n percent to the first square; `.s50` is the even split.
    const n = Number(g.share.slice(2));
    if (n !== STANDARD_SPLIT_SHARE * SPLIT_SHARE_SCALE) splitShare = n / SPLIT_SHARE_SCALE;
  }
  let phaseQuarters = 0;
  if (g.phase) {
    const deg = Number(g.phase.slice(2));
    if (deg >= 4 * PHASE_DEGREES_PER_QUARTER) return null;
    phaseQuarters = deg / PHASE_DEGREES_PER_QUARTER;
  }

  let type: MoveType;
  if (isSplit) {
    type = hasExclusivePath(square1, square2) || hasExclusivePath(square1, square3) ? MoveType.SplitSlide : MoveType.SplitJump;
  } else if (isMerge) {
    type = hasExclusivePath(square1, square3) || hasExclusivePath(square2, square3) ? MoveType.MergeSlide : MoveType.MergeJump;
  } else {
    const enPassantOnBoard = isEnPassantOnBoard(piece, square1, square2, gameData);
    if (gameData) {
      // With a board, the string may only spell the move the board makes:
      // its variant letter, its ep and its promotion letter must agree.
      const boardVariant = inferMoveVariant(piece, square1, square2, gameData);
      if (explicitVariant && variant !== boardVariant) return null;
      if (g.ep && !enPassantOnBoard) return null;
      if (promotionPiece && !reachesLastRank(piece, square2)) return null;
      variant = boardVariant;
    }
    type = inferStandardMoveType(piece, square1, square2, Boolean(g.ep) || enPassantOnBoard);
  }

  if (type === MoveType.PawnEnPassant && square3 === -1) {
    const forward = piece >= "A" && piece <= "Z" ? 8 : -8;
    square3 = square2 - forward;
  }

  return {
    square1,
    square2,
    square3,
    type,
    variant,
    doesMeasurement,
    measurementOutcome,
    promotionPiece,
    phaseQuarters,
    ...(splitShare !== undefined ? { splitShare } : {})
  };
}

function variantToString(variant: MoveVariant): string {
  if (variant === MoveVariant.Capture) {
    return "x";
  }
  if (variant === MoveVariant.Excluded) {
    return "w";
  }
  return "";
}

/** `moveString`'s leading piece letter, its source square and the rest, or null. */
function splitAtSource(moveString: string): { letter: string; source: string; rest: string } | null {
  const m = /^([KQRBNPkqrbnp]?)([a-h][1-8])(.*)$/.exec(moveString.trim());
  return m ? { letter: m[1], source: m[2], rest: m[3] } : null;
}

/** A letter in the case of the piece on `source`: upper for White, lower for Black. */
function moversCase(gameData: QChessGameData, source: string, letter: string): string {
  return isWhitePiece(gameData.board.pieces[squareNameToIndex(source)]) ? letter.toUpperCase() : letter.toLowerCase();
}

/**
 * `moveString` with its promotion letter in the case of the piece on its
 * source square on `gameData`: a7-a8Q for White, g2-g1n for Black (rules
 * 1.0, Promotion). A move choice names its promotion piece in lower case, so
 * the wire strings clients send are put in this form before they are read
 * and recorded. A string with no promotion letter comes back as it was.
 */
export function promotionInMoversCase(gameData: QChessGameData, moveString: string): string {
  const parts = splitAtSource(moveString);
  if (!parts) return moveString;
  const rest = parts.rest.replace(/^(-?[wx]?[a-h][1-8](?:ep)?)([nbrqNBRQ])/,
    (_all, head: string, letter: string) => `${head}${moversCase(gameData, parts.source, letter)}`);
  return `${parts.letter}${parts.source}${rest}`;
}

/**
 * `moveString` with its piece letter and promotion letter in the mover's
 * case: Nb1-c3 and a7-a8Q for White, ng8-f6 and g2-g1n for Black (rules 1.0,
 * Notation and Promotion). The reader takes a piece letter only in the
 * mover's case. The unchecked replay rewrites an older record this way; a
 * checked record that needs it is refused.
 */
export function lettersInMoversCase(gameData: QChessGameData, moveString: string): string {
  const promoted = promotionInMoversCase(gameData, moveString);
  const parts = splitAtSource(promoted);
  if (!parts || !parts.letter) return promoted;
  return `${moversCase(gameData, parts.source, parts.letter)}${parts.source}${parts.rest}`;
}

export function formatMoveString(move: QChessMove): string {
  const s1 = indexToSquareName(move.square1);
  const s2 = indexToSquareName(move.square2);
  const variant = variantToString(move.variant);
  const measure = move.doesMeasurement ? `.m${move.measurementOutcome}` : "";
  const riders = formatRiderSuffix(move);
  const promotion = move.promotionPiece ? String.fromCharCode(move.promotionPiece) : "";

  // A split or merge never measures and has no variant letter (see the
  // grammar above), so neither is written.
  if (move.type === MoveType.SplitJump || move.type === MoveType.SplitSlide) {
    const s3 = indexToSquareName(move.square3);
    return `${s1}^${s2}${s3}${riders}`;
  }
  if (move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide) {
    const s3 = indexToSquareName(move.square3);
    return `${s1}${s2}^${s3}${riders}`;
  }
  return `${s1}${variant}${s2}${promotion}${measure}${riders}`;
}
