/**
 * One-call helpers for driving the engine standalone (position explorers,
 * analysis tools, test harnesses) without wiring up the module, adapter,
 * and engine by hand.
 *
 *   const explorer = await createPositionExplorer(
 *     "position fen 2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1"
 *   );
 *   const result = explorer.apply(explorer.view.legalMoves.standard[0]);
 *
 * For full games with two players, use createGameRunner() instead.
 */

import {
  parsePositionString,
  type QChessPosition,
  type RulesConfig,
} from "./core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";
import { QCEngine } from "./engine";
import { createStackExplorer } from "./stack-explorer";
import { DEFAULT_RULES } from "./rules-presets";
import type { QCExplorer } from "./types";

/** A position as a QChessPosition, or a position/FEN string to parse. */
export type PositionInput = string | QChessPosition;

export interface StandaloneOptions {
  /** Override individual rule fields; defaults to DEFAULT_RULES. */
  rules?: Partial<RulesConfig>;
}

/**
 * The published SDK documents these helpers as taking "a position/FEN
 * string", so a FEN alone is read as the classical position it describes,
 * with no moves. That is never a quantum position: a FEN can't say a piece
 * is partly there, and a quantum start is written as a position string
 * with its setup moves.
 */
function toPosition(input: PositionInput): QChessPosition {
  if (typeof input !== "string") return input;
  const parsed = parsePositionString(input);
  if (parsed) return parsed;
  throw new Error(
    `could not read the position "${input}". ` +
      `Expected a classical FEN or "position fen <fen> [setup ...] [moves ...]".`,
  );
}

/**
 * Load the engine for a position in a single await. Returns a QCEngine
 * ready for getView()/executeMove(). Accepts a QChessPosition or a
 * position/FEN string (e.g. one copied from the app).
 */
export async function createAnalysisEngine(
  position: PositionInput,
  options: StandaloneOptions = {},
): Promise<QCEngine> {
  const mod = await loadQCGameModule();
  const rules: RulesConfig = { ...DEFAULT_RULES, ...options.rules };
  const engine = new QCEngine(new QuantumChessQuantumAdapterWasm(mod), rules);
  engine.initializeFromPosition(toPosition(position));
  return engine;
}

/**
 * Load a sandboxed explorer (engine + do/undo lookahead) for a position
 * in a single await. The explorer's isolated simulations share the loaded
 * module. Accepts a QChessPosition or a position/FEN string.
 */
export async function createPositionExplorer(
  position: PositionInput,
  options: StandaloneOptions = {},
): Promise<QCExplorer> {
  const mod = await loadQCGameModule();
  const rules: RulesConfig = { ...DEFAULT_RULES, ...options.rules };
  const adapterFactory = () => new QuantumChessQuantumAdapterWasm(mod);
  const engine = new QCEngine(adapterFactory(), rules);
  engine.initializeFromPosition(toPosition(position));
  return createStackExplorer(engine, engine.getGameData(), adapterFactory);
}
