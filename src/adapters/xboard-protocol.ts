// Shared xboard-protocol pieces for the two aqaqaq drivers (the browser's
// WasmXBoardAdapter and the SDK's NodeXBoardAdapter). Browser-safe.

import { CLASSICAL_START_FEN, indexToSquareName, parseSan, type QChessBoardState, type QChessGameData } from "../core";

import { engineReplayOf, UnreplayablePositionError } from "../engine-replay";
import type { QCLegalMove } from "../types";

/**
 * The engine refused part of the history it was given, so its board is no
 * longer the game's board. Searching anyway would answer for the wrong side
 * or the wrong position (D1).
 */
export class EngineDesyncError extends Error {
  readonly rejected: string[];
  constructor(rejected: string[], detail?: string) {
    super(`Engine refused history: ${rejected.join(", ") || detail || "no pong"}`);
    this.name = "EngineDesyncError";
    this.rejected = rejected;
  }
}

/** The engine printed a result line instead of a move (D4). */
export class EngineEndedGameError extends Error {
  readonly line: string;
  constructor(line: string) {
    super(`Engine ended the game instead of moving: ${line}`);
    this.name = "EngineEndedGameError";
    this.line = line;
  }
}

/**
 * The engine died: it printed its last words (an assertion, a fatal QCE
 * error) and exited, or its worker went away. Nothing more will come from
 * it, so every wait on it fails at once with this.
 */
export class EngineCrashError extends Error {
  constructor(detail: string) {
    super(`Engine crashed: ${detail}`);
    this.name = "EngineCrashError";
  }
}

/**
 * What the engine prints on stdout just before it exits: onAssertFail
 * (engines/aqaqaq/src/compiler.cpp; ASSERT is on in release builds) and the
 * QCE shim's die() (qc-ai-wasm/patches/qce_static.cpp). In WASM the exit
 * leaves the worker alive and silent rather than gone.
 */
const DEATH_LINE = /^(Assertion failed|Fatal error:)/;

export function isEngineDeathLine(line: string): boolean {
  return DEATH_LINE.test(line);
}

/**
 * A line the engine prints when it resigns, claims a draw or announces mate.
 * After a real move it follows the move line; on a resign or a claim it is
 * all the search answers with.
 */
const RESULT_LINE = /^(1-0|0-1|1\/2-1\/2)\b/;

export function isResultLine(line: string): boolean {
  return RESULT_LINE.test(line);
}

/**
 * How the engine refuses a command that sets up its board: a usermove it
 * cannot play ("# invalid command/move: e2e5"), a move its board would not
 * execute, a FEN it cannot read, and an exclude it cannot parse ("Illegal
 * move (exclude): ..."). A refused usermove leaves the engine's side and ply
 * where they were, so every later move lands on the wrong side (D1).
 */
const REJECTION_LINE = /^(#\s*(invalid command\/move|execute_move failed|invalid FEN)|Illegal move)/;

/**
 * An idle engine's answer to the stop command "?", which it parses as a move
 * (protocol.cpp, do_command). A "?" that reaches the engine after its search
 * ended, or one sent while it was idle, prints this late, and it can land
 * while a history check is collecting refusals. "?" is never a history move.
 */
const STOP_ECHO_LINE = "# invalid command/move: ?";

export function isRejectionLine(line: string): boolean {
  return line !== STOP_ECHO_LINE && REJECTION_LINE.test(line);
}

/**
 * Diagnostic lines that mean the engine misbehaved: its own AQAQAQ-* lines on
 * stderr (a move the QCE shim refused, side drift, a failed capture
 * precondition, a fatal QCE error), and on stdout a C++ assertion, an
 * Emscripten "Fatal error:" abort, and the QF backend's debug surfaces.
 */
const STDOUT_TELEMETRY = /^(Fatal error:|Assertion failed|QF-|SEARCH-ASSERT|BOARD-MISMATCH)/;

export function isEngineTelemetry(line: string, stream: "stdout" | "stderr"): boolean {
  return stream === "stderr" ? line.startsWith("AQAQAQ-") : STDOUT_TELEMETRY.test(line);
}

/**
 * The engine's echo of the search options it holds, clamped, printed on
 * `new` and on `go`: "# effective at=go Strength=100 qcePly=3 ...". The
 * values are the engine's, as printed. Builds before the echo print none.
 */
const EFFECTIVE_LINE = /^#\s*effective\s+at=(new|go)\b(.*)$/;

export function parseEffectiveLine(line: string): { at: "new" | "go"; options: Record<string, string> } | null {
  const m = EFFECTIVE_LINE.exec(line);
  if (!m) return null;
  const options: Record<string, string> = {};
  for (const [, key, value] of m[2].matchAll(/(\S+?)=(\S*)/g)) options[key] = value;
  return { at: m[1] as "new" | "go", options };
}

/**
 * How the engine complains about an option it was sent: an unknown name
 * ("#Warning: invalid option name \"Seed\"", which is what a build older than
 * an option answers), a value it refused, and xboard "Error (...)" lines. The
 * engine keeps its previous value in every case, so the search runs on
 * something other than what the driver asked for.
 */
const OPTION_WARNING_LINE = /^(#\s*(Warning|Error)\b|Error\s*\()/;

export function isOptionWarning(line: string): boolean {
  return OPTION_WARNING_LINE.test(line);
}

/**
 * The side to move after the engine replays `moveCount` usermoves from `fen`.
 * xboard alternates sides on every usermove, and engineReplayOf gives a FEN
 * whose active colour is the first mover, so this holds with setup moves too.
 * The engine scores thinking lines for this side.
 */
export function expectedSide(fen: string, moveCount: number): "w" | "b" {
  const fenSide = fen.trim().split(/\s+/)[1] === "b" ? "b" : "w";
  if (moveCount % 2 === 0) return fenSide;
  return fenSide === "w" ? "b" : "w";
}

/**
 * The argument of `st` for a budget in ms. The engine reads fractional
 * seconds; rounding up to whole seconds (D7) added as much as 999 ms to every
 * search. It ignores a value of 0 or less and keeps its previous limit, hence
 * the floor.
 */
export function formatSt(ms: number): string {
  return Math.max(0.1, ms / 1000).toFixed(2);
}

/**
 * How long a driver waits for the pong after replaying a history before it
 * calls the engine wedged. A long entangled history replays in seconds, so
 * this is generous; the move deadline starts only after it.
 */
export const HISTORY_SYNC_MS = 30_000;

/**
 * The most moves a driver takes back with `undo` to bring the engine to a new
 * history. The engine's board is QCE's state stack, so an undo pops a state
 * and costs nothing like a replay: a late-game replay from `new` ran 30 to 40
 * seconds and overran HISTORY_SYNC_MS. A takeback, or a measured move of the
 * engine's own that the game recorded with another outcome, is one or two
 * moves; anything further back replays from `new`.
 */
export const MAX_HISTORY_UNDO = 8;

/** What a driver believes the engine holds: the start, the moves, the flag. */
export interface EngineHistory {
  fen: string;
  moves: readonly string[];
  quantumEnabled: boolean;
  /** How many of `moves` are the position's setup (engineReplayOf), 0 for none. */
  setupCount: number;
}

/**
 * How to bring an engine that holds `held` to `moves` from `fen`: start over
 * (`new`, then every move), or take back `undo` moves and feed `feed`. Feeding
 * on from the held moves is a rewind of zero.
 */
export type HistorySync =
  | { kind: "reset" }
  | { kind: "rewind"; undo: number; feed: readonly string[] };

/**
 * A different start or quantum flag starts over: aqaqaq's hash table persists
 * across searches, and a stored quantum bestmove would come back via hash
 * cutoff on a follow-up classical search. So does a held record that differs
 * more than MAX_HISTORY_UNDO moves back, one with another setup length, and
 * a takeback into the setup: the engine played the setup as game moves and
 * was told where it ended (historySyncLines), and a fresh replay is the one
 * way to tell it again.
 */
export function planHistorySync(
  held: EngineHistory | null,
  fen: string,
  quantumEnabled: boolean,
  moves: readonly string[],
  setupCount: number,
): HistorySync {
  if (!held || held.fen !== fen || held.quantumEnabled !== quantumEnabled || held.setupCount !== setupCount) {
    return { kind: "reset" };
  }
  let common = 0;
  while (common < held.moves.length && common < moves.length && held.moves[common] === moves[common]) common++;
  const undo = held.moves.length - common;
  if (undo > MAX_HISTORY_UNDO) return { kind: "reset" };
  if (undo > 0 && common < setupCount) return { kind: "reset" };
  return { kind: "rewind", undo, feed: moves.slice(common) };
}

/**
 * The engine command that ends a position's setup. The game clears the en
 * passant right a setup move left, so a diagonal pawn step after it is a
 * plain capture. xboard has no setup phase and the engine is fed the setup
 * as usermoves, so it would keep the right without this. Only an engine that
 * announces `feature ... endsetup=1` takes it; to an older build it is an
 * unknown move, which it refuses.
 */
export const END_SETUP_COMMAND = "endsetup";

/** Whether a protover feature line announces the endsetup command. */
export function announcesEndSetup(line: string): boolean {
  return line.startsWith("feature ") && /\bendsetup=1\b/.test(line);
}

/**
 * The lines that carry out `plan` on an engine in force mode: `new`, `force`,
 * the FEN and every move for a reset; the takebacks and the new tail for a
 * rewind. `endSetupAt` is how many of `moves` are setup when the engine takes
 * END_SETUP_COMMAND, or 0: the command follows the last setup move, and
 * follows a takeback that lands on it again.
 */
export function historySyncLines(plan: HistorySync, fen: string, moves: readonly string[], endSetupAt: number): string[] {
  const lines: string[] = [];
  const feed = (from: number) => {
    for (let i = from; i < moves.length; i++) {
      lines.push(`usermove ${moves[i]}`);
      if (endSetupAt > 0 && i + 1 === endSetupAt) lines.push(END_SETUP_COMMAND);
    }
  };
  if (plan.kind === "reset") {
    lines.push("new", "force");
    if (fen !== CLASSICAL_START_FEN) lines.push(`setboard ${fen}`);
    feed(0);
    return lines;
  }
  for (let i = 0; i < plan.undo; i++) lines.push("undo");
  const common = moves.length - plan.feed.length;
  if (plan.undo > 0 && endSetupAt > 0 && common === endSetupAt) lines.push(END_SETUP_COMMAND);
  feed(common);
  return lines;
}

/**
 * A move string's base move and its trailing suffix chain. A move can carry
 * more than one suffix (".m1.p180" is a measured phase-rotation move), so the
 * chain is peeled off from the right: a single $-anchored match of ".m[01]"
 * never saw the ".m1" in ".m1.p180" and passed the whole string through.
 */
function splitMoveSuffixes(moveString: string): { base: string; suffixes: string[] } {
  const suffixes: string[] = [];
  let base = moveString;
  for (;;) {
    const m = base.match(/\.[a-z]-?\d+$/);
    if (!m) break;
    suffixes.unshift(m[0]);
    base = base.slice(0, -m[0].length);
  }
  return { base, suffixes };
}

/**
 * The suffixes aqaqaq's xboard parser reads. Protocol::text_to_move strips a
 * trailing ".m0"/".m1" and nothing else; any other suffix (the ".pN" phase
 * rotation and ".sN" share of the variant rulesets) makes the move parse as a
 * null move, which the usermove handler skips without a word.
 */
function isEngineSuffix(suffix: string): boolean {
  return suffix === ".m0" || suffix === ".m1";
}

/** Whether moveToEngine can translate this move without losing anything. */
export function isEngineTranslatableMove(moveString: string): boolean {
  return splitMoveSuffixes(moveString).suffixes.every(isEngineSuffix);
}

/** Every move in `moves` the engine cannot faithfully be fed. */
export function findUntranslatableMoves(moves: readonly string[]): string[] {
  return moves.filter((m) => !isEngineTranslatableMove(m));
}

/**
 * A history handed to the engine that it cannot replay move for move.
 *
 * Feeding it anyway is worse than refusing: aqaqaq drops the moves it cannot
 * parse while the driver still counts them, so the engine searches a stale
 * position, for what may be the wrong side, and an eval comes back as a
 * confident wrong number.
 */
export class UntranslatableHistoryError extends Error {
  readonly moves: string[];
  constructor(moves: string[]) {
    super(`aqaqaq cannot replay ${moves.length} move(s) in this history: ${moves.join(", ")}`);
    this.name = "UntranslatableHistoryError";
    this.moves = moves;
  }
}

/**
 * A move in the SDK's notation as the engine takes it:
 * - standard "e2-e4" loses its dash: "e2e4"
 * - splits "b1^a3c3" and merges "a3c3^b5" pass through
 * - a measurement suffix ".m0"/".m1" is kept
 * - a promotion letter is cased for the mover: "e7-e8q" to "e7e8Q" (D12)
 *
 * A suffix the engine does not read is dropped rather than passed through as
 * garbage; a history carrying one is refused before it gets here
 * (enginePositionOf).
 */
export function moveToEngine(moveString: string): string {
  const { base, suffixes } = splitMoveSuffixes(moveString);
  const kept = suffixes.filter(isEngineSuffix).join("");
  if (base.includes("^")) return base + kept;
  return casePromotion(base.replace(/-/g, "")) + kept;
}

/**
 * The legal moves as the drivers hand them to an engine's `legal` command,
 * before moveToEngine: a standard move as its squares and its promotion
 * letter, with no ep ("e5-d6", "e7-e8q"), a split or merge as its notation.
 */
export function engineLegalMoves(legal: readonly QCLegalMove[]): string[] {
  return legal.map((m) =>
    m.type === "standard" ? `${indexToSquareName(m.from)}-${indexToSquareName(m.to)}${m.promotion ?? ""}` : m.notation
  );
}

/**
 * An engine move in the SDK's notation: "e2e4" to "e2-e4", "e7e8q" to
 * "e7-e8q", with ".mN" when the engine reported a measurement for it. Splits
 * and merges carry "^" and pass through: they never measure, and the move
 * grammar gives them no ".m", so a stray "Measurement: N" is dropped.
 */
export function moveFromEngine(engineMove: string, measurementOutcome?: number): string {
  if (engineMove.includes("^")) return engineMove;
  if (engineMove === "0000" || engineMove === "(none)") return engineMove;
  const m = engineMove.match(/^([a-h][1-8])([a-h][1-8])([nbrqNBRQ]?)$/);
  if (!m) return engineMove;
  const [, src, dst, promo] = m;
  const dashed = `${src}-${dst}${promo.toLowerCase()}`;
  return measurementOutcome !== undefined ? `${dashed}.m${measurementOutcome}` : dashed;
}

/** What the engine answers in place of a move it has none for. */
const NO_MOVE = new Set(["0000", "(none)", "resign"]);

export function isNoMove(engineMove: string): boolean {
  return NO_MOVE.has(engineMove);
}

/**
 * A position as one load call handed it to a driver. Each load replaces it
 * whole, and each search takes the one current when it is called: searches
 * queue for the engine, and a load made while one waits (the eval bar asking
 * about the next move, history navigation asking about an earlier one) must
 * not change what the waiting one searches.
 */
export interface LoadedPosition {
  readonly fen: string;
  /** Setup then history, SDK notation as handed in, so the refusal check sees what the caller gave. */
  readonly history: readonly string[];
  /** How many of `history` are the position's setup (engineReplayOf). */
  readonly setupCount: number;
  /** Set when the position's setup moves cannot be replayed (see engineReplayOf). */
  readonly refusal?: string;
  /** The display board, only for reading candidate lines' SAN. */
  readonly board: QChessBoardState;
}

/** Copies what a search needs out of the caller's objects, which it may go on mutating. */
export function loadedPositionOf(gameData: QChessGameData, history: readonly string[]): LoadedPosition {
  const replay = engineReplayOf(gameData.position.startingFen, gameData.position.setupMoves ?? [], history);
  const board = structuredClone(gameData.board);
  return replay.ok
    ? { fen: replay.fen, history: replay.moves, setupCount: replay.setupCount, board }
    : { fen: gameData.position.startingFen, history: [], setupCount: 0, refusal: replay.reason, board };
}

/** What the engine is fed for a position: its start, and every move in engine notation. */
export interface EnginePosition {
  readonly fen: string;
  readonly moves: readonly string[];
  readonly setupCount: number;
}

/**
 * The engine's feed for `position`, or the refusal of it: a setup the engine
 * cannot replay (UnreplayablePositionError) or a move it cannot read
 * (UntranslatableHistoryError). Both drivers call it at the search, not the
 * load, so the refusal lands on the promise the caller already catches.
 */
export function enginePositionOf(position: LoadedPosition): EnginePosition {
  if (position.refusal) throw new UnreplayablePositionError(position.refusal);
  const bad = findUntranslatableMoves(position.history);
  if (bad.length > 0) throw new UntranslatableHistoryError(bad);
  return { fen: position.fen, moves: position.history.map(moveToEngine), setupCount: position.setupCount };
}

/**
 * A standard move in engine notation ("e7e8q") with its promotion letter cased
 * for the mover: uppercase onto the eighth rank, lowercase onto the first
 * (D12). Anything else comes back unchanged.
 */
export function casePromotion(engineMove: string): string {
  const m = /^([a-h][1-8][a-h])([18])([nbrqNBRQ])$/.exec(engineMove);
  if (!m) return engineMove;
  const [, head, rank, letter] = m;
  return head + rank + (rank === "8" ? letter.toUpperCase() : letter.toLowerCase());
}

/**
 * The first move of an engine PV (SAN: "Nf3", "Bc1^e3g5", "Na3c3^b5") in the
 * notation the drivers return moves in ("g1-f3", "c1^e3g5", "a3c3^b5"), read
 * on `board`, the display board of the searched position. Quantum SAN is that
 * string behind a piece letter. Classical SAN needs the board to find the
 * source square; a superposed piece can make it ambiguous, and then this
 * returns null rather than a guess.
 */
export function engineSanToSdkMove(san: string, board: QChessBoardState): string | null {
  const clean = san.replace(/[+#!?]+$/, "");
  if (clean.includes("^")) return clean.replace(/^[KQRBNP]/, "");
  try {
    const move = parseSan(clean, { position: { startingFen: "", history: [] }, board });
    const promotion = move.promotionPiece ? String.fromCharCode(move.promotionPiece).toLowerCase() : "";
    return `${indexToSquareName(move.square1)}-${indexToSquareName(move.square2)}${promotion}`;
  } catch {
    return null;
  }
}
