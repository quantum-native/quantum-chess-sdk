// Conformance with the published rules: the reference games that ship with
// the rules paper (docs/papers/qc-rules/reference), replayed on this SDK's
// engine and compared position by position.
//
// The same function that writes each position into the published file
// (referencePosition) reads the engine here, so the file and the check can
// never describe a position differently. export.mts imports it.

import {
  QC_RULES_VERSION,
  indexToSquareName,
  isSuperposed,
  parseMoveString,
  parseRulesetTag,
  rulesFromRulesetSwitches,
  squareNameToIndex,
  type RulesConfig,
} from "./core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";

import { QCEngine } from "./engine";
import { moveStringToChoice } from "./move-choice";
import type { QCExecuteOptions } from "./types";

/** One square with a label or a nonzero probability. */
export interface ReferenceSquare {
  label: string;
  p: number;
}

export type ReferenceResult = "white_win" | "black_win" | "draw";

/** A position as the rules paper's reference games write it (reference README, "A position"). */
export interface ReferencePosition {
  sideToMove: "w" | "b";
  squares: Record<string, ReferenceSquare>;
  castling: string;
  enPassant: string;
  fiftyCounter: number;
  legal: { standard: string[]; splits: string[]; merges: string[] };
  result: ReferenceResult | null;
  endingReached: "fifty_move" | "repetition" | "no_legal_move" | null;
  nextMove: string | null;
}

export interface ReferenceGame {
  name: string;
  ruleset: { name: string; tag: string; split: boolean; merge: boolean; phaseRotation: boolean; splitShare: boolean };
  startingFen: string;
  setupMoves: string[];
  moves: string[];
  /** positions[i] is the position before moves[i]; the last is after the final move. */
  positions: ReferencePosition[];
  ending?: { measured: string; result: ReferenceResult; position: ReferencePosition };
}

/** The published file: qc-rules-<version>-reference-games.json. */
export interface ReferenceGamesFile {
  rulesVersion: string;
  engineSha256: string;
  probabilityDecimals: number;
  games: ReferenceGame[];
}

/** Where a replay first parts from the reference game. */
export interface ConformanceMismatch {
  game: string;
  /** Index into positions; moves.length for the final position, -1 for the ending. */
  position: number;
  field: string;
  expected: unknown;
  actual: unknown;
}

/** The reference README's tolerance: each probability within 1e-9 of the listed value. */
const REFERENCE_PROBABILITY_TOLERANCE = 1e-9;

function castling(flags: number): string {
  const s = (flags & 1 ? "K" : "") + (flags & 2 ? "Q" : "") + (flags & 4 ? "k" : "") + (flags & 8 ? "q" : "");
  return s || "-";
}

// The result once the game is over. The engine's win check covers king
// capture only. The no-legal-move draw is read off the empty legal-move list.
// A measured ending's verdict is filled in only when no square is left
// uncertain, since otherwise it depends on random outcomes.
function verdict(engine: QCEngine, b: { pieces: string[]; probabilities: number[] }, legalCount: number): ReferenceResult | null {
  const win = engine.checkWinCondition();
  if (win !== null) return win;
  if (engine.measuredEndingRule() !== null) {
    if (b.probabilities.some(isSuperposed)) return null;
    const stands = (k: string) => b.pieces.some((x, i) => x === k && b.probabilities[i] > 0);
    const w = stands("K"), bl = stands("k");
    return w === bl ? "draw" : w ? "white_win" : "black_win";
  }
  return legalCount === 0 ? "draw" : null;
}

/**
 * The engine's current position in the reference games' form, with each
 * probability rounded to `decimals` places.
 */
export function referencePosition(engine: QCEngine, nextMove: string | null, decimals = 10): ReferencePosition {
  const b = engine.getGameData().board;
  const round = (p: number) => Number(p.toFixed(decimals));
  const squares: Record<string, ReferenceSquare> = {};
  for (let i = 0; i < 64; i++) {
    const p = round(b.probabilities[i]);
    if (b.pieces[i] !== "." || p > 0) squares[indexToSquareName(i)] = { label: b.pieces[i], p };
  }
  const legal = engine.getView().legalMoves;
  const sq = indexToSquareName;
  // Promotion letters in the records' case: uppercase for White.
  const white = b.ply % 2 === 0;
  const standard: string[] = [];
  const splits = new Set<string>();
  const merges = new Set<string>();
  // The SDK lists both orders of each split and merge; the file lists each pair once, in board order.
  for (const m of legal) {
    if (m.type === "standard") {
      const promotion = m.promotion === undefined ? "" : white ? m.promotion.toUpperCase() : m.promotion.toLowerCase();
      standard.push(`${sq(m.from)}-${sq(m.to)}${promotion}`);
    } else if (m.type === "split") {
      splits.add(`${sq(m.from)}^${sq(Math.min(m.targetA, m.targetB))}${sq(Math.max(m.targetA, m.targetB))}`);
    } else {
      merges.add(`${sq(Math.min(m.sourceA, m.sourceB))}${sq(Math.max(m.sourceA, m.sourceB))}^${sq(m.to)}`);
    }
  }
  return {
    sideToMove: white ? "w" : "b",
    squares,
    castling: castling(b.castleFlags),
    enPassant: b.enPassantSquare >= 0 ? sq(b.enPassantSquare) : "-",
    fiftyCounter: b.fiftyCount,
    legal: { standard: standard.sort(), splits: [...splits].sort(), merges: [...merges].sort() },
    result: verdict(engine, b, legal.length),
    endingReached: engine.measuredEndingRule() ?? (legal.length === 0 && engine.checkWinCondition() === null ? "no_legal_move" : null),
    nextMove,
  };
}

/** The rules a reference game plays under, from its ruleset tag. */
export function referenceGameRules(game: ReferenceGame): RulesConfig {
  const sw = parseRulesetTag(game.ruleset.tag);
  if (!sw) throw new Error(`${game.name}: unreadable ruleset tag "${game.ruleset.tag}"`);
  return rulesFromRulesetSwitches(sw);
}

/** The first difference between two positions, or null. Probabilities compare within the tolerance. */
export function comparePositions(
  expected: ReferencePosition,
  actual: ReferencePosition,
): { field: string; expected: unknown; actual: unknown } | null {
  const scalar = ["sideToMove", "castling", "enPassant", "fiftyCounter", "result", "endingReached", "nextMove"] as const;
  for (const k of scalar) {
    if (expected[k] !== actual[k]) return { field: k, expected: expected[k], actual: actual[k] };
  }
  for (const k of ["standard", "splits", "merges"] as const) {
    const e = expected.legal[k].join(" "), a = actual.legal[k].join(" ");
    if (e !== a) return { field: `legal.${k}`, expected: e, actual: a };
  }
  const names = new Set([...Object.keys(expected.squares), ...Object.keys(actual.squares)]);
  for (const name of [...names].sort((x, y) => squareNameToIndex(x) - squareNameToIndex(y))) {
    const e = expected.squares[name] ?? { label: ".", p: 0 };
    const a = actual.squares[name] ?? { label: ".", p: 0 };
    if (e.label !== a.label) return { field: `squares.${name}.label`, expected: e.label, actual: a.label };
    // Written so a NaN, an infinity or a value outside [0, 1] on either side is a difference, never a match.
    const valid = (p: number) => Number.isFinite(p) && p >= 0 && p <= 1;
    if (!valid(e.p) || !valid(a.p) || !(Math.abs(e.p - a.p) <= REFERENCE_PROBABILITY_TOLERANCE)) {
      return { field: `squares.${name}.p`, expected: e.p, actual: a.p };
    }
  }
  return null;
}

/** The outcome a recorded move string carries, if it measures. */
function recordedOutcome(move: string): QCExecuteOptions {
  const parsed = parseMoveString(move);
  if (!parsed?.doesMeasurement) return {};
  return { outcome: parsed.measurementOutcome === 1 ? "m1" : "m0" };
}

/**
 * Replay one reference game on a fresh engine, with every recorded outcome
 * forced, and compare each position with the published one. Returns the first
 * difference, or null when the engine plays the game exactly as published.
 * `newQuantum` makes a quantum adapter on this SDK's engine; each call's
 * adapter is disposed here.
 */
export function checkReferenceGame(
  game: ReferenceGame,
  newQuantum: () => QuantumChessQuantumAdapterWasm,
  decimals = 10,
): ConformanceMismatch | null {
  const rules = referenceGameRules(game);
  const miss = (position: number, d: { field: string; expected: unknown; actual: unknown }): ConformanceMismatch => ({
    game: game.name, position, ...d,
  });
  const quantum = newQuantum();
  try {
    const engine = new QCEngine(quantum, rules);
    engine.initializeFromPosition({ startingFen: game.startingFen, setupMoves: game.setupMoves, history: [] });
    for (let i = 0; i <= game.moves.length; i++) {
      const next = i < game.moves.length ? game.moves[i] : null;
      const diff = comparePositions(game.positions[i], referencePosition(engine, next, decimals));
      if (diff) return miss(i, diff);
      if (next === null) break;
      const choice = moveStringToChoice(next);
      if (!choice) return miss(i, { field: "move", expected: next, actual: "unreadable" });
      const result = engine.executeMove(choice, recordedOutcome(next));
      if (!result.success) return miss(i, { field: "move", expected: next, actual: `refused: ${result.error}` });
      const played = engine.getMoveHistory().at(-1)!.moveString;
      if (played !== next) return miss(i, { field: "move", expected: next, actual: played });
    }
  } finally {
    quantum.dispose();
  }
  if (!game.ending) return null;

  // The ending replays the way a checked record does: on a fresh engine, as a
  // rules position with its ending measurement.
  const ending = game.ending;
  const measured = ending.measured.trim() === "" ? [] : ending.measured.trim().split(/\s+/).map((t) => {
    const [square, outcome] = t.split(":");
    return { square: squareNameToIndex(square), outcome: (outcome === "1" ? 1 : 0) as 0 | 1 };
  });
  const endQuantum = newQuantum();
  try {
    const engine = new QCEngine(endQuantum, rules);
    engine.initializeFromPosition({
      startingFen: game.startingFen,
      setupMoves: game.setupMoves,
      history: game.moves,
      endingMeasurement: measured,
      rulesVersion: QC_RULES_VERSION,
    });
    const result = engine.measureForEnding();
    if (result !== ending.result) return miss(-1, { field: "ending.result", expected: ending.result, actual: result });
    const diff = comparePositions(ending.position, { ...referencePosition(engine, null, decimals), result });
    return diff ? miss(-1, { ...diff, field: `ending.${diff.field}` }) : null;
  } catch (e) {
    return miss(-1, { field: "ending", expected: ending.measured, actual: (e as Error).message });
  } finally {
    endQuantum.dispose();
  }
}

/** Check every game in a reference file on the SDK's engine. An empty list means the engine conforms. */
export async function checkReferenceGames(file: ReferenceGamesFile): Promise<ConformanceMismatch[]> {
  const mod = await loadQCGameModule();
  return checkReferenceGamesWith(file, () => new QuantumChessQuantumAdapterWasm(mod));
}

/** checkReferenceGames on the engines `newQuantum` makes. */
export function checkReferenceGamesWith(
  file: ReferenceGamesFile,
  newQuantum: () => QuantumChessQuantumAdapterWasm,
): ConformanceMismatch[] {
  if (file.rulesVersion !== QC_RULES_VERSION) {
    return [{ game: "*", position: 0, field: "rulesVersion", expected: QC_RULES_VERSION, actual: file.rulesVersion }];
  }
  return file.games.flatMap((g) => {
    const m = checkReferenceGame(g, newQuantum, file.probabilityDecimals);
    return m ? [m] : [];
  });
}
