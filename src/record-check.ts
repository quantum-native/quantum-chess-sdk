/**
 * record-check.ts — Whether a PGN game record is valid (Quantum Chess PGN
 * 1.0, Movetext): the checks a record gets before the game opens it.
 *
 * A record that names rules 1.0 or later is replayed on its own engine,
 * with turn order on and under its QCRuleset, so every move is checked
 * where it was played and nothing follows the ending. Then the ending the
 * rules give is compared with the record: a game the fifty-move or
 * repetition rule ended by measuring squares must carry the outcomes in
 * QCEnding, and the Result tag must be the result the rules give.
 *
 * A record that does not name a rules version predates them, and is opened
 * as before: its moves replay as recorded, under the opening mode's rules.
 */

import {
  detectKingCapture,
  EndingMeasurementMismatchError,
  EndingOutcomeImpossibleError,
  isSuperposed,
  PGN_FORMAT_TAG,
  QC_RULES_VERSION,
  parsePgn,
  pgnFormatReadable,
  pgnPosition,
  pgnRuleset,
  pgnRulesVersion,
  replayChecksLegality,
  rulesFromRulesetSwitches,
  rulesVersionNotice,
  type PgnGame,
  type PgnResult
} from "./core";
import type { QuantumChessAdapter } from "./quantum";
import { QCEngine, ReplayRefusedError } from "./engine";

/** A game record the rules say is not a record of a game, and why. */
export class RecordRefusedError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "RecordRefusedError";
  }
}

const RESULT_OF: Record<"white_win" | "black_win" | "draw", PgnResult> = {
  white_win: "1-0",
  black_win: "0-1",
  draw: "1/2-1/2"
};

/** "Move 3... e7-e5" or "Setup move b1^a3c3", for a refused move. */
function moveLabel(error: ReplayRefusedError): string {
  if (error.kind === "setup") return `Setup move ${error.moveString}`;
  const number = Math.floor(error.ply / 2) + 1;
  return `Move ${number}${error.ply % 2 === 0 ? "." : "..."} ${error.moveString}`;
}

/** What a replay's refusal says to the player. */
function replayRefusal(error: unknown): string {
  if (error instanceof ReplayRefusedError) return `${moveLabel(error)}: ${error.reason}`;
  if (error instanceof EndingMeasurementMismatchError) {
    return "Its QCEnding doesn't measure the squares in superposition where the game ended";
  }
  if (error instanceof EndingOutcomeImpossibleError) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^QCEngine: /, "");
}

/**
 * Check a parsed record. Throws RecordRefusedError, with the reason, when a
 * record that names its rules version is not valid. `quantum` is a fresh
 * adapter the check may use up; the caller disposes of it.
 */
export function checkGameRecord(game: PgnGame, quantum: QuantumChessAdapter): void {
  const position = pgnPosition(game);
  if (!position) throw new RecordRefusedError("It doesn't read as a game record");
  if (!pgnFormatReadable(game)) {
    throw new RecordRefusedError("It is written in a newer record format than this version of Quantum Chess reads");
  }
  const rulesVersion = pgnRulesVersion(game);
  // A record in the format always names its rules; only a record from before
  // the format may leave them out and open as recorded.
  // A record in the format has every tag the format marks "always"
  // (Quantum Chess PGN 1.0, Validity): Variant, QCFormat, QCRules and
  // QCRuleset.
  if (game.headers[PGN_FORMAT_TAG] !== undefined) {
    if (rulesVersion === null) throw new RecordRefusedError("It doesn't say which rules it was played under (no QCRules tag)");
    if (game.headers.Variant === undefined) throw new RecordRefusedError("It doesn't say it is a Quantum Chess game (no Variant tag)");
    if (pgnRuleset(game) === undefined) throw new RecordRefusedError("It doesn't say what its game mode allowed (no QCRuleset tag)");
  }
  if (!replayChecksLegality(rulesVersion ?? undefined)) return;

  const switches = pgnRuleset(game);
  if (switches === undefined) throw new RecordRefusedError("It doesn't say what its game mode allowed (no QCRuleset tag)");
  if (switches === null) throw new RecordRefusedError("Its QCRuleset tag doesn't read");

  const engine = new QCEngine(quantum, rulesFromRulesetSwitches(switches));
  try {
    engine.initializeFromPosition(position);
  } catch (error) {
    throw new RecordRefusedError(replayRefusal(error));
  }

  // The replay reads the moves alone, so the movetext's layout is checked
  // after it: a refused move is the clearer reason when both apply.
  if (game.movetextProblem !== null) throw new RecordRefusedError(game.movetextProblem);
  const result = game.headers.Result;
  if (game.termination !== result) {
    throw new RecordRefusedError(`Its movetext ends ${game.termination}, and its Result tag says ${result}`);
  }
  const rulesResult = endingResult(engine, position.endingMeasurement !== undefined);
  if (rulesResult !== null && result !== RESULT_OF[rulesResult]) {
    throw new RecordRefusedError(`The rules end this game ${RESULT_OF[rulesResult]}, and its Result tag says ${result}`);
  }
}

/**
 * The result the rules give where the replay stopped, or null when the
 * game goes on there. Throws when the fifty-move or repetition rule ended
 * it by measuring squares and the record has no QCEnding.
 */
function endingResult(engine: QCEngine, measured: boolean): "white_win" | "black_win" | "draw" | null {
  const gameData = engine.getGameData();
  if (measured) return detectKingCapture(gameData) ?? "draw";
  const ending = engine.gameEndingAfterMove(engine.getMoveHistory().at(-1)?.capturedPiece ?? ".");
  if (ending === null) return null;
  if (ending.kind === "over") return ending.result;
  if (gameData.board.probabilities.some(isSuperposed)) {
    const rule = ending.rule === "fifty_move" ? "fifty-move" : "repetition";
    throw new RecordRefusedError(`The ${rule} rule ends this game by measuring the board, and the record has no QCEnding`);
  }
  // Nothing in superposition: the ending measures no square, and the kings
  // on the board decide.
  return detectKingCapture(gameData) ?? "draw";
}

/**
 * Why a PGN text isn't a valid record of the format, or null when it is one:
 * the bridge's record.check, and the check QCEnv.fromRecord makes before it
 * reads a record. On top of checkGameRecord, a record must carry QCFormat,
 * say its Variant is Quantum, and name a rules version this SDK checks
 * (first number 1). `quantum` is a fresh adapter the check may use up; the
 * caller disposes of it.
 */
export function recordProblem(pgn: string, quantum: QuantumChessAdapter): string | null {
  const game = parsePgn(pgn);
  if (!game) return "not a PGN record";
  // The format marks QCFormat "always" (Quantum Chess PGN, Sec. 2).
  // checkGameRecord opens a record without it as recorded, unchecked, for
  // the app's games from before the format. A valid record of the format
  // isn't one of those.
  if (game.headers[PGN_FORMAT_TAG] === undefined) {
    return "It doesn't say which record format it is written in (no QCFormat tag)";
  }
  // The format gives Variant one value.
  if (game.headers.Variant !== undefined && game.headers.Variant !== "Quantum") {
    return `Its Variant tag says ${game.headers.Variant}, and a Quantum Chess record says Quantum`;
  }
  // The replay runs under the rules this SDK implements. A record of another
  // rules version (the first number counts, as the rules number their
  // versions) could replay here and still not be valid under its own rules,
  // or the other way round, so it isn't judged.
  const recordedRules = pgnRulesVersion(game);
  if (recordedRules !== null && rulesVersionNotice(recordedRules) !== null) {
    return `It was played under rules ${recordedRules}, and this SDK checks a record under rules ${QC_RULES_VERSION}`;
  }
  try {
    checkGameRecord(game, quantum);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
