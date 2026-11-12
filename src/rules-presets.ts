import { parseRulesetTag, rulesFromRulesetSwitches, type RulesConfig } from "./core";

/**
 * Standard quantum chess rules: superposition, split/merge, king capture
 * objective. Castling, en passant and promotion are always on. Spread and
 * override fields to customize:  `{ ...DEFAULT_RULES, allowMerge: false }`.
 */
export const DEFAULT_RULES: RulesConfig = {
  quantumEnabled: true,
  allowSplit: true,
  allowMerge: true,
  allowPhaseRotation: false,
  objective: "king_capture",
};

/**
 * The rules of a ruleset, named the way a record's QCRuleset tag names it:
 * the switches that are on, from "split merge phase share" and in that order.
 * "" is standard moves alone, and "split merge" is standard play. null for a
 * name that isn't a ruleset. A settings object built by hand can match no
 * ruleset (phase rotation without `phaseAnyAngle` takes quarter turns only,
 * a season's restriction), so this is the way to get one that does.
 */
export function rulesForRuleset(name: string): RulesConfig | null {
  const switches = parseRulesetTag(name);
  return switches ? { ...DEFAULT_RULES, ...rulesFromRulesetSwitches(switches) } : null;
}

/** Classical chess rules: quantum and split/merge disabled. */
export const CLASSICAL_RULES: RulesConfig = {
  ...DEFAULT_RULES,
  quantumEnabled: false,
  allowSplit: false,
  allowMerge: false,
  allowPhaseRotation: false,
};
