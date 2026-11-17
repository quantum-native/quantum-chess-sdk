import type {
  EndingMeasurement,
  MoveType,
  MoveVariant,
  QChessGameData,
  QChessPosition,
  RulesConfig,
  TimeControlConfig,
  PlayerControl
} from "./core";

// ---------------------------------------------------------------------------
// Engine view (read-only game state snapshot)
// ---------------------------------------------------------------------------

/** Read-only game state snapshot provided to players each turn. */
export interface QCEngineView {
  /** Current board state: pieces, probabilities, ply, castle flags, en passant. */
  gameData: Readonly<QChessGameData>;

  /** Which color is to move. */
  sideToMove: "white" | "black";

  /** All legal moves for the side to move. */
  legalMoves: QCLegalMoveSet;

  /** Move history for the current game. */
  moveHistory: readonly QCMoveRecord[];

  /**
   * The ruleset by name, as a record's QCRuleset tag gives it: "split merge"
   * for standard play, "" for standard moves alone (rulesForRuleset reads it).
   */
  ruleset: string;

  /** Whether quantum rules are enabled for this game. */
  quantumEnabled: boolean;

  /** Game rules configuration. */
  rules: Readonly<RulesConfig>;

  /**
   * Every pair of squares in superposition, with their joint occupancy and
   * relative phase: what the board's entanglement and phase rings draw for
   * a human player, given whole. Read on first access (a read costs one
   * simulator query per pair), and only while the position is the one the
   * view was made at; after a move or undo it throws, so take a new view.
   */
  readonly pairs: readonly QCSquarePair[];
}

/**
 * Two squares in superposition, a < b, read from the quantum state. The
 * board's own probabilities are the marginals: P(a occupied) = p10 + p11.
 * The joint tells what the marginals can't: p11 = 0 says the two are never
 * both occupied (one piece split across them, say), and the covariance
 * p11 - P(a) P(b) is what the board's rings colour.
 */
export interface QCSquarePair {
  a: number;
  b: number;
  /** Both empty. */
  p00: number;
  /** Only b occupied. */
  p01: number;
  /** Only a occupied. */
  p10: number;
  /** Both occupied. */
  p11: number;
  /**
   * The relative phase between "a occupied, b empty" and "a empty, b
   * occupied", in radians, with the coherence's magnitude; null where there
   * is no coherence to read (below the rules' ε, PROBABILITY_EPSILON).
   */
  phase: { radians: number; magnitude: number } | null;
}

// ---------------------------------------------------------------------------
// Legal moves
// ---------------------------------------------------------------------------

/** Legal moves organized by category. */
export interface QCLegalMoveSet {
  /** All legal standard moves (jump, slide, captures, castling, promotion). */
  standard: QCMoveOption[];

  /** All legal split moves (quantum superposition). */
  splits: QCSplitOption[];

  /** All legal merge moves (quantum recombination). */
  merges: QCMergeOption[];

  /** How many entries the three lists hold; a promotion counts once. */
  count: number;

  /**
   * Every legal move as a move object, ready to return from chooseMove or
   * pass to apply: the standard moves, a promotion once for each piece it
   * can become, then the splits and the merges. With promotions it has more
   * entries than `count`.
   */
  choices: QCMoveChoice[];
}

/** A single legal standard move. */
export interface QCMoveOption {
  /** Source square (0-63, a1=0, h8=63). */
  from: number;

  /** Target square. */
  to: number;

  /** Move type (Jump, Slide, PawnCapture, etc). */
  type: MoveType;

  /** Move variant (Basic, Excluded, Capture). */
  variant: MoveVariant;

  /**
   * Whether the move has a measurement in the rules' Table 1: a capture or an
   * excluded move (pawn captures, en passant other than basic and excluded
   * castling included). The engine records its outcome, `.m1` or `.m0`, even
   * when that outcome was certain.
   */
  measures: boolean;

  /**
   * Whether that measurement can go either way from this position: some
   * square it reads is neither empty nor full. A search that weighs both
   * outcomes (outcome "m1" and "m0") branches on this; a move
   * with `measures` but not `outcomeUncertain` has one outcome.
   */
  outcomeUncertain: boolean;

  /** The piece being moved (e.g. "P", "n", "Q"). */
  piece: string;

  /** For promotion moves, the set of valid promotion pieces. */
  promotionChoices?: string[];

  /** Human-readable notation (e.g. "e2-e4", "Nb1-c3"). */
  notation: string;
}

/**
 * A legal split (superposition) move. The targets are ordered: the share
 * goes to targetA first, so `b1^a3c3` and `b1^c3a3` are different moves
 * whenever a target already holds amplitude. The legal set lists both orders
 * then, and one order when both targets are empty and the two are the same.
 */
export interface QCSplitOption {
  from: number;
  targetA: number;
  targetB: number;
  type: MoveType.SplitJump | MoveType.SplitSlide;
  piece: string;
  notation: string;
}

/**
 * A legal merge (recombination) move. The sources are ordered: `a3c3^b1`
 * inverts the split `b1^a3c3` and `c3a3^b1` inverts `b1^c3a3`, and the two
 * leave different positions unless the sources hold equal amplitudes. The
 * legal set lists both orders.
 */
export interface QCMergeOption {
  sourceA: number;
  sourceB: number;
  to: number;
  type: MoveType.MergeJump | MoveType.MergeSlide;
  piece: string;
  notation: string;
}

// ---------------------------------------------------------------------------
// Move records and choices
// ---------------------------------------------------------------------------

/** Record of a completed move. */
export interface QCMoveRecord {
  /** Move string in internal notation (e.g. "e2-e4", "e2^e3e4"). */
  moveString: string;

  /** Ply at which this move was played. */
  ply: number;

  /** Whether a quantum measurement occurred. */
  wasMeasurement: boolean;

  /**
   * If measured, whether the measurement passed. False is a failed move: the
   * measurement blocked it and the turn passed (the record's `.m0`).
   */
  measurementPassed?: boolean;

  /**
   * If measured, the chance it had of passing, read exactly from the state
   * before the move (exactPassProbability). Set by the match runner for the
   * moves of a match and by QCEnv.step; absent from moves played straight on
   * an engine.
   */
  measurementPassProbability?: number;

  /**
   * Whether the moving piece was in superposition (source-square probability
   * below 1) when this move was played. Standard moves only; absent means
   * unknown. Feeds the Cheshire Cat feat and the Superposition Strike
   * achievement.
   */
  moverWasSuperposed?: boolean;

  /**
   * The piece symbol the applied move took: the piece standing on the target
   * square before the move (the pawn removed by en passant). Absent when the
   * move captured nothing. Feeds game-end classification (a king here means
   * the game ended by capture, not collapse) and the Tunneling feat.
   */
  capturedPiece?: string;

  /**
   * The move was a slide whose path crossed at least one superposed piece
   * and whose exclusion measurement let the mover through. Feeds the
   * Tunneling feat: sliding through a piece in superposition.
   */
  slidThroughSuperposed?: boolean;

  /** Piece probabilities after this move (64 floats). */
  probabilitiesAfter?: number[];
}

/**
 * Which code path produced an AI's move. "engine" is the search's own best
 * move; everything else is the adapter stepping in, and the reason says why.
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
  | "custom";         // a community AI

/** How an AI arrived at its move. Optional; human moves carry none. */
export interface QCMoveMeta {
  source: QCMoveSource;
  /** Identifier-shaped, at most 32 chars: why a non-engine source was used. */
  reason?: string;
  /** Depth the search completed. */
  depth?: number;
  /** Search score in centipawns, white's point of view. */
  scoreCp?: number;
  /** Engine search wall time, ms: from `go` to the move line. */
  engineMs?: number;
  /** King-capture chance of the played move as the guard measured it, 0..1. */
  kingRisk?: number;
  /** For a king_guard move: the king-capture chance of the move the search picked and the guard refused, 0..1. */
  engineKingRisk?: number;
}

/** A player's move choice. One of three shapes depending on move type. */
export type QCMoveChoice =
  | { type: "standard"; from: number; to: number; promotion?: string; phaseDegrees?: number; meta?: QCMoveMeta }
  | { type: "split"; from: number; targetA: number; targetB: number; phaseDegrees?: number; sharePercent?: number; meta?: QCMoveMeta }
  | { type: "merge"; sourceA: number; sourceB: number; to: number; phaseDegrees?: number; sharePercent?: number; meta?: QCMoveMeta };

// The riders are in the notation's own units, so a choice and its move string
// hold the same numbers and nothing is rounded between them.
// phaseDegrees: optional phase rotation of the moving piece, in whole degrees,
// taken modulo 360 (notation `.p<degrees>`). Alchemy League allows multiples
// of 90, Universal QC any whole degree; the engine rejects what the active
// rules forbid, and a phase that isn't a whole number of degrees.
// sharePercent (Universal QC): the share of the piece a split sends to
// targetA, the first square picked, when the piece starts on one square and
// both targets are empty (notation `.s<percent>`), as a whole percent from 1
// to 99. A merge at a share undoes the split at that share. Absent means the
// standard 50. The engine refuses any other value.

// A choice carries no measurement outcome. In play the engine draws it with
// its Born probability; only the code that builds the match may fix it
// (QCMatchConfig.forcedOutcome, QCMatchRunner.forceOutcomeAt, or the server
// through QCMatchConfig.serverAuthority). Anything else a player puts on the
// object it returns is ignored.

/** A measurement outcome the match's owner fixes: "m1" passes, "m0" fails. */
export type QCForcedOutcome = "m0" | "m1";

// ---------------------------------------------------------------------------
// Player interface
// ---------------------------------------------------------------------------

/**
 * Why a call was refused, by the environment, the explorer, a match's start
 * or the bridge, which sends the same word as its error code:
 * - game_over: the game has ended;
 * - illegal_move: the move isn't a legal move of the position under its ruleset;
 * - no_measurement: an outcome was fixed for a move that doesn't measure;
 * - impossible_outcome: the outcome fixed has probability at most epsilon;
 * - size_limit: the move size limit refuses the move (qc-core moveSizeLimit.ts);
 * - bad_start: a start position doesn't read, or its moves don't replay.
 * The explorer never gives bad_start.
 */
export type QCRefusal = "game_over" | "illegal_move" | "no_measurement" | "impossible_outcome" | "size_limit" | "bad_start";

/** The odds of a move's measurement, read from the state before the move. */
export interface QCChance {
  /** Chance the measurement passes and the move goes through. */
  pass: number;
}

/**
 * Search explorer for AI lookahead.
 *
 * Use apply() to try a move, examine the resulting position via view/evaluate,
 * then call undo() to restore and try the next move.
 */
export interface QCExplorer {
  /**
   * Play a move. `outcome` fixes its measurement's outcome, "m1" to
   * pass and "m0" to fail, as QCEnv.step's `outcome` does. A refused move
   * changes nothing and pushes nothing to undo: the result has `success:
   * false` and says why in `refusal`.
   */
  apply(
    choice: QCMoveChoice,
    options?: { outcome?: QCForcedOutcome }
  ): QCExplorerResult;
  /**
   * The move's pass probability in the state now, as QCEnv.chance gives it;
   * null when the move doesn't measure. Refused as QCEnv.chance is, by
   * throwing a QCRefusalError: "game_over" once the game has ended here,
   * "illegal_move" for a move that isn't legal.
   */
  chance(choice: QCMoveChoice): QCChance | null;
  /**
   * Take back the last applied move. False, and nothing changes, at the
   * position the explorer was made at.
   */
  undo(): boolean;
  fork(count?: number): QCExplorer[];
  readonly view: QCEngineView;
  /** The moves applied on this explorer and not undone. 0 on a new explorer and on a new fork. */
  readonly depth: number;
  evaluate(): QCPositionEval;
  sample(count: number): QCSample[];
  /**
   * How the game ended at this position, or null while it goes on. Once it
   * has ended the position has no legal moves and apply() refuses every
   * move; undo() goes back.
   */
  readonly ending: QCExplorerEnding | null;
  /**
   * Destroy this explorer's simulation. The match runner disposes the
   * explorer it hands a player; a player disposes every explorer it forks.
   */
  dispose(): void;
}

export interface QCExplorerResult {
  success: boolean;
  /** Set when `success` is false. */
  refusal?: Exclude<QCRefusal, "bad_start">;
  /** As in the move's record (QCMoveRecord). */
  wasMeasurement: boolean;
  measurementPassed?: boolean;
  /**
   * The move's pass probability in the state before it. Set for every
   * legal measuring move, a refused one included, so a search that fixed an
   * outcome the position can't give still reads the weight (0 or 1). An
   * illegal move, or any move once the game is over, has none.
   */
  measurementPassProbability?: number;
  /** Set when the move ended the game. */
  ending?: QCExplorerEnding;
}

/**
 * The end of a game in a search. For fifty_move and repetition the rules
 * end the game by measuring the board, and the result depends on which
 * kings survive. The explorer does not draw that measurement: `odds` are
 * its exact chances, from the kings' joint occupancy, so a search can
 * weight every result. Any other ending is decided, and its odds are 1 for
 * the result.
 */
export interface QCExplorerEnding {
  reason: "king_capture" | "measurement" | "annihilation" | "no_legal_move" | "fifty_move" | "repetition";
  odds: { white_win: number; black_win: number; draw: number };
}

export interface QCPositionEval {
  /**
   * Material from White's side; at an ending, 10000 times (White's chance of
   * winning less Black's).
   */
  score: number;
  materialBalance: number;
  /** The ending, as QCExplorer.ending gives it; null while the game goes on. */
  ending: QCExplorerEnding | null;
}

export interface QCSample {
  pieces: string[];
  weight: number;
}

/** The interface every game participant implements -- human, AI, local, or remote. */
export interface QCPlayer {
  /** Display name (shown in UI, tournament brackets, game history). */
  readonly name: string;

  /** What kind of player this is. Determines UI behavior. */
  readonly control: PlayerControl;

  /** Optional: author or team name (relevant for AIs). */
  readonly author?: string;

  /** Optional: short description of the player/AI's strategy. */
  readonly description?: string;

  /** Whether this player is allowed to make quantum moves (splits/merges). Default true. */
  readonly quantumEnabled?: boolean;

  /** Called once before the first game. Use for loading weights, connecting, warming up, etc. */
  initialize?(): Promise<void>;

  /**
   * Called each turn when it's this player's move. Return the chosen move.
   *
   * For human players, this promise resolves when the player interacts with the board.
   * For AI players, this promise resolves when the algorithm produces a move.
   * For remote players, this promise resolves when the move arrives over the network.
   */
  chooseMove(
    view: QCEngineView,
    explorer: QCExplorer | null,
    clock: QCClock | null
  ): Promise<QCMoveChoice>;

  /**
   * Called when the opponent makes a move (optional).
   * Useful for AIs that want to ponder, or UIs that want to animate the opponent's move.
   */
  onOpponentMove?(move: QCMoveRecord, view: QCEngineView): void;

  /** Called when the game ends. */
  onGameOver?(result: QCGameResult): void;

  /** Called when the player is no longer needed. Clean up resources. */
  dispose?(): void;
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

/** Time information passed to the player. */
export interface QCClock {
  /** Milliseconds remaining for the current player. */
  remainingMs: number;

  /** Increment per move in milliseconds. */
  incrementMs: number;

  /** Milliseconds remaining for the opponent. */
  opponentRemainingMs: number;
}

// ---------------------------------------------------------------------------
// Game result
// ---------------------------------------------------------------------------

/** Structured diagnostics attached to a game result on failure. */
export interface QCGameDiagnostics {
  /** Which player caused the failure. */
  faultPlayer?: "white" | "black";
  /** Fine-grained failure classification. */
  failureClass?:
    | "player_exception"   // chooseMove threw (unknown cause)
    | "search_oom"         // chooseMove threw with OOM
    | "quantum_divergence" // player returned a move not in legal set
    | "execution_failure"  // engine.executeMove returned success=false
    | "execution_oom"      // engine.executeMove threw with OOM
    | "timeout";           // game timed out
  /** Error message from the thrown error. */
  errorMessage?: string;
  /** Stack trace (truncated). */
  errorStack?: string;
  /** The move that was attempted (JSON). */
  attemptedMove?: string;
  /** Consecutive errors before this failure. */
  consecutiveErrors?: number;
}

/** Result of a completed game. */
export interface QCGameResult {
  /**
   * The result, in the words the game stores and QCEnv uses. Null for a
   * match stopped with the reason "abort" or "max_ply", which has no result:
   * its record's result is "*", and an experiment decides how to count it.
   */
  result: "white_win" | "black_win" | "draw" | null;
  reason:
    /** The winning move captured the losing king (Rules 1.0, king capture). */
    | "king_capture"
    /** A measurement collapsed the losing king out of existence. */
    | "measurement"
    /** Mutual annihilation: one measurement removed both kings. Draw. */
    | "annihilation"
    | "resignation"
    | "timeout"
    /** The side to move had no legal move. Draw (Rules 1.0). */
    | "no_legal_move"
    /**
     * 100 half-moves without the piece count changing. The board was
     * measured; the surviving kings decided the winner.
     */
    | "fifty_move"
    /** The same position a third time. Decided like fifty_move. */
    | "repetition"
    | "max_ply"
    | "agreement"
    | "disconnect"
    | "illegal_move"
    | "player_exception"
    | "abort";
  totalPly: number;
  moveHistory: QCMoveRecord[];
  /**
   * The whole-board measurement a fifty_move or repetition ending made,
   * square by square. It belongs in the game's record like a move's outcome.
   */
  endingMeasurement?: EndingMeasurement[];
  /** Structured diagnostics on failure. Absent on clean wins/draws. */
  diagnostics?: QCGameDiagnostics;
}

// ---------------------------------------------------------------------------
// Match configuration
// ---------------------------------------------------------------------------

/** Result of applying a move through the engine. */
export interface QCMoveExecutionResult {
  success: boolean;
  gameData: QChessGameData;
  moveRecord: QCMoveRecord;
  measurementText: string;
  /** Present when the engine refused a move the legal set holds, or one the ruleset forbids: the sentence to show. */
  error?: string;
  /**
   * Which refusal `error` is: the ruleset forbids the choice (a rider or a
   * move kind it has no switch for), the move size limit refused it, or the
   * outcome fixed for its measurement can't happen.
   */
  refusal?: "ruleset" | "size_limit" | "impossible_outcome";
}

/** The server's answer to a move it accepted. */
export interface QCServerVerdict {
  /** The outcome the server drew for the move's measurement, or null when it made none. */
  outcome: QCForcedOutcome | null;
}

/**
 * Hook for server-authoritative games (live online and correspondence): the
 * server decides every measurement outcome, the local player's and the
 * remote player's, and the runner plays the one it decided.
 */
export interface QCServerAuthority {
  /**
   * Called BEFORE the local engine executes a move that is not a remote
   * player's. Sends the move to the server, awaits the canonical result, and
   * returns the outcome the server drew. The match runner then executes the
   * move with that outcome forced, so the mover's quantum state matches the
   * server's.
   *
   * Returns null if the server rejected the move (wrong turn, ply mismatch,
   * unparseable, timeout, etc.); the match runner treats this as illegal
   * and re-prompts the player.
   */
  resolveServerOutcome(
    choice: QCMoveChoice,
    ply: number
  ): Promise<QCServerVerdict | null>;
  /**
   * The outcome the server drew for a remote player's move, which the
   * transport delivered with it, or null when it made none. Called with the
   * choice object the remote player returned. The transport vouches for the
   * outcome, never the player: a remote player whose choice the transport
   * did not deliver gets null.
   */
  remoteOutcome(choice: QCMoveChoice, ply: number): QCForcedOutcome | null;
}

export interface QCMatchConfig {
  white: QCPlayer;
  black: QCPlayer;
  rules: RulesConfig;
  timeControl?: TimeControlConfig;
  /**
   * Remaining time on each clock when the match starts, for a match that
   * resumes or rebuilds a game in progress (reconnect, resync, takeback).
   * Without it the runner starts both clocks from `timeControl`'s initial
   * time, and its next clock event hands both sides a full clock back.
   * Ignored without `timeControl`.
   */
  clocks?: { whiteMs: number; blackMs: number };
  /**
   * Bot-run cap: once this match has played this many plies the runner ends
   * the game with the reason "max_ply" and no result. It counts the plies played since the match
   * started, not the FEN's move number or the history it replayed. Not a
   * game rule. Unset means no cap, which is right for any game a person
   * plays; bot-only runs pass BOT_MATCH_MAX_PLY or their own.
   */
  maxPly?: number;
  /** Custom starting position. Default: classical start. */
  startingPosition?: QChessPosition;
  /**
   * For online games where the server determines measurement outcomes. With
   * it, the server decides every outcome and `forcedOutcome` and
   * `QCMatchRunner.forceOutcomeAt` are not consulted.
   */
  serverAuthority?: QCServerAuthority;
  /**
   * Measurement outcomes the match's owner fixes, for a match that replays
   * outcomes it already knows (a puzzle's recorded solution, a seeded
   * self-play run). Called once per move after the move passes the legality
   * check, with the move about to be played and its ply; null lets the
   * engine draw. The players never see it, so a player cannot use it to pick
   * its own outcome. An outcome the position cannot produce is drawn as the
   * one that can.
   */
  forcedOutcome?: (choice: QCMoveChoice, ply: number) => QCForcedOutcome | null;
  /** Sandbox options. */
  sandbox?: {
    ignoreTurnOrder?: boolean;
    forceMeasurement?: "random" | "m0" | "m1";
    respectWinCondition?: boolean;
    /**
     * The host changes these settings while the match runs
     * (QCMatchRunner.setSandboxSettings), as the lab does. Only then does a
     * position with no legal move and the win condition off wait for a
     * change; with fixed settings (a puzzle) it ends as a draw.
     */
    liveSettings?: boolean;
  };
  /** Delay in ms between moves (for AI vs AI spectating). Default 0. */
  moveDelayMs?: number;
  /**
   * The live clocks, when something other than the runner keeps them (the
   * web app's timer controller). The runner hands its result to the player
   * as the `clock` argument of chooseMove. Without it the runner builds the
   * clock from its own bookkeeping, or passes null with no time control.
   */
  clockSource?: (color: "white" | "black") => QCClock | null;
}

// ---------------------------------------------------------------------------
// Match events
// ---------------------------------------------------------------------------

export type QCMatchEvent =
  | QCMatchMoveEvent
  | QCMatchMeasurementEvent
  | QCMatchGameOverEvent
  | QCMatchErrorEvent
  | QCMatchClockEvent;

export interface QCMatchMoveEvent {
  type: "move";
  ply: number;
  color: "white" | "black";
  moveRecord: QCMoveRecord;
  gameData: QChessGameData;
  legalMoveCount?: { standard: number; splits: number; merges: number; total: number };
  /** The mover's `choice.meta`, when its player supplied one. */
  choiceMeta?: QCMoveMeta;
  /** Wall ms from the runner asking the player to move until it answered. */
  turnMs?: number;
}

export interface QCMatchMeasurementEvent {
  type: "measurement";
  ply: number;
  passed: boolean;
  square: number;
}

export interface QCMatchGameOverEvent {
  type: "game_over";
  result: QCGameResult;
}

export interface QCMatchErrorEvent {
  type: "error";
  ply: number;
  message: string;
}

export interface QCMatchClockEvent {
  type: "clock";
  whiteMs: number;
  blackMs: number;
}
