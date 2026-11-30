/**
 * The objects the main entry hands out carry only the members their public
 * types declare. The engine and the match runner build the game's own
 * (AppEngineView, AppMoveRecord, AppGameDiagnostics), whose extra members
 * stay on the game's path; each function here copies one public type's
 * members out of one, and doesn't compile when that type gains a member
 * its list lacks.
 */
import type { QCEngineView, QCGameDiagnostics, QCGameResult, QCMatchEvent, QCMoveRecord } from "./types";

/** `members` when it names every member of T, each once; otherwise a type error naming the missing ones. */
type EveryMember<T, M extends readonly (keyof T)[]> = [Exclude<keyof T, M[number]>] extends [never] ? M : { missing: Exclude<keyof T, M[number]> };

function membersOf<T>() {
  return <const M extends readonly (keyof T)[]>(members: M & EveryMember<T, M>): M => members;
}

/** A copy of `from` with only `members`, those it has set. */
function copyOf<T>(from: T, members: readonly (keyof T)[]): T {
  const copy: Partial<T> = {};
  for (const key of members) {
    if (from[key] !== undefined) copy[key] = from[key];
  }
  return copy as T;
}

const RECORD_MEMBERS = membersOf<QCMoveRecord>()([
  "moveString",
  "ply",
  "wasMeasurement",
  "measurementPassed",
  "measurementPassProbability",
  "meta",
]);

const VIEW_MEMBERS = membersOf<QCEngineView>()([
  "gameData",
  "sideToMove",
  "legalMoves",
  "moveHistory",
  "ruleset",
  "refusedMoves",
]);

const DIAGNOSTICS_MEMBERS = membersOf<QCGameDiagnostics>()([
  "faultPlayer",
  "failureClass",
  "errorMessage",
]);

/**
 * A move's record with QCMoveRecord's members only. The engine's records
 * are AppMoveRecords, whose own members (the piece taken, the mover's
 * superposition, a slide through a superposed piece) are the game's.
 */
export function publicRecord(record: QCMoveRecord): QCMoveRecord {
  return copyOf(record, RECORD_MEMBERS);
}

/**
 * A view with QCEngineView's members only. The engine's views are
 * AppEngineViews, whose rules the game's own players read; their records
 * are public ones already.
 */
export function publicView(view: QCEngineView): QCEngineView {
  return copyOf(view, VIEW_MEMBERS);
}

/** A result's diagnostics with QCGameDiagnostics's members only: no stack, attempted move or error count. */
export function publicDiagnostics(diagnostics: QCGameDiagnostics): QCGameDiagnostics {
  return copyOf(diagnostics, DIAGNOSTICS_MEMBERS);
}

/** A game's result with its records and diagnostics public ones. */
export function publicResult<R extends QCGameResult>(result: R): R {
  const { diagnostics, ...rest } = result;
  return {
    ...rest,
    moveHistory: result.moveHistory.map(publicRecord),
    ...(diagnostics ? { diagnostics: publicDiagnostics(diagnostics) } : {}),
  } as R;
}

/** A match event with its records and result public ones. */
export function publicEvent(event: QCMatchEvent): QCMatchEvent {
  if (event.type === "move") return { ...event, moveRecord: publicRecord(event.moveRecord) };
  if (event.type === "game_over") return { ...event, result: publicResult(event.result) };
  return event;
}
