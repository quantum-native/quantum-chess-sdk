import type { RulesConfig } from "./gameMode";

/**
 * The rules version this build plays, the number on the published rules
 * paper ("Quantum Chess rules 1.0"). Every game record carries the version it
 * was played under, so a replay can tell when it is running on other rules.
 *
 * Raise the first number when a rule change alters what a recorded game does:
 * a move's meaning, its legality, its outcome, an ending. Raise the second
 * for a paper clarification that leaves play as it was. A fix that brings
 * the game into line with the paper raises neither. The fixed-games test in qc-sdk
 * (test/rules-corpus.test.ts) fails on such a change until the version goes
 * up and the corpus is recorded under the new number. Never re-record the
 * corpus of a version that has shipped.
 */
export const QC_RULES_VERSION = "1.0";

/** The PGN tag that carries a record's rules version. */
export const RULES_VERSION_PGN_TAG = "QCRules";

/** The PGN tag that names a record's ruleset: the switches that were on. */
export const RULESET_PGN_TAG = "QCRuleset";

/**
 * The four switches a ruleset is made of, in the order the tag lists them.
 * A season that limits phases to quarter turns is a game restriction, not a
 * switch: its tag says `phase`.
 */
export interface RulesetSwitches {
  split: boolean;
  merge: boolean;
  phase: boolean;
  share: boolean;
}

const RULESET_SWITCH_ORDER = ["split", "merge", "phase", "share"] as const;

/** The switches a RulesConfig turns on. Quantum off turns all of them off. */
export function rulesetSwitches(rules: RulesConfig): RulesetSwitches {
  const q = rules.quantumEnabled;
  return {
    split: q && rules.allowSplit,
    merge: q && rules.allowMerge,
    phase: q && rules.allowPhaseRotation,
    share: q && rules.allowSplitStrength === true
  };
}

/** The QCRuleset tag value: the names of the switches that are on, space-separated, in fixed order. */
export function rulesetTagValue(rules: RulesConfig): string {
  const sw = rulesetSwitches(rules);
  return RULESET_SWITCH_ORDER.filter((name) => sw[name]).join(" ");
}

/**
 * The rules a record's ruleset plays under: standard moves always, and each
 * switch that is on. A season's restriction is not a switch, so a phase
 * rider may take any whole degree here (rules 1.0, Phase).
 */
export function rulesFromRulesetSwitches(sw: RulesetSwitches): RulesConfig {
  return {
    quantumEnabled: sw.split || sw.merge || sw.phase || sw.share,
    allowSplit: sw.split,
    allowMerge: sw.merge,
    allowPhaseRotation: sw.phase,
    phaseAnyAngle: sw.phase,
    allowSplitStrength: sw.share,
    objective: "king_capture"
  };
}

/** Read a QCRuleset tag value. null when a token is unknown, repeated or out of order. */
export function parseRulesetTag(value: string): RulesetSwitches | null {
  const tokens = value.trim() === "" ? [] : value.trim().split(/\s+/);
  const sw: RulesetSwitches = { split: false, merge: false, phase: false, share: false };
  let last = -1;
  for (const token of tokens) {
    const idx = (RULESET_SWITCH_ORDER as readonly string[]).indexOf(token);
    if (idx < 0 || idx <= last) return null;
    last = idx;
    sw[token as keyof RulesetSwitches] = true;
  }
  return sw;
}

/**
 * A record's rules version. null is a record written before rules were
 * versioned: release 1.21.0 and earlier, and any record that does not say.
 */
export type RecordedRulesVersion = string | null;

/** A version string as [major, minor], or null when it does not read as one. */
function versionParts(v: string): [number, number] | null {
  const m = /^(\d+)\.(\d+)$/.exec(v);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Whether a replay checks each recorded move's legality, for a record that
 * says `recorded`. A record from rules 1.0 on holds only moves those rules
 * make legal, so its replay refuses any other. A record that does not say
 * was played before the rules were versioned, under rules that let it make
 * moves 1.0 refuses (a king split onto its castling square, a split onto a
 * full square of its own label, a letterless promotion), so its moves replay
 * as recorded, through the reader that checks them against the board. A
 * version that does not read as one is checked.
 */
export function replayChecksLegality(recorded: string | undefined): boolean {
  if (recorded === undefined) return false;
  const parts = versionParts(recorded);
  return parts === null || parts[0] >= 1;
}

/**
 * What to tell a player who opens a record played under other rules, or null
 * when the record is on this build's rules. The replay still runs; this says
 * it may not come out the way the game was played.
 *
 * Only the first number counts. The rules paper raises the second number for
 * a clarification that leaves play unchanged, so 1.0 and 1.1 records replay
 * alike and need no warning.
 */
export function rulesVersionNotice(recorded: RecordedRulesVersion): string | null {
  const mine = versionParts(QC_RULES_VERSION)!;
  const theirs = recorded === null ? null : versionParts(recorded);
  if (theirs !== null && theirs[0] === mine[0]) return null;
  const newer = theirs !== null && theirs[0] > mine[0];
  return newer
    ? "This game was played on newer rules than this version of Quantum Chess. Update to replay it exactly."
    : "This game was played on older rules. It replays on today's rules, so some moves may not come out the way they did.";
}
