import { DEFAULT_RULES, parseRulesetTag, rulesFromRulesetSwitches, type RulesConfig } from "./core";

// The standard rules are qc-core's, the one copy every package starts from
// (the SDK index exports them with the rest of qc-core). Re-exported here
// because the papers' verification scripts import them from this file
// (docs/papers/qc-rules/examples/engine-check.mts).
export { DEFAULT_RULES };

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
