/**
 * A player's rating against the reference bot, measured as the rating
 * paper's "Measuring and reporting a result" says: the 50 shipped openings,
 * each played once with the player White and once Black; a new depth-2 bot
 * for every game; 300 plies of
 * play after the opening; aborted matches counted and left out; and the
 * paired estimate of eloFromMatches over the rest.
 *
 *   const rating = await rateAgainstReferenceBot(myBot);
 *   console.log(rating.paired, rating.aborted);
 *
 * A full rating plays 100 games against a depth-2 search, which takes hours
 * for a bot that searches too. `openings` plays the first few openings
 * instead, for a quick trial; its report says `standard: false`, and it is
 * not a rating to publish.
 */

import { readFileSync } from "node:fs";

import { CLASSICAL_START_FEN, positionPly, type QChessPosition } from "./core";

import { playMatch, type PlayedMatch } from "./game-runner";
import { RATING_DEPTH, REFERENCE_BOT_BUILD, REFERENCE_BOT_POLICY, createReferenceBot } from "./reference-bot";
import { eloConfidence, eloFromMatches, type EloOptions, type MatchElo } from "./research/stats";
import { SDK_SPEC, type SdkSpec } from "./spec";
import type { QCPlayer } from "./types";

/** Plies of play after the opening before a match stops with no result, which counts as a draw. */
const PLIES_AFTER_OPENING = 300;

interface OpeningsFile {
  seed: number;
  plies: number;
  openings: { id: number; moves: string[] }[];
}

/** The openings the package ships, in its reference folder. */
function readOpenings(): OpeningsFile {
  return JSON.parse(readFileSync(new URL("../reference/reference-bot-openings.json", import.meta.url), "utf8")) as OpeningsFile;
}

/** One match of a rating. */
export interface RatingMatch extends PlayedMatch {
  /** The opening's id in the openings file. */
  opening: number;
  /** The player's side. */
  playerColor: "white" | "black";
}

/** What a published result reports besides the counts, the estimate and the aborted matches. */
export interface RatingReport {
  /**
   * True when the run is the paper's procedure: every shipped opening, from
   * both seats. A run on fewer openings is a trial, not a rating to publish.
   */
  standard: boolean;
  /** The SDK release, the rules, PGN, observation, action and bridge versions, and the engine's hash. */
  spec: SdkSpec;
  /** The reference bot's build. */
  botBuild: string;
  /** The reference bot's search depth: 2. */
  botDepth: number;
  /**
   * How the reference bot turns a search into a move, whole, as a strength
   * run records it: a rating under one policy can't pass for one under
   * another.
   */
  botPolicy: typeof REFERENCE_BOT_POLICY;
  /** The openings: the shipped file, how many of them were played (from the first) and how many plies each one is. */
  openings: { file: "reference/reference-bot-openings.json"; count: number; plies: number };
  /** The ply limit, from the starting FEN: the opening's plies plus 300. */
  maxPly: number;
  /** Matches the ply limit stopped, which count as draws. */
  plyLimited: number;
  /**
   * Matches the reference bot lost by failing, with the reason
   * "player_exception" and the bot as the fault player, which count as the
   * player's wins.
   */
  botFailures: number;
}

export interface ReferenceBotRating extends MatchElo {
  /**
   * Matches that ended with the reason "abort", left out of the counts and
   * the estimate. When every match aborts, the counts are zero and `paired`
   * is null.
   */
  aborted: number;
  /** Every match, aborted ones included, in the order played: each opening with the player White, then Black. */
  matches: RatingMatch[];
  report: RatingReport;
}

export interface RatingOptions extends EloOptions {
  /**
   * Play only the first this many of the shipped openings, from both seats,
   * for a quick trial: a whole number from 1 to the number shipped (50).
   * Default all of them. Fewer makes the report's `standard` false.
   */
  openings?: number;
  /** Called after each match, with how many have been played and how many there are. */
  onMatch?: (match: RatingMatch, played: number, total: number) => void;
}

/**
 * Rate a player against the reference bot at depth 2. The player plays two
 * matches per opening (100 for the shipped 50), one at a time, and must not
 * be named as the bot is. A bot that runs in another language plays through
 * an HttpPlayerAdapter.
 */
export async function rateAgainstReferenceBot(player: QCPlayer, options: RatingOptions = {}): Promise<ReferenceBotRating> {
  // Every option is checked before the first game, so a bad one costs no play.
  const confidence = eloConfidence(options, "rateAgainstReferenceBot");
  const file = readOpenings();
  const count = options.openings ?? file.openings.length;
  if (!Number.isInteger(count) || count < 1 || count > file.openings.length) {
    throw new RangeError(`rateAgainstReferenceBot: openings must be a whole number from 1 to ${file.openings.length}, not ${count}`);
  }
  if (options.onMatch !== undefined && typeof options.onMatch !== "function") {
    throw new TypeError("rateAgainstReferenceBot: onMatch must be a function");
  }
  // Each match's record names the player in its White or Black tag, one line.
  if (typeof player.name !== "string" || /[\r\n]/.test(player.name)) {
    throw new RangeError(`rateAgainstReferenceBot: the player's name must be a string with no line break, not ${JSON.stringify(player.name)}`);
  }
  const openings = file.openings.slice(0, count);
  const matches: RatingMatch[] = [];
  const total = 2 * openings.length;
  let maxPly = 0;
  for (const opening of openings) {
    const start: QChessPosition = { startingFen: CLASSICAL_START_FEN, history: opening.moves };
    maxPly = positionPly(start) + PLIES_AFTER_OPENING;
    for (const playerColor of ["white", "black"] as const) {
      const round = matches.length + 1;
      const bot = createReferenceBot({ depth: RATING_DEPTH });
      if (bot.name === player.name) {
        bot.dispose();
        throw new RangeError(`rateAgainstReferenceBot: the player is named "${player.name}", as the reference bot is`);
      }
      try {
        const [white, black] = playerColor === "white" ? [player, bot] : [bot, player];
        const played = await playMatch(white, black, {
          start,
          maxPly,
          record: { headers: { Event: `rating against ${bot.name}`, Round: String(round) } },
        });
        const match: RatingMatch = { ...played, opening: opening.id, playerColor };
        matches.push(match);
        options.onMatch?.(match, matches.length, total);
      } finally {
        bot.dispose();
      }
    }
  }
  const rated = matches.filter((m) => m.reason !== "abort");
  // With every match aborted there is nothing to score: no counts, no estimate.
  const elo: MatchElo = rated.length === 0
    ? { counts: { wins: 0, draws: 0, losses: 0 }, paired: null }
    : eloFromMatches(rated, player.name, { confidence });
  return {
    ...elo,
    aborted: matches.length - rated.length,
    matches,
    report: {
      standard: count === file.openings.length,
      spec: SDK_SPEC,
      botBuild: REFERENCE_BOT_BUILD.build,
      botDepth: RATING_DEPTH,
      botPolicy: { ...REFERENCE_BOT_POLICY },
      openings: { file: "reference/reference-bot-openings.json", count, plies: file.plies },
      maxPly,
      plyLimited: matches.filter((m) => m.reason === "max_ply").length,
      botFailures: matches.filter(
        (m) => m.reason === "player_exception" && m.diagnostics?.faultPlayer === (m.playerColor === "white" ? "black" : "white"),
      ).length,
    },
  };
}
