/**
 * pgn.ts — Quantum Chess PGN 1.0 (docs/papers/qc-pgn): writing and reading
 * game records.
 *
 * A record is PGN with the rules' move notation in its movetext (b1^a3c3,
 * e4xd5.m1, e7-e8Q) and these tags beside the Seven Tag Roster: Variant,
 * QCFormat, QCRules, QCRuleset, QCRelease, SetUp and FEN, QCSetup and
 * QCEnding. A file holds one or more records.
 *
 * Puzzle files are read here too. They carry variations and their own
 * comment codes, which a game record does not, so the reader keeps every
 * token and pgnPosition is what refuses a movetext a record cannot hold.
 */

import { indexToSquareName, squareNameToIndex } from "./board";
import { formatMoveString, parseMoveString } from "./move";
import type { RulesConfig } from "./gameMode";
import {
  parseRulesetTag,
  RULES_VERSION_PGN_TAG,
  RULESET_PGN_TAG,
  rulesetTagValue,
  type RecordedRulesVersion,
  type RulesetSwitches
} from "./rulesVersion";
import { CLASSICAL_START_FEN, fenToGameData } from "./state";
import type { EndingMeasurement, QChessPosition } from "./types";

/** The PGN tag that names a record's format version. */
export const PGN_FORMAT_TAG = "QCFormat";

/** The format version this build writes and reads: Quantum Chess PGN 1.0. */
export const QC_PGN_FORMAT_VERSION = "1.0";

/** The PGN tag that names the release of the game that wrote a record, as in "1.22.0". */
export const RELEASE_PGN_TAG = "QCRelease";

/** The PGN tag that carries a measured ending's outcomes, e.g. "a3:1 c3:0". */
export const ENDING_MEASUREMENT_PGN_TAG = "QCEnding";

/** The PGN tag that carries a game's setup moves, separated by single spaces. */
export const SETUP_MOVES_PGN_TAG = "QCSetup";

/** An ending measurement as the QCEnding tag spells it: "a3:1 c3:0". */
export function formatEndingMeasurement(ending: readonly EndingMeasurement[]): string {
  return ending.map((m) => `${indexToSquareName(m.square)}:${m.outcome}`).join(" ");
}

/**
 * The QCEnding tag read back, or null when it does not read as one. The
 * rules write the outcomes in the order measured, a1, b1, ... h8, separated
 * by single spaces (rules 1.0, Ending and Notation), so the squares must
 * strictly increase in that order, with at least one outcome and no other
 * whitespace.
 */
export function parseEndingMeasurement(text: string): EndingMeasurement[] | null {
  const out: EndingMeasurement[] = [];
  for (const t of text.split(" ")) {
    const m = /^([a-h][1-8]):([01])$/.exec(t);
    if (!m) return null;
    const square = squareNameToIndex(m[1]);
    if (out.length > 0 && square <= out[out.length - 1].square) return null;
    out.push({ square, outcome: m[2] === "1" ? 1 : 0 });
  }
  return out;
}

/** A parsed PGN's rules version; null when the record does not say. */
export function pgnRulesVersion(game: PgnGame): RecordedRulesVersion {
  const v = game.headers[RULES_VERSION_PGN_TAG];
  return v ? v : null;
}

/** A parsed PGN's measured-ending outcomes, or null when it has none. */
export function pgnEndingMeasurement(game: PgnGame): EndingMeasurement[] | null {
  const v = game.headers[ENDING_MEASUREMENT_PGN_TAG];
  return v === undefined ? null : parseEndingMeasurement(v);
}

/**
 * A parsed PGN's QCRuleset: what its game mode allowed. undefined when the
 * record has no such tag, null when the tag does not read.
 */
export function pgnRuleset(game: PgnGame): RulesetSwitches | null | undefined {
  const v = game.headers[RULESET_PGN_TAG];
  return v === undefined ? undefined : parseRulesetTag(v);
}

/**
 * Whether this build reads a record's format: QCFormat 1.x, or no QCFormat
 * tag (a record written before the tag). A second number above this
 * build's is a clarification, read alike; a first number above it is a
 * format this build does not know.
 */
export function pgnFormatReadable(game: PgnGame): boolean {
  const v = game.headers[PGN_FORMAT_TAG];
  if (v === undefined) return true;
  const m = /^(\d+)\.(\d+)$/.exec(v);
  return m !== null && m[1] === QC_PGN_FORMAT_VERSION.split(".")[0];
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PgnResult = "1-0" | "0-1" | "1/2-1/2" | "*";

export interface PgnHeaders {
  Event: string;
  Site: string;
  Date: string;
  Round: string;
  White: string;
  Black: string;
  Result: PgnResult;
  [key: string]: string;
}

export interface PgnMoveEntry {
  moveString: string;
  notation: string;
  ply: number;
  comment?: string;
}

export interface PgnGame {
  headers: PgnHeaders;
  moves: PgnMoveEntry[];
  /** The game termination marker that ends the movetext, or null when it has none. */
  termination: PgnResult | null;
  /**
   * The first way the movetext breaks PGN's layout, or null when it doesn't:
   * a move number that isn't where the game is, a token after the result,
   * or no result at the end. The reader still reads such a record.
   */
  movetextProblem: string | null;
}

// ---------------------------------------------------------------------------
// Default header values
// ---------------------------------------------------------------------------

function defaultHeaders(): PgnHeaders {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return {
    Event: "Quantum Chess Game",
    Site: "chess.quantumnative.io",
    Date: `${yyyy}.${mm}.${dd}`,
    Round: "-",
    White: "?",
    Black: "?",
    Result: "*"
  };
}

// ---------------------------------------------------------------------------
// Export (serialize)
// ---------------------------------------------------------------------------

/**
 * What a record says about the rules it was played on, written as the
 * QCFormat, QCRules, QCRuleset and QCRelease tags.
 */
export interface RecordVersions {
  /** The rules version the game was played under. */
  rulesVersion: string;
  /** What the game mode allowed, written as QCRuleset. */
  ruleset: RulesConfig;
  /**
   * The release of the game writing the record, as in "1.22.0". A build
   * that is not a release (a dev server, a beta) leaves it out.
   */
  release?: string;
}

interface PgnExportBase {
  headers?: Partial<PgnHeaders>;
  moves: PgnMoveEntry[];
  result?: PgnResult;
  /**
   * The record's versions. Required, so a writer re-exporting an old record
   * carries what it knows rather than stamping it with this build's. null is
   * a game played before rules were versioned: no QCFormat, QCRules,
   * QCRuleset or QCRelease, since its ruleset was never recorded and it is
   * not a record of this format. A puzzle file passes null too: it is not a
   * game record.
   */
  versions: RecordVersions | null;
  /** The measured ending's outcomes, when the game ended by one. */
  endingMeasurement?: readonly EndingMeasurement[];
}

/**
 * The record's start. `fen` writes [SetUp "1"] and [FEN]; setup moves write
 * [QCSetup] and need a FEN beside them, so the tags describe the start alone.
 * Leaving both out means the standard start.
 */
type PgnStartOptions =
  | { fen?: string; setupMoves?: undefined }
  | { fen: string; setupMoves: readonly string[] };

export type PgnExportOptions = PgnExportBase & PgnStartOptions;

function escapeHeaderValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatHeaderLine(tag: string, value: string): string {
  return `[${tag} "${escapeHeaderValue(value)}"]`;
}

export function exportPgn(options: PgnExportOptions): string {
  const merged = { ...defaultHeaders(), ...options.headers };
  // Strip undefined values so the index signature stays string→string
  const headers: PgnHeaders = Object.fromEntries(
    Object.entries(merged).filter(([, v]) => v !== undefined)
  ) as PgnHeaders;
  if (options.result) {
    headers.Result = options.result;
  }

  const lines: string[] = [];

  // Standard seven-tag roster (always in this order per PGN spec)
  const sevenTags = ["Event", "Site", "Date", "Round", "White", "Black", "Result"];
  for (const tag of sevenTags) {
    lines.push(formatHeaderLine(tag, headers[tag]));
  }

  // FEN / SetUp headers
  if (options.fen) {
    lines.push(formatHeaderLine("SetUp", "1"));
    lines.push(formatHeaderLine("FEN", options.fen));
  }
  if (options.setupMoves && options.setupMoves.length > 0) {
    lines.push(formatHeaderLine(SETUP_MOVES_PGN_TAG, options.setupMoves.join(" ")));
  }

  // Quantum Chess PGN's own tags
  lines.push(formatHeaderLine("Variant", "Quantum"));
  const { versions } = options;
  if (versions !== null) {
    lines.push(formatHeaderLine(PGN_FORMAT_TAG, QC_PGN_FORMAT_VERSION));
    lines.push(formatHeaderLine(RULES_VERSION_PGN_TAG, versions.rulesVersion));
    lines.push(formatHeaderLine(RULESET_PGN_TAG, rulesetTagValue(versions.ruleset)));
    if (versions.release !== undefined) lines.push(formatHeaderLine(RELEASE_PGN_TAG, versions.release));
  }
  if (options.endingMeasurement && options.endingMeasurement.length > 0) {
    lines.push(formatHeaderLine(ENDING_MEASUREMENT_PGN_TAG, formatEndingMeasurement(options.endingMeasurement)));
  }

  // Any additional custom headers (skip already-written ones, and the
  // versioning tags, which only `versions` writes)
  const writtenTags = new Set([...sevenTags, "SetUp", "FEN", SETUP_MOVES_PGN_TAG, "Variant", PGN_FORMAT_TAG, RULES_VERSION_PGN_TAG, RULESET_PGN_TAG, RELEASE_PGN_TAG, ENDING_MEASUREMENT_PGN_TAG]);
  for (const [tag, value] of Object.entries(headers)) {
    if (!writtenTags.has(tag)) {
      lines.push(formatHeaderLine(tag, value));
    }
  }

  // Blank line between headers and movetext
  lines.push("");

  // Movetext
  const moveTokens: string[] = [];
  // A black move takes its "N..." when nothing numbers it: first in the
  // movetext, or after a comment, as PGN export format asks.
  let needsNumber = true;
  for (const entry of options.moves) {
    const moveNum = Math.floor(entry.ply / 2) + 1;
    const isWhite = entry.ply % 2 === 0;

    if (isWhite) {
      moveTokens.push(`${moveNum}.`);
    } else if (needsNumber) {
      moveTokens.push(`${moveNum}...`);
    }

    moveTokens.push(entry.notation);
    needsNumber = false;

    if (entry.comment) {
      moveTokens.push(`{${entry.comment}}`);
      needsNumber = true;
    }
  }

  // Append result
  moveTokens.push(headers.Result);

  lines.push(...wrapMovetext(moveTokens));
  lines.push("");

  return lines.join("\n");
}

/**
 * Movetext tokens joined by single spaces into lines shorter than 80
 * characters, as PGN export format asks. A token longer than that
 * goes on a line of its own.
 */
export function wrapMovetext(tokens: readonly string[]): string[] {
  const MAX_LINE = 79;
  let currentLine = "";
  const out: string[] = [];
  for (const token of tokens) {
    if (currentLine.length === 0) {
      currentLine = token;
    } else if (currentLine.length + 1 + token.length > MAX_LINE) {
      out.push(currentLine);
      currentLine = token;
    } else {
      currentLine += " " + token;
    }
  }
  if (currentLine) out.push(currentLine);
  return out;
}

// ---------------------------------------------------------------------------
// Convenience: export from MoveRecord-like arrays
// ---------------------------------------------------------------------------

export interface MoveRecordLike {
  moveString: string;
  /** Absent in the SDK's records, whose moveString is the notation. */
  notation?: string;
  ply: number;
  wasMeasurement?: boolean;
  /** False for a failed move: its measurement found the path blocked. */
  measurementPassed?: boolean;
}

export function moveRecordsToPgnEntries(records: MoveRecordLike[]): PgnMoveEntry[] {
  return records.map((r) => {
    const comment = r.measurementPassed === false ? "blocked" : undefined;
    return {
      moveString: r.moveString,
      notation: r.notation ?? r.moveString,
      ply: r.ply,
      comment
    };
  });
}

// ---------------------------------------------------------------------------
// Import (parse)
// ---------------------------------------------------------------------------

function unescapeHeaderValue(value: string): string {
  return value.replace(/\\(["\\])/g, "$1");
}

/** One tag pair, its value's quotes and backslashes escaped; a value stays on one line. */
const TAG_PAIR = /\[\s*([A-Za-z0-9_]+)\s+"((?:[^"\\\r\n]|\\.)*)"\s*\]/y;
const MOVE_NUMBER_REGEX = /^(\d+)(\.{1,3})$/;
const RESULT_TOKENS: readonly string[] = ["1-0", "0-1", "1/2-1/2", "*"];

/** A movetext token: a brace comment's text, or a run of characters up to white space or a brace. */
type MovetextToken = { kind: "comment"; text: string } | { kind: "word"; text: string };

interface RawRecord {
  tags: Array<[string, string]>;
  movetext: MovetextToken[];
}

/**
 * A file's records, read as one stream of tokens: line breaks are white
 * space like any other. A record is its tag pairs, then its movetext; a tag
 * pair after movetext starts the next record.
 */
function readRecords(pgn: string): RawRecord[] {
  const records: RawRecord[] = [];
  let current: RawRecord = { tags: [], movetext: [] };
  const n = pgn.length;
  let pos = 0;
  while (pos < n) {
    const c = pgn[pos];
    if (/\s/.test(c)) {
      pos++;
      continue;
    }
    if (c === "[") {
      TAG_PAIR.lastIndex = pos;
      const m = TAG_PAIR.exec(pgn);
      if (m) {
        if (current.movetext.length > 0) {
          records.push(current);
          current = { tags: [], movetext: [] };
        }
        current.tags.push([m[1], unescapeHeaderValue(m[2])]);
        pos = TAG_PAIR.lastIndex;
        continue;
      }
    }
    if (c === "{") {
      const close = pgn.indexOf("}", pos + 1);
      const end = close === -1 ? n : close;
      current.movetext.push({ kind: "comment", text: pgn.slice(pos + 1, end).trim() });
      pos = close === -1 ? n : close + 1;
      continue;
    }
    // A word takes its first character whatever it is, then runs to white
    // space, a brace or the bracket of a tag pair.
    let end = pos + 1;
    while (end < n && !/[\s{[]/.test(pgn[end])) end++;
    current.movetext.push({ kind: "word", text: pgn.slice(pos, end) });
    pos = end;
  }
  if (current.tags.length > 0 || current.movetext.length > 0) records.push(current);
  return records;
}

/** Every record in a PGN file, in order. Empty when the text holds none. */
export function parsePgnGames(pgn: string): PgnGame[] {
  return readRecords(pgn).map(parseRecord);
}

/** The first record in a PGN file, or null when it holds none. */
export function parsePgn(pgn: string): PgnGame | null {
  return parsePgnGames(pgn)[0] ?? null;
}

/** "12." for White's ply, "12..." for Black's. */
function moveNumberLabel(ply: number): string {
  return `${Math.floor(ply / 2) + 1}${ply % 2 === 0 ? "." : "..."}`;
}

function parseRecord(raw: RawRecord): PgnGame {
  const headers: PgnHeaders = { ...defaultHeaders() };
  for (const [tag, value] of raw.tags) headers[tag] = value;
  const moves: PgnMoveEntry[] = [];

  // Move numbers count from the FEN's fullmove number, or from 1.
  const fenData = headers.FEN ? fenToGameData(headers.FEN) : null;
  const startPly = fenData ? fenData.board.ply : 0;
  // A move's ply follows its move number, as recorded; the plies played so
  // far say where the next move number should be.
  let currentPly = startPly;
  let playedPly = startPly;
  let termination: PgnResult | null = null;
  let movetextProblem: string | null = null;
  const note = (problem: string): void => {
    movetextProblem ??= problem;
  };

  for (const token of raw.movetext) {
    if (termination !== null) note(`The movetext goes on after its result ${termination}`);
    if (token.kind === "comment") {
      if (moves.length > 0) moves[moves.length - 1].comment = token.text;
      continue;
    }
    const text = token.text;
    if (RESULT_TOKENS.includes(text)) {
      termination ??= text as PgnResult;
      continue;
    }
    const moveNumber = MOVE_NUMBER_REGEX.exec(text);
    if (moveNumber) {
      const ply = (Number(moveNumber[1]) - 1) * 2 + (moveNumber[2] === "..." ? 1 : 0);
      if (ply !== playedPly) note(`The movetext numbers a move ${text} where the game is at ${moveNumberLabel(playedPly)}`);
      currentPly = ply;
      continue;
    }
    const parsed = parseMoveString(text);
    moves.push({ moveString: parsed ? formatMoveString(parsed) : text, notation: text, ply: currentPly });
    currentPly++;
    playedPly++;
  }
  if (termination === null) note("The movetext doesn't end with a result");

  return { headers, moves, termination, movetextProblem };
}

// ---------------------------------------------------------------------------
// Round-trip helpers
// ---------------------------------------------------------------------------

/**
 * A parsed PGN's position: the FEN tag (or the standard start), the QCSetup
 * moves, the movetext as history, the QCEnding outcomes and the QCRules
 * version. Replay it through
 * QCEngine.initializeFromPosition like any other position. null when the FEN
 * does not read, any setup or game move is not a move, or the QCEnding tag
 * does not read.
 *
 * Every move is kept as written. The replay reads each against its board,
 * which refuses a piece letter, x, w or ep the board contradicts; a
 * canonical rewrite here would drop the letter and the ep before that check.
 */
export function pgnPosition(game: PgnGame): QChessPosition | null {
  const fenTag: string | undefined = game.headers.FEN;
  const setUpTag: string | undefined = game.headers.SetUp;
  const setupTag: string | undefined = game.headers[SETUP_MOVES_PGN_TAG];
  // SetUp "1" goes with FEN, and setup moves need both: without the FEN a
  // record's start is unknown, not the usual one. A FEN with no SetUp tag
  // still reads, as other PGN readers take it.
  if (setUpTag !== undefined && setUpTag !== (fenTag === undefined ? "0" : "1")) return null;
  if (setupTag !== undefined && fenTag === undefined) return null;
  const startingFen = fenTag === undefined ? CLASSICAL_START_FEN : fenTag.trim();
  if (!fenToGameData(startingFen)) return null;

  const setupMoves: string[] = [];
  if (setupTag !== undefined) {
    for (const token of setupTag.split(/\s+/).filter((t) => t.length > 0)) {
      if (parseMoveString(token) === null) return null;
      setupMoves.push(token);
    }
  }

  const history = game.moves.map((m) => m.notation);
  if (history.some((m) => parseMoveString(m) === null)) return null;

  const hasEnding = game.headers[ENDING_MEASUREMENT_PGN_TAG] !== undefined;
  const endingMeasurement = pgnEndingMeasurement(game);
  if (hasEnding && endingMeasurement === null) return null;

  const rulesVersion = pgnRulesVersion(game);
  return {
    startingFen,
    ...(setupMoves.length > 0 ? { setupMoves } : {}),
    history,
    ...(endingMeasurement ? { endingMeasurement } : {}),
    ...(rulesVersion !== null ? { rulesVersion } : {})
  };
}

/** The standard start, allowing a FEN that leaves off its two counters. */
function isClassicalStartFen(fen: string): boolean {
  const fields = fen.trim().split(/\s+/);
  const [placement, side, castling, ep, halfmove = "0", fullmove = "1"] = fields;
  return fields.length <= 6
    && [placement, side, castling, ep, halfmove, fullmove].join(" ") === CLASSICAL_START_FEN;
}

/**
 * Build a PGN string from game state and move records.
 */
export function buildPgn(options: {
  white?: string;
  black?: string;
  result?: PgnResult;
  moves: MoveRecordLike[];
  /**
   * Where the game started. Required, so no writer can drop a custom start.
   * A non-standard FEN or any setup move writes [SetUp "1"] and [FEN], and
   * setup moves add [QCSetup]; the standard start writes none of them.
   */
  start: Pick<QChessPosition, "startingFen" | "setupMoves">;
  event?: string;
  site?: string;
  date?: string;
  round?: string;
  extraHeaders?: Record<string, string>;
  /** The record's versions; see PgnExportOptions.versions. */
  versions: RecordVersions | null;
  endingMeasurement?: readonly EndingMeasurement[];
}): string {
  const headers: Partial<PgnHeaders> = {};
  if (options.white) headers.White = options.white;
  if (options.black) headers.Black = options.black;
  if (options.event) headers.Event = options.event;
  if (options.site) headers.Site = options.site;
  if (options.date) headers.Date = options.date;
  if (options.round) headers.Round = options.round;
  if (options.extraHeaders) {
    Object.assign(headers, options.extraHeaders);
  }

  const setupMoves = options.start.setupMoves ?? [];
  const start: PgnStartOptions = setupMoves.length > 0 || !isClassicalStartFen(options.start.startingFen)
    ? { fen: options.start.startingFen, setupMoves }
    : {};

  return exportPgn({
    headers,
    moves: moveRecordsToPgnEntries(options.moves),
    result: options.result,
    ...start,
    versions: options.versions,
    ...(options.endingMeasurement ? { endingMeasurement: options.endingMeasurement } : {})
  });
}
