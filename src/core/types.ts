export const BOARD_SQUARES = 64;

export enum MoveType {
  Unspecified = 0,
  Jump = 2,
  Slide = 3,
  SplitJump = 4,
  SplitSlide = 5,
  MergeJump = 6,
  MergeSlide = 7,
  PawnCapture = 10,
  PawnEnPassant = 11,
  KingSideCastle = 12,
  QueenSideCastle = 13
}

export enum MoveVariant {
  Unspecified = 0,
  Basic = 1,
  Excluded = 2,
  Capture = 3
}

export enum MoveCode {
  Fail = 0,
  Success = 1,
  WhiteWin = 2,
  BlackWin = 3,
  MutualWin = 4,
  Draw = 5
}

export interface QChessMove {
  square1: number;
  square2: number;
  square3: number;
  type: MoveType;
  variant: MoveVariant;
  doesMeasurement: boolean;
  measurementOutcome: number;
  promotionPiece: number;
  /**
   * Phase rotation rider, in quarter turns (pi/2) in [0, 4): applied to the
   * moving piece's destination square(s) after the move unitary, or to the
   * source before a split. Absent or 0 means no rotation. Alchemy League
   * allows whole quarters (`.p90`, `.p180`, `.p270`); Universal QC any whole
   * degree (`.p<k>`).
   */
  phaseQuarters?: number;
  /**
   * Split strength (Universal QC): the share of the piece a split sends to
   * square2, the first square picked, when it starts on one square and both
   * targets are empty. A merge at a share undoes the split at that share.
   * Absent means the standard 0.5. Serialized as `.s<n>` in whole percent, so
   * `.s1` is 1%. The engine plays it as a first iSwap of fraction
   * (2/pi) asin(sqrt(share)) (qc-core splitShareToIswapFraction).
   */
  splitShare?: number;
}

/**
 * The identity of a quantum chess position — the source of truth.
 * This is everything needed to reconstruct the full quantum state
 * by replaying the history through the quantum simulator.
 */
export interface QChessPosition {
  /** The classical starting position (FEN) before any moves. */
  startingFen: string;
  /**
   * Setup moves that create the initial quantum state (superposition, entanglement)
   * before gameplay begins. These are replayed to build quantum state but do not
   * count as game moves. After replay, the engine resets ply to match the FEN's
   * active color, clears en passant, and resets the fifty-move counter.
   *
   * The FEN's active color determines whose turn it is at game start,
   * regardless of how many setup moves there are.
   */
  setupMoves?: string[];
  /** Game move strings played from the position after setup. */
  history: string[];
  /**
   * The whole-board measurement that ended the game under the fifty-move or
   * repetition rule: every square measured, in the order measured, with its
   * outcome. The outcomes are random, so they are part of the record the way
   * a move's `.m` outcome is. Absent on a game that did not end that way.
   */
  endingMeasurement?: EndingMeasurement[];
  /**
   * The rules version the record says it was played under (its QCRules
   * tag, or a correspondence row's version). A replay checks every move's
   * legality only when this is rules 1.0 or later (replayChecksLegality).
   * A position that does not say comes from before the rules were
   * versioned, or was built from moves already checked when played; its
   * moves replay as recorded.
   */
  rulesVersion?: string;
}

/** One square of an ending measurement: 1 = a piece is there, 0 = empty. */
export interface EndingMeasurement {
  square: number;
  outcome: 0 | 1;
}

/**
 * Board state derived from the quantum simulation — a display cache.
 * Updated after each move by reading probabilities from the quantum adapter.
 * NEVER use this to initialize or reconstruct quantum state.
 */
export interface QChessBoardState {
  pieces: string[];
  probabilities: number[];
  ply: number;
  fiftyCount: number;
  fiftyPieceCount: number;
  castleFlags: number;
  enPassantSquare: number;
  /**
   * Repetition keys (see `repetitionKey`) of every position since the last
   * move that could not be repeated: one that touched a superposed square,
   * measured, captured, split, merged, castled, moved a pawn or changed
   * castling rights. The current position is last. Three equal keys end the game with a
   * whole-board measurement.
   */
  repetitionPositions: string[];
}

/**
 * Full game state = position identity + board display cache.
 *
 * `position` is the source of truth for quantum state reconstruction.
 * `board` is a derived snapshot for rendering and game logic.
 */
export interface QChessGameData {
  position: QChessPosition;
  board: QChessBoardState;
}
