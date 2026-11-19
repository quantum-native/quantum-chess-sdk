/**
 * One-call helpers for driving the engine standalone (explorers for search
 * and episodes, record replays, analysis tools, test harnesses) without
 * wiring up the module, adapter, and engine by hand.
 *
 *   const explorer = await createPositionExplorer(
 *     "position fen 2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1"
 *   );
 *   const result = explorer.apply(explorer.view.legalMoves[0]);
 *
 * For full games with two players, use createGameRunner() instead.
 */
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";
import { QCEngine } from "./engine";
import { createExplorerAt, readPosition, readRecordOn, type PositionInput, type QCRecord } from "./stack-explorer";
import { DEFAULT_RULES, rulesForRuleset } from "./rules-presets";
import type { QCExplorer } from "./types";

export type { PositionInput };

export interface StandaloneOptions {
  /**
   * The rules, as the name of a ruleset such as "split merge" (the switches
   * that are on, as a record's ruleset tag writes them). Omitted, the
   * standard rules. A name that isn't a ruleset throws.
   */
  ruleset?: string;
}

/** What createPositionExplorer takes beside the position. */
export interface QCExplorerOptions extends StandaloneOptions {
  /**
   * The ply, from the starting FEN, at which the game is cut off (truncated,
   * record result "*") when it hasn't ended: a start at or past it is
   * truncated at once. Not a rule: the rules have no ply limit. A whole
   * number of 1 or more; any other value throws a RangeError. Default none.
   */
  maxPly?: number;
}

function rulesOf(options: StandaloneOptions) {
  if (options.ruleset === undefined) return DEFAULT_RULES;
  const rules = rulesForRuleset(options.ruleset);
  if (!rules) throw new Error(`"${options.ruleset}" is not a ruleset`);
  return rules;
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
  const rules = rulesOf(options);
  const engine = new QCEngine(new QuantumChessQuantumAdapterWasm(mod), rules);
  engine.initializeFromPosition(readPosition(position));
  return engine;
}

/**
 * An explorer at a position, on the engine shipped with the SDK, in a
 * single await: a search's sandbox, or a whole episode. Without a position,
 * the classical start. A position that doesn't read or doesn't replay
 * throws the QCRefusalError "bad_start". The explorer's simulations, its
 * forks' included, share the loaded module.
 */
export async function createPositionExplorer(
  position?: PositionInput,
  options: QCExplorerOptions = {},
): Promise<QCExplorer> {
  const mod = await loadQCGameModule();
  return createExplorerAt(position, rulesOf(options), () => new QuantumChessQuantumAdapterWasm(mod), options.maxPly);
}

/**
 * Read a PGN record: an explorer at its start, under its ruleset, with its
 * moves and its ending measurement, so that applying each move with its
 * outcome, and the last with the record's endingMeasurement, plays the
 * recorded game. A record that isn't valid by the PGN format's rule throws
 * the QCRefusalError "bad_start".
 */
export async function readRecord(pgn: string, options: Pick<QCExplorerOptions, "maxPly"> = {}): Promise<QCRecord> {
  const mod = await loadQCGameModule();
  return readRecordOn(pgn, () => new QuantumChessQuantumAdapterWasm(mod), options.maxPly);
}
