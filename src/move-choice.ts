/**
 * Converting moves into apply()-able `QCMoveChoice`s, and the legality gate
 * the match runner applies to a player's choice.
 */

import {
  formatRiderSuffix,
  MoveType,
  parseMoveString,
  phaseQuartersToDegrees,
  promotionInMoversCase,
  SPLIT_SHARE_SCALE,
  type QChessGameData,
  type QChessMove,
  type RulesetMove,
} from "./core";
import type { QCEngineView, QCLegalMove, QCMoveChoice, QCMoveMeta } from "./types";

/** A view's refused moves on a turn's first ask, and outside a match. */
export const NO_REFUSED_MOVES: readonly string[] = Object.freeze([]);

/** Degrees in a quarter turn: a choice's phase is in degrees, the engine's in quarter turns. */
const DEGREES_PER_QUARTER = 90;

/**
 * Thrown by a player whose answer is a move string the position contradicts
 * (its piece letter, x, w, ep or promotion): it reads as a move and isn't
 * legal, yet no move object says it. The match scores it as an illegal
 * move, as it does a legal-looking move object that isn't legal. Not
 * exported from the package: the bot players throw it.
 */
export class IllegalMoveAnswer extends Error {
  override readonly name = "IllegalMoveAnswer";
  constructor(readonly moveString: string, why: string) {
    super(`the move "${moveString}" isn't legal: ${why}`);
  }
}

/** What a player's answer reads as: a move, or why it isn't one, with the fields as read. */
export type ReadAnswer =
  | { choice: QCMoveChoice }
  | { notAMove: string; given: unknown };

const META_STRINGS = ["source", "reason"] as const;
const META_NUMBERS = ["depth", "scoreCp", "engineMs", "kingRisk", "engineKingRisk"] as const;

/** A value as diagnostics show it: JSON where it has one, never a throw. */
export function describeValue(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)) ?? String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** Why a field read off a move isn't of its kind, or null when it is. */
function fieldProblem(field: string, value: unknown): string | null {
  if (field === "promotion") return typeof value === "string" ? null : "isn't a string";
  if (field === "phaseDegrees" || field === "sharePercent") return typeof value === "number" && Number.isFinite(value) ? null : "isn't a finite number";
  // A square: a whole number from 0 (a1) to 63 (h8).
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 63 ? null : "isn't a square from 0 to 63";
}

/**
 * The player's notes on a move: QCMoveMeta's fields, each copied once, those
 * of their kind (a string, a finite number) and no others; undefined when
 * the notes aren't an object, have no string source, or can't be read (a
 * getter that throws). Notes about a move don't decide the game, so notes
 * that don't read are left off the record and the move is played.
 */
function readMeta(value: unknown): QCMoveMeta | undefined {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const given = value as Record<string, unknown>;
    const meta: Record<string, unknown> = {};
    for (const field of META_STRINGS) {
      const v = given[field];
      if (typeof v === "string") meta[field] = v;
    }
    for (const field of META_NUMBERS) {
      const v = given[field];
      if (typeof v === "number" && Number.isFinite(v)) meta[field] = v;
    }
    return meta.source === undefined ? undefined : (meta as unknown as QCMoveMeta);
  } catch {
    return undefined;
  }
}

/**
 * A plain copy of the choice a player returned: its kind's fields, each read
 * once, getters included, and nothing else, each checked to be of its kind.
 * What the match checks and plays is this copy, so a choice that reads
 * differently on each access can't pass the legality check as one move and
 * be played as another. An answer whose type isn't a move's, or whose
 * fields aren't squares, strings or finite numbers where QCMoveChoice says,
 * is no move: the match scores it as an illegal move, and the explorer
 * refuses it as one. Its meta is read by readMeta and never makes it no
 * move, nor throws. A getter on any other field that throws throws here.
 */
export function readChoice(answer: unknown): ReadAnswer {
  if (typeof answer !== "object" || answer === null) return { notAMove: `it is ${describeValue(answer)}, not an object`, given: answer };
  // An array, shown as given: each element read once.
  if (Array.isArray(answer)) return { notAMove: "it is an array, not a move", given: [...(answer as unknown[])] };
  const given = answer as Record<string, unknown>;
  const type = given.type;
  const required =
    type === "split" ? ["from", "targetA", "targetB"]
    : type === "merge" ? ["sourceA", "sourceB", "to"]
    : ["from", "to"];
  const optional = type === "standard" ? ["promotion", "phaseDegrees"] : ["phaseDegrees", "sharePercent"];
  const copy: Record<string, unknown> = { type };
  for (const field of [...required, ...optional]) {
    const value = given[field];
    if (value !== undefined) copy[field] = value;
  }
  // The notes are read last, and a getter on them that throws leaves them off.
  let notes: unknown;
  try {
    notes = given.meta;
  } catch {
    notes = undefined;
  }
  if (notes !== undefined) copy.meta = notes;
  if (type !== "standard" && type !== "split" && type !== "merge") {
    return { notAMove: `its type is ${describeValue(type)}, not "standard", "split" or "merge"`, given: copy };
  }
  for (const field of [...required, ...optional]) {
    const value = copy[field];
    if (value === undefined && optional.includes(field)) continue;
    const problem = value === undefined ? "is missing" : fieldProblem(field, value);
    if (problem) return { notAMove: `its ${field} ${problem}`, given: copy };
  }
  if (copy.meta !== undefined) {
    const meta = readMeta(copy.meta);
    if (meta) copy.meta = meta;
    else delete copy.meta;
  }
  return { choice: copy as QCMoveChoice };
}

/**
 * A choice's riders in the engine's units, quarter turns and a fraction, or
 * null when a rider isn't a whole number of degrees or a whole percent. The
 * choice holds the notation's numbers, so nothing is rounded here: the
 * conversion is exact for every value the notation can write.
 */
export function choiceRiders(choice: QCMoveChoice): { phaseQuarters?: number; splitShare?: number } | null {
  const degrees = choice.phaseDegrees;
  const percent = choice.type === "standard" ? undefined : choice.sharePercent;
  if (degrees !== undefined && !Number.isInteger(degrees)) return null;
  if (percent !== undefined && !Number.isInteger(percent)) return null;
  const turn = ((degrees ?? 0) % 360 + 360) % 360;
  return {
    ...(turn ? { phaseQuarters: turn / DEGREES_PER_QUARTER } : {}),
    ...(percent !== undefined ? { splitShare: percent / SPLIT_SHARE_SCALE } : {}),
  };
}

/** What the ruleset reads off a choice (qc-core rulesetRefusal), or null when its riders aren't whole numbers. */
export function choiceRulesetMove(choice: QCMoveChoice): RulesetMove | null {
  const riders = choiceRiders(choice);
  return riders && { type: choice.type, ...riders };
}

/**
 * The choice for a parsed move. Split target and merge source order is kept,
 * since it selects which square takes the partial iSwap; riders ride along.
 * The measurement outcome is not carried: the simulator decides outcomes.
 */
export function moveToChoice(move: QChessMove): QCMoveChoice {
  const riders = {
    ...(move.phaseQuarters ? { phaseDegrees: phaseQuartersToDegrees(move.phaseQuarters) } : {}),
    ...(move.splitShare !== undefined ? { sharePercent: Math.round(move.splitShare * SPLIT_SHARE_SCALE) } : {}),
  };
  if (move.type === MoveType.SplitJump || move.type === MoveType.SplitSlide) {
    return { type: "split", from: move.square1, targetA: move.square2, targetB: move.square3, ...riders };
  }
  if (move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide) {
    return { type: "merge", sourceA: move.square1, sourceB: move.square2, to: move.square3, ...riders };
  }
  return {
    type: "standard",
    from: move.square1,
    to: move.square2,
    ...(move.promotionPiece ? { promotion: String.fromCharCode(move.promotionPiece).toLowerCase() } : {}),
    ...(move.phaseQuarters ? { phaseDegrees: phaseQuartersToDegrees(move.phaseQuarters) } : {}),
  };
}

/**
 * Read a move string: "e2-e4", "e2e4", "e5xd6ep",
 * "e7-e8q", "b1^a3c3", "a3c3^b1", with ".m0"/".m1" then riders (".s<n>",
 * ".p<k>") after. Null for anything the grammar rejects.
 */
export function moveStringToChoice(moveString: string): QCMoveChoice | null {
  const move = parseMoveString(moveString);
  return move ? moveToChoice(move) : null;
}

/**
 * A move string a caller hands an explorer or the action index, read as a
 * move. One that doesn't read, or that ends in an outcome mark, is the
 * caller's mistake and throws a RangeError: the outcome of a move is the
 * outcome option of apply, never part of the move.
 */
export function readMoveText(moveString: string): QCMoveChoice {
  if (/\.m[01]/.test(moveString)) {
    throw new RangeError(`move "${moveString}" ends in an outcome; the outcome is the outcome option of apply`);
  }
  const choice = moveStringToChoice(moveString);
  if (!choice) throw new RangeError(`move "${moveString}" does not read as a move`);
  return choice;
}

/**
 * The index of the first split (or, for "merge", the first merge) in a legal
 * list, by binary search: the list holds standard moves, then splits, then
 * merges, so a lookup scans only the moves of the choice's own kind, as many
 * as a list of that kind alone would hold. The test compares the type
 * strings themselves, which the search path runs on every chance and apply.
 */
function firstOfKind(legal: readonly QCLegalMove[], kind: "split" | "merge"): number {
  let lo = 0;
  let hi = legal.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const t = legal[mid].type;
    if (t === "standard" || (kind === "merge" && t === "split")) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Whether a move string spells a move the board on `gameData` can make, as a
 * record's move must: a piece letter, x, w or ep the position contradicts
 * ("Qg8-f6" where a knight stands on g8) names no legal move there, though
 * its squares alone would play. A promotion letter in either case reads as
 * the mover's. A string that doesn't parse at all is false too.
 */
export function spellsMoveOn(gameData: QChessGameData, moveString: string): boolean {
  return parseMoveString(promotionInMoversCase(gameData, moveString), gameData) !== null;
}

/**
 * Whether a legal list holds this choice. The list must be in the order the
 * engine builds it (QCLegalMove), or a slice of it in that order. Legality
 * does not depend on the order of a split's targets or a merge's sources, so
 * either order passes, and the choice's own order is what gets played. The
 * list holds both orders wherever they are different moves, and a split
 * onto two empty squares once, since its two orders are the same move. A
 * promotion must name one of the offered pieces, in either case (the engine
 * cases it by the mover's color), and a move that does not promote must
 * name none.
 */
export function isLegalChoice(choice: QCMoveChoice, legal: readonly QCLegalMove[]): boolean {
  switch (choice.type) {
    case "standard": {
      const promotion = choice.promotion?.toLowerCase();
      for (let i = 0; i < legal.length; i++) {
        const m = legal[i];
        if (m.type !== "standard") return false;
        if (m.from !== choice.from || m.to !== choice.to) continue;
        // A pawn's promotions are its squares' only entries, one per piece.
        if (m.promotion === undefined) return !choice.promotion;
        if (m.promotion === promotion) return true;
      }
      return false;
    }
    case "split":
      for (let i = firstOfKind(legal, "split"); i < legal.length; i++) {
        const m = legal[i];
        if (m.type !== "split") return false;
        if (
          m.from === choice.from &&
          ((m.targetA === choice.targetA && m.targetB === choice.targetB) ||
           (m.targetA === choice.targetB && m.targetB === choice.targetA))
        ) return true;
      }
      return false;
    case "merge":
      for (let i = firstOfKind(legal, "merge"); i < legal.length; i++) {
        const m = legal[i];
        if (m.type !== "merge") return false;
        if (
          m.to === choice.to &&
          ((m.sourceA === choice.sourceA && m.sourceB === choice.sourceB) ||
           (m.sourceA === choice.sourceB && m.sourceB === choice.sourceA))
        ) return true;
      }
      return false;
  }
}

/** The legal list's entry for a choice: in the choice's own order of split targets or merge sources where the list holds that order. */
function legalEntryFor(choice: QCMoveChoice, legal: readonly QCLegalMove[]): QCLegalMove | undefined {
  const exact = legal.find((m) => {
    if (m.type !== choice.type) return false;
    if (m.type === "standard" && choice.type === "standard") {
      return m.from === choice.from && m.to === choice.to && m.promotion === choice.promotion?.toLowerCase();
    }
    if (m.type === "split" && choice.type === "split") return m.from === choice.from && m.targetA === choice.targetA && m.targetB === choice.targetB;
    if (m.type === "merge" && choice.type === "merge") return m.to === choice.to && m.sourceA === choice.sourceA && m.sourceB === choice.sourceB;
    return false;
  });
  // A split onto two empty squares is listed once, in one order.
  return exact ?? legal.find((m) => isLegalChoice(choice, [m]));
}

/**
 * A legal choice as a move string: its legal-list entry's notation and its
 * riders, the string a bot sent the legal list would have answered.
 * Undefined when the list doesn't hold the choice.
 */
export function choiceMoveString(choice: QCMoveChoice, legal: readonly QCLegalMove[]): string | undefined {
  const entry = legalEntryFor(choice, legal);
  if (!entry) return undefined;
  const riders = choiceRiders(choice);
  const type = choice.type === "split" ? MoveType.SplitJump : choice.type === "merge" ? MoveType.MergeJump : MoveType.Jump;
  return entry.notation + (riders ? formatRiderSuffix({ type, ...riders }) : "");
}

/**
 * The legal moves a view's player hasn't already been refused on this turn,
 * or every legal move when it has been refused on all of them.
 */
export function unrefusedMoves(view: QCEngineView): readonly QCLegalMove[] {
  if (view.refusedMoves.length === 0) return view.legalMoves;
  const refused = new Set(view.refusedMoves);
  const open = view.legalMoves.filter((m) => !refused.has(m.notation));
  return open.length > 0 ? Object.freeze(open) : view.legalMoves;
}
