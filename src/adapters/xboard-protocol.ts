// Shared xboard-protocol pieces for the two aqaqaq drivers (the browser's
// WasmXBoardAdapter and the SDK's NodeXBoardAdapter). Browser-safe.

import { CLASSICAL_START_FEN, indexToSquareName, parseSan, type QChessBoardState } from "../core";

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
