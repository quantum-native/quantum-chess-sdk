export type GameModeId =
  | "sandbox"
  | "local"
  | "vs_ai"
  | "ai_vs_ai"
  | "online_ranked"
  | "online_unranked"
  | "alchemy_league"
  | "tournament"
  | "puzzle"
  | "tutorial"
  | "spectate"
  | "analysis";
export type PlayerSide = "white" | "black";
export type PlayerControl = "human_local" | "human_remote" | "ai";
export type MatchmakingType = "none" | "casual" | "ranked";
/**
 * What a game is played for. "king_capture" is a game won by capturing the
 * king (Rules 1.0, Sec. 7); "puzzle" is a puzzle's own goal.
 */
export type ObjectiveType = "king_capture" | "puzzle";

/**
 * Objective names written before Rules 1.0's wording. An installed app, a
 * relay or a save from before the rename can still send or hold them.
 */
const OBJECTIVE_RENAMES: Readonly<Record<string, ObjectiveType>> = { checkmate: "king_capture" };

/**
 * An objective as received or stored, under today's name. Anything that is
 * not an old name comes back unchanged, so a check after this still refuses
 * a value that was never an objective.
 */
export function currentObjective(value: unknown): unknown {
  return typeof value === "string" && Object.hasOwn(OBJECTIVE_RENAMES, value) ? OBJECTIVE_RENAMES[value] : value;
}

/** A received or stored rules object with its objective under today's name. */
export function withCurrentObjective<T extends object>(rules: T): T {
  if (!("objective" in rules)) return rules;
  const objective = currentObjective((rules as { objective: unknown }).objective);
  return objective === (rules as { objective: unknown }).objective ? rules : { ...rules, objective };
}
export type StartingPositionType = "classical" | "custom";

export interface PlayerConfig {
  side: PlayerSide;
  control: PlayerControl;
}

/**
 * A timed game's clock: `initialSeconds` each, `incrementSeconds` added after
 * every move, no cap (qc-core clock.ts has the rule). Clients up to 1.22.0
 * also send a `maxSeconds` in a room's start payload and in saved games; it
 * is read nowhere, and createGameModeConfig drops it.
 */
export interface TimeControlConfig {
  initialSeconds: number;
  incrementSeconds: number;
}

export interface RulesConfig {
  quantumEnabled: boolean;
  allowSplit: boolean;
  allowMerge: boolean;
  /** Moves may carry a phase rotation (`.p<k>`, k degrees); quarter turns only unless phaseAnyAngle. */
  allowPhaseRotation: boolean;
  /** Universal QC: the phase rider takes any whole degree, not just quarter turns. */
  phaseAnyAngle?: boolean;
  /**
   * Universal QC: a split or merge may set its strength (`.s<n>`), the share
   * n/100 a split sends to the first target. A merge at the same share
   * undoes that split.
   */
  allowSplitStrength?: boolean;
  objective: ObjectiveType;
}

export interface VariantDefinition {
  id: string;
  name: string;
  description?: string;
  ruleOverrides?: Partial<RulesConfig>;
  startingPosition?: StartingPositionType;
}

export interface GameModeConfig {
  modeId: GameModeId;
  label: string;
  players: [PlayerConfig, PlayerConfig];
  rules: RulesConfig;
  matchmaking: MatchmakingType;
  timeControl?: TimeControlConfig;
  puzzleId?: string;
  tutorialId?: string;
  variantId?: string;
  startingPosition: StartingPositionType;
}

export interface GameModeConfigOverrides {
  puzzleId?: string;
  tutorialId?: string;
  timeControl?: TimeControlConfig;
  players?: Partial<Record<PlayerSide, PlayerControl>>;
  variant?: VariantDefinition;
}

/**
 * Standard Quantum Chess: superposition, split and merge, no phase rotation,
 * played to king capture. Castling, en passant and promotion are always on.
 * The one copy of the standard rules: every mode preset below, the SDK, the
 * relay's matched rooms and the reading of a missing wire rules object start
 * from it. Spread and override fields to customize:
 * `{ ...DEFAULT_RULES, allowMerge: false }`.
 */
export const DEFAULT_RULES: Readonly<RulesConfig> = Object.freeze({
  quantumEnabled: true,
  allowSplit: true,
  allowMerge: true,
  allowPhaseRotation: false,
  objective: "king_capture"
});

/**
 * The rules of an online game, read from the rules object a host published
 * (a game:start, a waiting-room config, a relay snapshot). The object is a
 * client's and untyped on the wire, so the relay and every client read it
 * here, the one way:
 *
 * - `quantumEnabled` and `allowPhaseRotation` are on only when sent as true.
 *   Every client folds quantumEnabled into the split and merge gates
 *   (legalTargetOptions, rulesetRefusal), so a host declaring quantum off
 *   with splits on plays no splits anywhere.
 * - `allowSplit` and `allowMerge` are on unless sent as false: a gate that is
 *   missing must not strip splits or merges from a standard game.
 * - The objective is a puzzle's or king capture, an old "checkmate" included.
 * - The lab riders (`phaseAnyAngle`, `allowSplitStrength`) are never read: no
 *   online game allows them, so a phase off the quarter turn or a split
 *   strength is refused online by rulesetRefusal.
 *
 * A missing object is the standard game.
 */
export function parseWireRules(rules: unknown): RulesConfig {
  if (typeof rules !== "object" || rules === null) return { ...DEFAULT_RULES };
  const r = rules as Record<string, unknown>;
  return {
    quantumEnabled: r.quantumEnabled === true,
    allowSplit: r.allowSplit !== false,
    allowMerge: r.allowMerge !== false,
    allowPhaseRotation: r.allowPhaseRotation === true,
    objective: currentObjective(r.objective) === "puzzle" ? "puzzle" : "king_capture"
  };
}

/**
 * The three rules an Alchemy League season is allowed to change.
 *
 * The one declaration of the triple: the relay reads a season's or an event's
 * gates as this, the Convex season row stores it, and the client builds a
 * season's variant from it, so a season is described identically everywhere
 * it is read.
 */
export interface VariantGates {
  allowSplit: boolean;
  allowMerge: boolean;
  allowPhaseRotation: boolean;
}

/**
 * Build the variant for a league season from the gates the server reported.
 *
 * There is deliberately no constant for the current season here. Hardcoding
 * one is how a client ends up playing last season's rules and reporting the
 * game as this season's: the season is data, it lives on the season row, and
 * it reaches the client through the active-season query. The league mode
 * preset below carries standard rules until this is applied to it.
 */
export function variantFromSeasonGates(
  variantId: string,
  gates: VariantGates,
  name?: string
): VariantDefinition {
  return {
    id: variantId,
    name: name ?? variantId,
    ruleOverrides: {
      allowSplit: gates.allowSplit,
      allowMerge: gates.allowMerge,
      allowPhaseRotation: gates.allowPhaseRotation
    }
  };
}

/**
 * Universal QC, the premium lab ruleset: the phase dial takes any angle and a
 * split takes any strength. With those two riders the rules are a universal
 * gate set on dual-rail qubits (docs/reports/2026-09-24-universal-qc-proof.html).
 */
export const UNIVERSAL_QC_VARIANT: VariantDefinition = {
  id: "universal_qc",
  name: "Universal QC",
  description: "Any phase angle on any move, any strength on any split or merge.",
  ruleOverrides: {
    allowPhaseRotation: true,
    phaseAnyAngle: true,
    allowSplitStrength: true
  }
};

function cloneModeConfig(config: GameModeConfig): GameModeConfig {
  return {
    ...config,
    players: config.players.map((player) => ({ ...player })) as [PlayerConfig, PlayerConfig],
    rules: { ...config.rules },
    timeControl: config.timeControl ? { ...config.timeControl } : undefined
  };
}

const PRESET_MAP: Record<GameModeId, GameModeConfig> = {
  sandbox: {
    modeId: "sandbox",
    label: "Sandbox",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "human_local" }
    ],
    rules: { ...DEFAULT_RULES },
    matchmaking: "none",
    startingPosition: "classical"
  },
  local: {
    modeId: "local",
    label: "Local Game",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "ai" }
    ],
    rules: { ...DEFAULT_RULES },
    matchmaking: "none",
    startingPosition: "classical",
    // 10+5, the default live clock. qc-core cannot import it; the source is
    // DEFAULT_LIVE_TIME_CONTROL in convex/utils/matchmakingTimeControls.ts.
    timeControl: { initialSeconds: 600, incrementSeconds: 5 }
  },
  vs_ai: {
    modeId: "vs_ai",
    label: "VS AI",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "ai" }
    ],
    rules: { ...DEFAULT_RULES },
    matchmaking: "none",
    startingPosition: "classical",
    // Same 10+5 default as local above.
    timeControl: { initialSeconds: 600, incrementSeconds: 5 }
  },
  ai_vs_ai: {
    modeId: "ai_vs_ai",
    label: "AI vs AI",
    players: [
      { side: "white", control: "ai" },
      { side: "black", control: "ai" }
    ],
    rules: { ...DEFAULT_RULES },
    matchmaking: "none",
    startingPosition: "classical",
    timeControl: { initialSeconds: 300, incrementSeconds: 5 }
  },
  online_ranked: {
    modeId: "online_ranked",
    label: "Online Ranked",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "human_remote" }
    ],
    rules: { ...DEFAULT_RULES },
    matchmaking: "ranked",
    startingPosition: "classical",
    timeControl: { initialSeconds: 600, incrementSeconds: 5 }
  },
  online_unranked: {
    modeId: "online_unranked",
    label: "Online Casual",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "human_remote" }
    ],
    rules: { ...DEFAULT_RULES },
    matchmaking: "casual",
    startingPosition: "classical",
    timeControl: { initialSeconds: 900, incrementSeconds: 3 }
  },
  alchemy_league: {
    modeId: "alchemy_league",
    label: "Alchemy League",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "human_remote" }
    ],
    // Standard rules, and no variantId, until the season's are applied with
    // `variantFromSeasonGates`. The preset cannot name a season's rules: it
    // is compiled into the client, and a client is exactly the thing that
    // goes stale when a new season opens.
    rules: { ...DEFAULT_RULES },
    matchmaking: "ranked",
    startingPosition: "classical",
    timeControl: { initialSeconds: 600, incrementSeconds: 5 }
  },
  tournament: {
    modeId: "tournament",
    label: "Tournament",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "human_remote" }
    ],
    // Standard rules and no variantId until the event's are applied. Same
    // reason as the league preset above: the rules an event is played under
    // live on the tournament row and reach the client through the query, so
    // a client compiled before the event was created still plays it right.
    rules: { ...DEFAULT_RULES },
    // Declared the way the league declares it: an event pairs its entrants
    // and its results move a standing, so the seat is competitive rather
    // than casual. The pairing itself is the tournament's, not the queue's —
    // nothing in the client reads this field to decide how to find a game.
    matchmaking: "ranked",
    startingPosition: "classical",
    timeControl: { initialSeconds: 600, incrementSeconds: 5 }
  },
  puzzle: {
    modeId: "puzzle",
    label: "Puzzle",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "ai" }
    ],
    rules: { ...DEFAULT_RULES, objective: "puzzle" },
    matchmaking: "none",
    startingPosition: "custom"
  },
  tutorial: {
    modeId: "tutorial",
    label: "Tutorial",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "ai" }
    ],
    rules: { ...DEFAULT_RULES, objective: "puzzle" },
    matchmaking: "none",
    startingPosition: "custom"
  },
  spectate: {
    modeId: "spectate",
    label: "Spectate",
    players: [
      { side: "white", control: "human_remote" },
      { side: "black", control: "human_remote" }
    ],
    rules: { ...DEFAULT_RULES },
    matchmaking: "none",
    startingPosition: "classical"
  },
  analysis: {
    modeId: "analysis",
    label: "Analysis",
    players: [
      { side: "white", control: "human_local" },
      { side: "black", control: "human_local" }
    ],
    rules: { ...DEFAULT_RULES },
    matchmaking: "none",
    startingPosition: "custom"
  }
};

/**
 * Whether `modeId` is one of the four live online modes, each of which pairs
 * the local player against a remote human: ranked, unranked, the Alchemy
 * League, and tournament play. Does NOT include `correspondence` — that's
 * not a `GameModeId` at all (it's a separate synthetic strategy-dispatch
 * string used only by `apps/web/src/controllers/modeStrategies`) and
 * `spectate` has nobody on "your" side of the board.
 *
 * This predicate is the single source of truth for that four-mode set.
 * Every call site that used to spell out the union inline must go through
 * this function so a new online mode can't be added without updating every
 * site by hand.
 */
export function isOnlineHumanMode(modeId: GameModeId): boolean {
  return (
    modeId === "online_ranked" ||
    modeId === "online_unranked" ||
    modeId === "alchemy_league" ||
    modeId === "tournament"
  );
}

export function listGameModePresets(): GameModeConfig[] {
  return (Object.keys(PRESET_MAP) as GameModeId[]).map((modeId) => cloneModeConfig(PRESET_MAP[modeId]));
}

export function getGameModePreset(modeId: GameModeId): GameModeConfig {
  return cloneModeConfig(PRESET_MAP[modeId]);
}

export function createGameModeConfig(modeId: GameModeId, overrides: GameModeConfigOverrides = {}): GameModeConfig {
  const base = getGameModePreset(modeId);

  if (overrides.players?.white) {
    base.players[0].control = overrides.players.white;
  }
  if (overrides.players?.black) {
    base.players[1].control = overrides.players.black;
  }
  if (overrides.timeControl) {
    // Built field by field, so a maxSeconds from an older client's payload
    // or a saved game does not ride along.
    base.timeControl = {
      initialSeconds: overrides.timeControl.initialSeconds,
      incrementSeconds: overrides.timeControl.incrementSeconds,
    };
  }
  if (overrides.puzzleId) {
    base.puzzleId = overrides.puzzleId;
  }
  if (overrides.tutorialId) {
    base.tutorialId = overrides.tutorialId;
  }
  if (overrides.variant) {
    base.variantId = overrides.variant.id;
    if (overrides.variant.ruleOverrides) {
      base.rules = { ...base.rules, ...overrides.variant.ruleOverrides };
    }
    if (overrides.variant.startingPosition) {
      base.startingPosition = overrides.variant.startingPosition;
    }
  }

  return base;
}

export function validateGameModeConfig(config: GameModeConfig): string[] {
  const errors: string[] = [];
  const white = config.players.find((player) => player.side === "white");
  const black = config.players.find((player) => player.side === "black");

  if (!white || !black || config.players.length !== 2) {
    errors.push("players must include exactly one white and one black slot.");
  }

  if ((config.rules.allowSplit || config.rules.allowMerge) && !config.rules.quantumEnabled) {
    errors.push("allowSplit/allowMerge require quantumEnabled.");
  }

  if (config.rules.allowPhaseRotation && !config.rules.quantumEnabled) {
    errors.push("allowPhaseRotation requires quantumEnabled.");
  }

  if (config.rules.phaseAnyAngle && !config.rules.allowPhaseRotation) {
    errors.push("phaseAnyAngle requires allowPhaseRotation.");
  }

  if (config.rules.allowSplitStrength && !config.rules.allowSplit && !config.rules.allowMerge) {
    errors.push("allowSplitStrength requires allowSplit or allowMerge.");
  }

  const isOnlineMode = isOnlineHumanMode(config.modeId);

  if (isOnlineMode && config.matchmaking === "none") {
    errors.push("online modes must declare matchmaking.");
  }

  if (isOnlineMode && !config.players.some((player) => player.control === "human_remote")) {
    errors.push("online modes require a remote player slot.");
  }

  if (config.modeId === "vs_ai" && !config.players.some((player) => player.control === "ai")) {
    errors.push("vs_ai mode requires an AI player slot.");
  }

  if (config.modeId === "local" && config.players.some((player) => player.control === "human_remote")) {
    errors.push("local mode cannot include remote players.");
  }

  if (config.modeId === "ai_vs_ai" && !config.players.every((player) => player.control === "ai")) {
    errors.push("ai_vs_ai mode requires both players to be AI.");
  }

  if (config.modeId === "spectate") {
    if (config.matchmaking !== "none") {
      errors.push("spectate mode cannot declare matchmaking.");
    }
    if (config.players.some((player) => player.control !== "human_remote")) {
      errors.push("spectate mode requires remote player slots.");
    }
  }

  if (config.modeId === "analysis" && config.matchmaking !== "none") {
    errors.push("analysis mode cannot declare matchmaking.");
  }

  if (config.modeId === "puzzle" && !config.puzzleId) {
    errors.push("puzzle mode requires puzzleId.");
  }

  if (config.modeId === "tutorial" && !config.tutorialId) {
    errors.push("tutorial mode requires tutorialId.");
  }

  if (
    config.modeId === "online_ranked" ||
    config.modeId === "alchemy_league" ||
    config.modeId === "tournament"
  ) {
    if (!config.timeControl) {
      errors.push(`${config.modeId} requires a time control.`);
    }
  }

  if (config.timeControl) {
    if (config.timeControl.initialSeconds <= 0 || config.timeControl.incrementSeconds < 0) {
      errors.push("time control values must be non-negative and initialSeconds must be positive.");
    }
  }

  if ((config.modeId === "puzzle" || config.modeId === "tutorial") &&
      config.rules.objective !== "puzzle") {
    errors.push("puzzle/tutorial modes must use puzzle objective.");
  }

  return errors;
}

export function assertValidGameModeConfig(config: GameModeConfig): void {
  const errors = validateGameModeConfig(config);
  if (errors.length > 0) {
    throw new Error(`Invalid game mode config: ${errors.join(" ")}`);
  }
}
