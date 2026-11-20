/**
 * One-ply king safety: how likely a move is to lose the mover's king to the
 * opponent's best single reply, and whether a move takes the enemy king for
 * certain. AqaqaqAdapter uses it as a guard around the engine's move when
 * its `kingGuard` option is on, as it is for the reference bot.
 *
 * Exact: a move that measures is followed down both outcomes, each
 * weighted by the chance the explorer gives it.
 *
 * Every explorer call here starts and ends at the same node: each apply
 * that succeeds is undone exactly once, and a failed apply is never undone.
 */

import {
  getLegalTargets,
  isEmptyProbability,
  isFullProbability,
  isSuperposed,
  isWhitePiece,
  MoveVariant,
  reachesLastRank,
  standardMoveVariant,
  PROBABILITY_EPSILON as EPS,
  slidePathSquares,
  type QChessBoardState
} from "./core";
import { QCRefusalError } from "./refusal";
import { isUnderpromotion, PROMOTION_CHOICES } from "./legal-moves";
import { materialBalance } from "./stack-explorer";
import type { QCEngineView, QCExplorer, QCForcedOutcome, QCLegalMove, QCMoveChoice } from "./types";

/**
 * The king guard's one margin, 0.01. A move whose king risk is below it is
 * safe. The guard replaces the engine's move only when that move's risk is
 * above 1 - KING_MARGIN, 0.99; a risk from 0.01 to 0.99 is neither safe nor
 * lost, and the guard lets such a move stand.
 */
export const KING_MARGIN = 0.01;
/** A move whose king risk is below this is safe. */
const KING_SAFE = KING_MARGIN;
/** The guard replaces a move whose king risk is above this: 1 - 0.01, which is 0.99 exactly as a double. */
const KING_LOST = 1 - KING_MARGIN;

// ---------------------------------------------------------------------------
// Board reads
// ---------------------------------------------------------------------------

function kingSymbol(white: boolean): string {
  return white ? "K" : "k";
}

/** The king's total presence: the chance he is still on the board. */
function kingTotal(board: Readonly<QChessBoardState>, white: boolean): number {
  const k = kingSymbol(white);
  let total = 0;
  for (let sq = 0; sq < 64; sq++) {
    if (board.pieces[sq] === k) total += board.probabilities[sq];
  }
  return total;
}

function isSlider(piece: string): boolean {
  const t = piece.toLowerCase();
  return t === "r" || t === "b" || t === "q";
}

/**
 * A capture that removes the king outright with no measurement: a fully
 * present attacker, the whole king on the target, and for a slide no
 * superposed square in between.
 */
function classicallyCertain(
  board: Readonly<QChessBoardState>,
  from: number,
  to: number,
  victimTotal: number
): boolean {
  const probs = board.probabilities;
  const piece = board.pieces[from];
  if (!isFullProbability(probs[from])) return false;
  // Not an empty-or-full test: the king's whole presence, a sum over
  // squares, must stand on the target.
  // eslint-disable-next-line no-restricted-syntax
  if (probs[to] < victimTotal - EPS) return false;
  // A pawn takes diagonally; its forward move onto the king is no capture.
  if (piece.toLowerCase() === "p" && (from & 7) === (to & 7)) return false;
  if (isSlider(piece)) {
    for (const sq of slidePathSquares(from, to)) {
      if (isSuperposed(probs[sq] ?? 0)) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

interface Branch<T> {
  /** The outcome's probability. */
  weight: number;
  value: T;
}

/**
 * Apply `choice`, run `visit` in every outcome it can have, and undo.
 * Null when the move cannot be applied in any outcome.
 *
 * A move whose measurement can go either way is forced both ways, each
 * outcome weighted by its chance. Everything else has one outcome.
 */
function branches<T>(explorer: QCExplorer, choice: QCMoveChoice, visit: () => T): Branch<T>[] | null {
  let p: number | undefined;
  try {
    p = explorer.chance(choice);
  } catch (e) {
    if (e instanceof QCRefusalError) return null; // not playable here
    throw e;
  }

  const outcome = (mode?: QCForcedOutcome): T | null => {
    const r = explorer.apply(choice, mode ? { outcome: mode } : {});
    if (!r.success) return null;
    try {
      return visit();
    } finally {
      explorer.undo();
    }
  };

  if (p === undefined || p === 0 || p === 1) {
    // No measurement, or one whose outcome is certain.
    const value = outcome();
    return value === null ? null : [{ weight: 1, value }];
  }
  const pass = outcome("m1");
  const fail = outcome("m0");
  if (pass === null && fail === null) return null;
  if (pass === null) return [{ weight: 1, value: fail as T }];
  if (fail === null) return [{ weight: 1, value: pass }];
  return [
    { weight: p, value: pass },
    { weight: 1 - p, value: fail }
  ];
}

/** The expected value over branches. */
function expected(list: Branch<number>[]): number {
  return list.reduce((s, b) => s + b.weight * b.value, 0);
}

// ---------------------------------------------------------------------------
// Threat: the opponent's best capture of the king, with the opponent to move
// ---------------------------------------------------------------------------

/**
 * Chance the side to move takes `victimWhite`'s king with one move, as the
 * share of his presence the best capture removes. Classical answers first:
 * no attacker on a king square means 0, a certain capture means 1, and only
 * otherwise does the explorer play the captures out.
 */
function threat(explorer: QCExplorer, victimWhite: boolean): number {
  const board = explorer.view.gameData.board;
  const before = kingTotal(board, victimWhite);
  if (before <= EPS) return 1;

  const king = kingSymbol(victimWhite);
  const kingSquares = new Set<number>();
  for (let sq = 0; sq < 64; sq++) {
    if (board.pieces[sq] === king && !isEmptyProbability(board.probabilities[sq])) kingSquares.add(sq);
  }

  const gameData = explorer.view.gameData;
  // A promoting attacker becomes a queen: the piece it becomes doesn't change what it captures.
  const attacks: QCMoveChoice[] = [];
  for (let from = 0; from < 64; from++) {
    const piece = board.pieces[from];
    if (piece === "." || isEmptyProbability(board.probabilities[from])) continue;
    if (isWhitePiece(piece) === victimWhite) continue;
    // The attacker's moves whichever side the board says is to move.
    for (const to of getLegalTargets(gameData, from, { ignoreTurnOrder: true })) {
      if (!kingSquares.has(to)) continue;
      if (classicallyCertain(board, from, to, before)) return 1;
      attacks.push({ type: "standard", from, to, ...(reachesLastRank(piece, to) ? { promotion: PROMOTION_CHOICES[0] } : {}) });
    }
  }
  if (attacks.length === 0) return 0;

  let best = 0;
  for (const attack of attacks) {
    const list = branches(explorer, attack, () => (before - kingTotal(explorer.view.gameData.board, victimWhite)) / before);
    if (!list) continue;
    best = Math.max(best, expected(list));
    if (best > 1 - EPS) break;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

interface Assessment {
  /** Chance the king is lost, 0..1. */
  risk: number;
  /** Expected material after the move, mover's point of view (pawns). */
  score: number;
}

function assess(explorer: QCExplorer, choice: QCMoveChoice, moverWhite: boolean): Assessment | null {
  const list = branches(explorer, choice, () => {
    const board = explorer.view.gameData.board;
    const material = materialBalance(explorer.view.gameData) * (moverWhite ? 1 : -1);
    const ending = explorer.ending;
    // A move that ends the game has no reply. The mover's risk is the
    // chance the ending goes against the mover: none for a king capture, the
    // measurement's odds for a fifty-move or repetition ending.
    const lost = ending ? (moverWhite ? ending.odds.black_win : ending.odds.white_win) : null;
    const risk = lost !== null ? lost : kingTotal(board, !moverWhite) <= EPS ? 0 : threat(explorer, moverWhite);
    return { risk, material };
  });
  if (!list) return null;
  return {
    risk: expected(list.map((b) => ({ weight: b.weight, value: b.value.risk }))),
    score: expected(list.map((b) => ({ weight: b.weight, value: b.value.material })))
  };
}

/**
 * Chance, 0..1, that after `choice` the opponent's best single reply takes
 * the mover's king. `explorer` must be at the position `choice` is played
 * from. Null when the move can't be played there.
 */
export function kingCaptureChance(explorer: QCExplorer, choice: QCMoveChoice, moverWhite: boolean): number | null {
  return assess(explorer, choice, moverWhite)?.risk ?? null;
}

/**
 * A legal move that takes the enemy king for certain, or null. Read off
 * the view alone when the capture is classical; otherwise, given an
 * explorer at the view's position, the capture is played out and counts
 * only if no outcome leaves the king any presence.
 */
export function findCertainKingCapture(view: QCEngineView, explorer: QCExplorer): QCMoveChoice | null {
  const board = view.gameData.board;
  const moverWhite = view.sideToMove === "white";
  const enemy = kingSymbol(!moverWhite);
  const enemyTotal = kingTotal(board, !moverWhite);
  if (enemyTotal <= EPS) return null;

  // Each pair of squares once: a promotion captures as a queen.
  const captures = view.legalMoves.filter(
    (m) => m.type === "standard" && !isUnderpromotion(m)
      && board.pieces[m.to] === enemy && !isEmptyProbability(board.probabilities[m.to])
      && standardMoveVariant(view.gameData, m.from, m.to) === MoveVariant.Capture
  ) as Array<QCLegalMove & { type: "standard" }>;
  for (const m of captures) {
    if (classicallyCertain(board, m.from, m.to, enemyTotal)) return plainChoice(m);
  }
  for (const m of captures) {
    const list = branches(explorer, m, () => kingTotal(explorer.view.gameData.board, !moverWhite));
    if (list && list.every((b) => b.value <= EPS)) return plainChoice(m);
  }
  return null;
}

/** A standard legal move as the bare choice, without the list's description of it. */
function plainChoice(m: QCLegalMove & { type: "standard" }): QCMoveChoice {
  return { type: "standard", from: m.from, to: m.to, ...(m.promotion !== undefined ? { promotion: m.promotion } : {}) };
}

export interface KingGuardResult {
  /** The move to play: the engine's, or the guard's replacement. */
  choice: QCMoveChoice;
  /** Where a replacement came from; null when the engine's move stands. */
  replacedBy: "candidate" | "scan" | null;
  /** King risk of the engine's move, or null if unmeasured. */
  engineRisk: number | null;
  /** King risk of the move to play, or null if unmeasured. */
  risk: number | null;
  /** The deadline passed before the guard looked at every move. */
  timedOut: boolean;
}

/**
 * The guard. If the engine's move has a king risk above 1 - KING_MARGIN
 * (0.99) and some legal move's risk is below KING_MARGIN (0.01), play such a
 * safe move instead: the first safe one among the engine's own alternatives,
 * else the safe legal move with the lowest risk and then the best material
 * after it. Otherwise the engine's move stands.
 *
 * `view` is the mover's view (its legal moves are what the mover may play);
 * `explorer` must be at the same position.
 */
export function guardKingSafety(
  view: QCEngineView,
  explorer: QCExplorer,
  engineChoice: QCMoveChoice,
  alternatives: readonly QCMoveChoice[],
  deadline: number
): KingGuardResult {
  const moverWhite = view.sideToMove === "white";
  // A lazy explorer replays the whole game on its first touch, and that
  // can't be cut short. Build it first so its time counts against the
  // deadline before anything is assessed.
  void explorer.view;
  if (Date.now() >= deadline) {
    return { choice: engineChoice, replacedBy: null, engineRisk: null, risk: null, timedOut: true };
  }
  const engine = kingCaptureChance(explorer, engineChoice, moverWhite);
  const keep = (timedOut: boolean): KingGuardResult => ({
    choice: engineChoice,
    replacedBy: null,
    engineRisk: engine,
    risk: engine,
    timedOut
  });
  if (engine === null || engine <= KING_LOST) return keep(false);

  for (const alt of alternatives) {
    if (Date.now() >= deadline) return keep(true);
    const r = kingCaptureChance(explorer, alt, moverWhite);
    if (r !== null && r < KING_SAFE) {
      return { choice: alt, replacedBy: "candidate", engineRisk: engine, risk: r, timedOut: false };
    }
  }

  let best: { choice: QCMoveChoice; risk: number; score: number } | null = null;
  let timedOut = false;
  // Each pair of squares once: a promotion is scanned as a queen. An
  // underpromotion has the queen's king risk, since the piece a pawn
  // becomes changes none of the opponent's captures of the king, and less
  // material, so this pick would never choose one.
  for (const choice of view.legalMoves) {
    if (isUnderpromotion(choice)) continue;
    if (Date.now() >= deadline) { timedOut = true; break; }
    const a = assess(explorer, choice, moverWhite);
    if (!a || a.risk >= KING_SAFE) continue;
    if (!best || a.risk < best.risk || (a.risk === best.risk && a.score > best.score)) {
      best = { choice, risk: a.risk, score: a.score };
    }
  }
  if (!best) return keep(timedOut);
  return { choice: best.choice, replacedBy: "scan", engineRisk: engine, risk: best.risk, timedOut };
}
