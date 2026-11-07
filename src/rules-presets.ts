import type { RulesConfig } from "./core";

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

/** Classical chess rules: quantum and split/merge disabled. */
export const CLASSICAL_RULES: RulesConfig = {
  ...DEFAULT_RULES,
  quantumEnabled: false,
  allowSplit: false,
  allowMerge: false,
  allowPhaseRotation: false,
};
