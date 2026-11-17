// ---------------------------------------------------------------------------
// The one check of a move against a ruleset
// ---------------------------------------------------------------------------
//
// The SDK engine, the relay and the Convex correspondence engine all ask this
// one function whether the game's rules allow a move. Each used to carry its
// own copy, and the three worded their refusals three ways.
//
// Online play is not a separate case here. An online game's rules come from
// parseWireRules, which never turns on the lab riders (phaseAnyAngle,
// allowSplitStrength), so an angle off the quarter turn or a split strength
// is refused online by the same lines that refuse it under any ruleset
// without those switches.
// ---------------------------------------------------------------------------

import type { RulesConfig } from "./gameMode";
import {
  SPLIT_SHARE_SCALE,
  isSpellableSplitShare,
  isWholeQuarterPhase,
  normalizePhaseQuarters,
  normalizeSplitShare,
} from "./move";
import { MoveType, type QChessMove } from "./types";

/**
 * What the ruleset reads off a move: its kind and its riders. The SDK's move
 * choice has this shape as it is; a parsed QChessMove goes through
 * rulesetMoveOf.
 */
export interface RulesetMove {
  type: "standard" | "split" | "merge";
  /** Phase rider in quarter turns; absent or 0 for none. */
  phaseQuarters?: number;
  /** Split strength: the share sent to the first square; absent for the standard split. */
  splitShare?: number;
}

/** A parsed move as the ruleset reads it. */
export function rulesetMoveOf(move: QChessMove): RulesetMove {
  const type =
    move.type === MoveType.SplitJump || move.type === MoveType.SplitSlide
      ? "split"
      : move.type === MoveType.MergeJump || move.type === MoveType.MergeSlide
        ? "merge"
        : "standard";
  return {
    type,
    ...(move.phaseQuarters !== undefined ? { phaseQuarters: move.phaseQuarters } : {}),
    ...(move.splitShare !== undefined ? { splitShare: move.splitShare } : {}),
  };
}

/**
 * Why `rules` forbid the move, or null when they allow it: a split or merge
 * under a ruleset without them, a phase rotation or a split strength the
 * ruleset has no switch for. With quantum off nothing quantum is allowed,
 * whatever the gates say. Such a move is not a legal move.
 *
 * `.s50` is the standard share, which the move reader leaves unset, so it
 * passes under every ruleset.
 */
export function rulesetRefusal(move: RulesetMove, rules: RulesConfig): string | null {
  const phaseQuarters = normalizePhaseQuarters(move.phaseQuarters);
  if (phaseQuarters && !(rules.quantumEnabled && rules.allowPhaseRotation)) {
    return "Phase rotation is not allowed in this game.";
  }
  if (phaseQuarters && !isWholeQuarterPhase(phaseQuarters) && !rules.phaseAnyAngle) {
    return "Phase rotations in this game are quarter turns only.";
  }
  if (move.type !== "standard" && move.splitShare !== undefined) {
    if (!isSpellableSplitShare(move.splitShare)) {
      return `Split strength is the share sent to the first square, a whole percent from 1 to ${SPLIT_SHARE_SCALE - 1}.`;
    }
    if (normalizeSplitShare(move.splitShare) !== undefined && !rules.allowSplitStrength) {
      return "Split strength is not allowed in this game.";
    }
  }
  if (move.type === "split" && !(rules.quantumEnabled && rules.allowSplit)) {
    return "Split moves are not allowed in this game.";
  }
  if (move.type === "merge" && !(rules.quantumEnabled && rules.allowMerge)) {
    return "Merge moves are not allowed in this game.";
  }
  return null;
}

/**
 * A move a client sends to a server (the relay, or Convex for correspondence)
 * may not name its measurement's outcome: the server draws it. No shipped
 * client sends one; the web client writes its wire moves without `.m`, back
 * to the first Steam build.
 */
export function clientOutcomeRefusal(move: QChessMove): string | null {
  return move.doesMeasurement ? "Measurement outcomes are decided by the server." : null;
}
