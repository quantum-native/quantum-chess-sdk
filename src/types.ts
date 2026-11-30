import type {
  EndingMeasurement,
  EndingNumbers,
  QChessGameData,
  QChessPosition,
  RulesConfig,
  TimeControlConfig
} from "./core";
import type { MatchRecordOptions } from "./record";

// ---------------------------------------------------------------------------
// Engine view (read-only game state snapshot)
// ---------------------------------------------------------------------------

/** Read-only game state snapshot provided to players each turn. */
export interface QCEngineView {
  /** Current board state: pieces, probabilities, ply, castle flags, en passant. */
  gameData: Readonly<QChessGameData>;

  /** Which color is to move. */
  sideToMove: "white" | "black";

  /** Every legal move for the side to move, in the order QCLegalMove describes. */
  legalMoves: readonly QCLegalMove[];

  /** Move history for the current game. */
  moveHistory: readonly QCMoveRecord[];

  /**
   * The ruleset by name, as a record's QCRuleset tag gives it: "split merge"
   * for standard play, "" for standard moves alone (rulesForRuleset reads it).
   */
  ruleset: string;

  /**
   * The moves already answered on this turn that the match didn't play,
   * because the engine refused them (the move size limit, say) or failed on
   * them and took them back, as legal-list move strings in the order they
   * were refused. Empty on a turn's first ask, and outside a match. A
   * player asked again should pick another: the third refusal in a row
   * stops the match.
   */
  refusedMoves: readonly string[];
}

/**
 * The view as the game's engine builds it: the view and the rules it was
 * built under, a season's restrictions included, which the ruleset's name
 * leaves out. The match runner builds its players' explorers under them.
 */
export interface AppEngineView extends QCEngineView {
  /** Game rules configuration. */
  rules: Readonly<RulesConfig>;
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

/**
 * A legal move: the move object that plays it, ready to pass to apply() or
 * return from chooseMove as it is, with what the list knows about it. The
 * view's list holds the standard moves, a promotion once for each piece it
 * can become (q, r, b, n, in lower case), then the splits, then the merges.
 *
 * A split's targets are ordered: the share goes to targetA first, so
 * `b1^a3c3` and `b1^c3a3` are different moves whenever a target already
 * holds amplitude. The list holds both orders then, and one order when both
 * targets are empty and the two are the same move. A merge's sources are
 * ordered too: `a3c3^b1` inverts the split `b1^a3c3` and `c3a3^b1` inverts
 * `b1^c3a3`, and the list holds both orders.
 */
export type QCLegalMove = QCMoveChoice & {
  /** The piece being moved (e.g. "P", "n", "Q"). */
  readonly piece: string;

  /**
   * The move's canonical move string, without an outcome mark: "e2-e4",
   * "e5-d6ep", "a7-a8Q", "b1^a3c3", "a3c3^b1".
   */
  readonly notation: string;

  /**
   * Whether the move has a measurement in the rules' Table 1: a capture or an
   * excluded move (pawn captures, en passant other than basic and excluded
   * castling included). The engine records its outcome, `.m1` or `.m0`, even
   * when that outcome was certain. False for every split and merge.
   */
  readonly measures: boolean;

  /**
   * Whether that measurement reads a square in superposition (neither empty
   * nor full). A move with `measures` but not this has one outcome. One with
   * it can go either way, except where the measurement reads several such
   * squares that entanglement ties together: their joint condition can still
   * be certain (a rook's slide past two entangled half-present pieces,
   * one of which is always there). `chance` gives the exact odds; this flag
   * is read off the board's probabilities, so it costs no simulation.
   */
  readonly measuresSuperposition: boolean;
};

// ---------------------------------------------------------------------------
// Move records and choices
// ---------------------------------------------------------------------------

/** Record of a completed move. */
export interface QCMoveRecord {
  /** Move string in internal notation (e.g. "e2-e4", "e2^e3e4"). */
  moveString: string;

  /** The move's ply from the starting FEN: White's move in fullmove n has ply 2(n-1), Black's one more. */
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
   * moves of a match and of an explorer; absent from moves played straight on
   * an engine.
   */
  measurementPassProbability?: number;

  /**
   * What the move's player said about it (`QCMoveChoice.meta`). Set on a
   * match's records (its move events and its result's history) for a move
   * one of the match's players played and gave meta for. A player's view
   * of the game never carries it, so a player doesn't read its opponent's.
   */
  meta?: QCMoveMeta;
}

/** How an AI arrived at its move. Optional; human moves carry none. */
export interface QCMoveMeta {
  /**
   * Which code path chose the move: a name the player picks, such as
   * "search". The game's own bots name theirs ("engine", "king_guard", ...).
   */
  source: string;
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
// taken modulo 360 (notation `.p<degrees>`). Some rulesets allow only
// multiples of 90 and others any whole degree; the engine rejects what the
// active ruleset forbids, and a phase that isn't a whole number of degrees.
// sharePercent (in rulesets that allow it): the share of the piece a split sends to
// targetA, the first square picked, when the piece starts on one square and
// both targets are empty (notation `.s<percent>`), as a whole percent from 1
// to 99. A merge at a share undoes the split at that share. Absent means the
// standard 50. The engine refuses any other value.

// A choice carries no measurement outcome. In play the engine draws it with
// its Born probability; only the code that runs the match may fix it, with
// playMatch's forcedOutcomes option. Anything else a player puts on the
// object it returns is ignored.

/** A measurement outcome the match's owner fixes: "m1" passes, "m0" fails. */
export type QCForcedOutcome = "m0" | "m1";

// ---------------------------------------------------------------------------
// Player interface
// ---------------------------------------------------------------------------

/**
 * Why a call was refused, by the explorer, a match's start or the bridge,
 * which sends the same word as its error code:
 * - game_over: the game has ended, or the explorer's ply limit was reached;
 * - illegal_move: the move isn't a legal move of the position under its ruleset;
 * - no_measurement: an outcome was fixed for a move that doesn't measure, or
 *   ending outcomes for a move that doesn't end the game by measurement;
 * - impossible_outcome: the outcome fixed has probability at most epsilon;
 * - size_limit: the move is larger than the move size limit allows;
 * - bad_start: a start position doesn't read, or its moves don't replay.
 * An explorer's calls return their refusals; making one throws bad_start
 * as a QCRefusalError.
 */
export type QCRefusal = "game_over" | "illegal_move" | "no_measurement" | "impossible_outcome" | "size_limit" | "bad_start";

/** What QCExplorer.apply takes beside the move. */
export interface QCApplyOptions {
  /** Fixes the move's measurement: "m1" passes, "m0" fails (simulator only). */
  outcome?: QCForcedOutcome;
  /**
   * Measures the board for an ending by measurement (fifty_move,
   * repetition) the move reaches, as a game does: "random" lets the engine
   * draw the outcomes; `{ numbers }` draws them from the caller's numbers,
   * so a seeded run fixes them: the i-th square the ending measures, in the
   * order a1..h8, is found occupied when the i-th number is below its
   * probability of being occupied given the squares measured before it, and
   * empty otherwise; and a list fixes them, in the form the position's
   * endingMeasurement holds them, every square the ending measures in the
   * order a1..h8, each 1 (occupied) or 0 (empty). Without it the explorer
   * gives the ending's odds and measures nothing, which is what a search
   * wants; with nothing in superposition there is nothing to measure, and
   * the ending has its result all the same. A list for a move that doesn't
   * end the game by measurement is refused; "random" and numbers are then
   * ignored, so an episode can pass them every move. Numbers past the last
   * square are ignored; a number that isn't finite and in [0, 1), or fewer
   * numbers than the squares the ending measures, throws a RangeError, and
   * the move is not played.
   */
  endingMeasurement?: "random" | EndingNumbers | readonly EndingMeasurement[];
}

/**
 * A scratch copy of a game, for lookahead and for whole episodes.
 *
 * apply() plays a move and undo() takes it back, quantum state included;
 * view, evaluate(), observe() and ending read the position. A match hands
 * a player one at the game's position each turn; createPositionExplorer
 * and readRecord make one at any position. apply() returns a refused
 * move's refusal in its result. chance() and record() throw theirs as a
 * QCRefusalError, as the factories do (bad_start). An argument that doesn't
 * read (a move string, ending numbers, a header with a line break) throws a
 * RangeError.
 */
export interface QCExplorer {
  /**
   * Play a move, as a move object, an action index or a move string. A
   * refused move changes nothing and pushes nothing to undo: the result has
   * `success: false` and says why in `refusal`. A move string is read on the
   * board, as a record's move is: one whose piece letter, x, w, ep or
   * promotion the position contradicts is an illegal move. One that doesn't
   * read, or that ends in an outcome mark, throws a RangeError.
   */
  apply(move: QCMoveChoice | number | string, options?: QCApplyOptions): QCExplorerResult;
  /**
   * The move's pass probability in the state now, without playing it, or
   * undefined for a move that doesn't measure. It throws the QCRefusalError
   * "game_over" once the game has ended here and "illegal_move" for a move
   * that isn't legal, and reads a move string as apply does.
   */
  chance(move: QCMoveChoice | number | string): number | undefined;
  /**
   * Take back the last applied move, and a measured ending with it. False,
   * and nothing changes, at the position the explorer was made at.
   */
  undo(): boolean;
  /**
   * An independent explorer at this position, with this one's ruleset and
   * ply limit. It can't undo past the position it was made at.
   */
  fork(): QCExplorer;
  readonly view: QCEngineView;
  /**
   * The position's ply from the starting FEN: the ply its next move gets
   * (White's move in fullmove n has ply 2(n-1), Black's one more). Applying
   * a move adds one and undoing it takes one away. The ply limit is a ply.
   */
  readonly ply: number;
  /**
   * How the game ended at this position, or null while it goes on. Once it
   * has ended the position has no legal moves and apply() refuses every
   * move; undo() goes back.
   */
  readonly ending: QCExplorerEnding | null;
  /** The ply limit cut the game off here: the position's ply reached maxPly with no ending. */
  readonly truncated: boolean;
  /** The legal moves as action indices, ascending. Empty once the game is over or truncated. */
  legalActions(): Int32Array;
  /** The observation planes of the position. */
  observe(out?: Float32Array): Float32Array;
  /**
   * Every pair of squares in superposition, a < b, with their joint
   * occupancy and relative phase: what the board's entanglement and phase
   * rings draw for a human player, read now (one simulator query per pair).
   */
  pairs(): QCSquarePair[];
  /**
   * The position's score from White's side: material, each piece weighted
   * by its probability, while the game goes on. At an ending with its
   * result, 10000 for a White win, -10000 for a Black win and 0 for a draw;
   * at an ending by measurement not yet drawn, 10000 times (White's chance
   * of winning less Black's), from its odds.
   */
  evaluate(): number;
  /**
   * The game as a PGN 1.0 record: its start, the history before the
   * explorer was made, the moves applied on it, and a measured ending. A
   * game not over or truncated is recorded with result "*". A game that
   * ended by measurement without the measurement drawn throws the
   * QCRefusalError "no_measurement": the format requires its outcomes. A
   * player name or a header value that holds a line break throws a
   * RangeError.
   */
  record(players?: { white?: string; black?: string }, options?: MatchRecordOptions): string;
  /**
   * Destroy this explorer's simulation. The match runner disposes the
   * explorer it hands a player; a player disposes every explorer it forks.
   */
  dispose(): void;
}

export interface QCExplorerResult {
  success: boolean;
  /** Set when `success` is false. A move is never refused with bad_start. */
  refusal?: Exclude<QCRefusal, "bad_start">;
  /** The move's canonical string with its outcome mark, as the history records it. Set when the move was played. */
  moveString?: string;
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
 * The end of a game. For fifty_move and repetition the rules end the game
 * by measuring the board, and the result depends on which kings survive:
 * `odds` are its exact chances, from the kings' joint occupancy, so a
 * search can weight every result, and `result` is set once that
 * measurement has been drawn (QCApplyOptions.ending). Any other ending is
 * decided: its odds are 1 for its result. The explorer hands out a frozen
 * ending, its odds included, so a reader can't change the game's end.
 */
export interface QCExplorerEnding {
  readonly reason: "king_capture" | "measurement" | "annihilation" | "no_legal_move" | "fifty_move" | "repetition";
  readonly odds: { readonly white_win: number; readonly black_win: number; readonly draw: number };
  /** The result, once it is decided. Absent for an ending by measurement whose measurement wasn't drawn, which only a board with something in superposition has. */
  readonly result?: "white_win" | "black_win" | "draw";
}

/**
 * A match's player: a program that chooses a move each turn. (The game's app
 * plays people through the same interface, with players the `./app` entry
 * brands as human; see human-player.ts.)
 */
export interface QCPlayer {
  /** Display name (shown in the game's records and its UI). */
  readonly name: string;

  /** Optional: author or team name (relevant for AIs). */
  readonly author?: string;

  /** Optional: short description of the player/AI's strategy. */
  readonly description?: string;

  /** Whether this player is allowed to make quantum moves (splits/merges). Default true. */
  readonly quantumEnabled?: boolean;

  /**
   * Called at the start of every match, before its first move: load weights,
   * connect, warm up. A player used for several matches is initialized once
   * per match, so make work it has already done a no-op.
   */
  initialize?(): Promise<void>;

  /**
   * Called each turn when it's this player's move. Return the chosen move,
   * or a promise of it. `explorer` is at the game's position; the match
   * disposes it. `signal` is this turn's: the match aborts it when it gives
   * the turn up, because the match was stopped or the player's time ran
   * out, and drops the answer. A player stops the work it does for the
   * turn there; the signal of another turn, or another match, is another
   * signal. A caller other than a match may leave it out.
   */
  chooseMove(
    view: QCEngineView,
    explorer: QCExplorer,
    clock: QCClock | null,
    signal?: AbortSignal
  ): QCMoveChoice | Promise<QCMoveChoice>;

  /**
   * Called when the opponent makes a move (optional).
   * Useful for AIs that want to ponder, or UIs that want to animate the opponent's move.
   * The match waits for a promise it returns before going on. An error, thrown
   * or the promise's rejection, loses the match as this player's
   * player_exception, unless the move it was told of ended the game.
   */
  onOpponentMove?(move: QCMoveRecord, view: QCEngineView): void | Promise<void>;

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

/** What a match's result says about a failure. Absent on clean wins and draws. */
export interface QCGameDiagnostics {
  /** The side whose player failed, or the side on turn when the engine failed or the simulator ran out of memory. */
  faultPlayer?: "white" | "black";
  /** The kind of failure: "player_exception" for a player's error. Other words are the game's own. */
  failureClass?: string;
  /** The error's message. */
  errorMessage?: string;
}

/** A result's diagnostics as the game's match runner writes them. */
export interface AppGameDiagnostics extends QCGameDiagnostics {
  failureClass?:
    | "player_exception"   // a player threw
    | "search_oom"         // chooseMove ran the simulator out of memory: no result
    | "execution_failure"  // the move could not be played: the player returned no move or an illegal one, or the engine or server failed or refused it three times running
    | "execution_oom";     // engine.executeMove ran the simulator out of memory: no result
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
   * The result, in the words the game stores and the explorer uses. Null for a
   * match stopped with the reason "abort" or "max_ply", which has no result:
   * its record's result is "*", and an experiment decides how to count it.
   */
  result: "white_win" | "black_win" | "draw" | null;
  /**
   * Why the match ended: every reason a match can end with. A game between
   * people can also end by resignation, an agreed draw or a player leaving,
   * which a server or the game's app decides, never a match.
   */
  reason:
    /** The winning move captured the losing king (Rules 1.0, king capture). */
    | "king_capture"
    /** A measurement collapsed the losing king out of existence. */
    | "measurement"
    /** Mutual annihilation: one measurement removed both kings. Draw. */
    | "annihilation"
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

/** A match's result as the game's match runner returns it, with the runner's diagnostics. */
export interface AppGameResult extends QCGameResult {
  diagnostics?: AppGameDiagnostics;
}

// ---------------------------------------------------------------------------
// Match configuration
// ---------------------------------------------------------------------------

/** Result of applying a move through the engine. */
/** What QCEngine.executeMove takes beside the choice. */
export interface QCExecuteOptions {
  /** Fixes this move's measurement outcome, over the engine's standing mode. */
  outcome?: QCForcedOutcome;
  /** With `outcome`: refuse an outcome the position can't give, instead of drawing the other. */
  refuseImpossible?: boolean;
}

export interface QCMoveExecutionResult {
  success: boolean;
  gameData: QChessGameData;
  moveRecord: AppMoveRecord;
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
   * Bot-run cap, a ply from the starting FEN: once the position's ply
   * reaches it the runner ends the game with the reason "max_ply" and no
   * result. A start at or past it ends before anyone moves. A cap of N
   * plies of play from the start is positionPly(start) + N. Not a game
   * rule. Unset means no cap, which is right for any game a person plays;
   * bot-only runs pass one.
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
  /**
   * The match is the main entry's (playMatch): the views its players get
   * carry QCEngineView's members only. Without it they are the engine's
   * AppEngineViews, whose rules the game's own players read.
   */
  publicViews?: boolean;
}

// ---------------------------------------------------------------------------
// Match events
// ---------------------------------------------------------------------------

export type QCMatchEvent =
  | QCMatchMoveEvent
  | QCMatchGameOverEvent
  | QCMatchErrorEvent
  | QCMatchClockEvent;

export interface QCMatchMoveEvent {
  type: "move";
  ply: number;
  color: "white" | "black";
  moveRecord: QCMoveRecord;
  gameData: QChessGameData;
  /** How many legal moves the mover had: the length of its view's list. */
  legalMoveCount?: number;
  /** Wall ms from the runner asking the player to move until it answered. */
  turnMs?: number;
}

/**
 * A move's record as the game reads it: the record and what the engine saw
 * of the piece taken, the mover and its path. Every record the engine makes
 * carries these, and the game's ending, achievements and feats read them on
 * the match runner's own events and results. A record the main entry hands
 * out (publicRecord) has QCMoveRecord's members only.
 */
export interface AppMoveRecord extends QCMoveRecord {
  /**
   * The piece symbol the applied move took: the piece standing on the target
   * square before the move (the pawn removed by en passant). Absent when the
   * move captured nothing. Feeds game-end classification (a king here means
   * the game ended by capture, not collapse) and the Tunneling feat.
   */
  capturedPiece?: string;
  /**
   * Whether the moving piece was in superposition (source-square probability
   * below 1) when this move was played. Standard moves only; absent means
   * unknown. Feeds the Cheshire Cat feat and the Superposition Strike
   * achievement.
   */
  moverWasSuperposed?: boolean;
  /**
   * The move was a slide whose path crossed at least one superposed piece
   * and whose exclusion measurement let the mover through. Feeds the
   * Tunneling feat: sliding through a piece in superposition.
   */
  slidThroughSuperposed?: boolean;
}

/** A match's move event as the game reads it: its record is an AppMoveRecord. */
export interface AppMatchMoveEvent extends QCMatchMoveEvent {
  moveRecord: AppMoveRecord;
}

/** A match's event as the game reads it: a move event's record is an AppMoveRecord. */
export type AppMatchEvent = Exclude<QCMatchEvent, QCMatchMoveEvent> | AppMatchMoveEvent;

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
