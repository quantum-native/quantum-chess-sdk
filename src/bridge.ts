// The SDK as a line protocol on stdin and stdout, for programs in other
// languages: the Python package starts `node` on this file and drives
// explorers (QCExplorer) through it. One JSON request per line, one JSON
// reply per line, in order:
//
//   -> {"id": 1, "op": "explorer.new", "args": {"ruleset": "split merge"}}
//   <- {"id": 1, "ok": true, "result": {"explorer": 1}}
//   -> {"id": 2, "op": "explorer.state", "args": {"explorer": 9}}
//   <- {"id": 2, "ok": false, "error": {"code": "bad_request", "message": "explorer 9 does not exist"}}
//
// Ops: hello, explorer.new, explorer.state, explorer.legal,
// explorer.observe, explorer.chance, explorer.apply, explorer.undo,
// explorer.fork, explorer.pairs, explorer.record, explorer.close,
// action.encode, action.decode, record.read. A move is an action index or
// a move string ("e2-e4", "g1^f3h3").
// Observations travel as base64 of OBSERVATION_SIZE little-endian float32s.
// Nothing else is written to stdout; diagnostics go to stderr.
//
// The bridge is the engine boundary: the program on the other end gets
// moves, odds and observations, never the engine itself.

import { createInterface } from "node:readline";

import {
  gameDataToPositionString,
  positionToString,
  type EndingMeasurement,
} from "./core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";

import { readMoveText } from "./move-choice";
import {
  ACTION_COUNT,
  OBSERVATION_LABELS,
  OBSERVATION_PLANES,
  OBSERVATION_SIZE,
  decodeAction,
  encodeAction,
} from "./research/encoding";
import { isSimulatorMemoryFailure } from "./engine";
import { QCRefusalError } from "./refusal";
import { DEFAULT_RULES, rulesForRuleset } from "./rules-presets";
import { createExplorerAt, readRecordOn } from "./stack-explorer";
import { BRIDGE_PROTOCOL, SDK_SPEC } from "./spec";
import type { RulesConfig } from "./core";
import type { QCApplyOptions, QCExplorer, QCExplorerEnding, QCExplorerResult, QCForcedOutcome, QCRefusal } from "./types";

export { BRIDGE_PROTOCOL };

/**
 * Why a request failed, as the error reply's `code`.
 *
 *   bad_request   the request is wrong: the line is not a JSON object, a field
 *                 is missing or of the wrong type or out of range, the op is
 *                 not one of the protocol's, no open explorer has the handle,
 *                 the ruleset is not one the record format names, or a move
 *                 doesn't read, ends in an outcome mark, or can't be spelt
 *                 as an action index; the message says which
 *   bad_start     the start position doesn't read, or its moves don't replay
 *   game_over, illegal_move, no_measurement, impossible_outcome, size_limit
 *                 the explorer refused the move (QCRefusal)
 *   internal      the bridge itself failed; the explorer may be unusable
 */
export type BridgeErrorCode = "bad_request" | QCRefusal | "internal";

/** A request the bridge answers with bad_request. Nothing changed. */
class BadRequest extends Error {
  override readonly name = "BadRequest";
}

/**
 * Whether a throw is the caller's fault: a BadRequest, or a RangeError the
 * SDK throws for an argument out of range (a ply limit, ending numbers, a
 * line break in a tag, an action index). A RangeError from the simulator
 * running out of memory, or from the JavaScript engine itself, is the
 * bridge's own failure.
 */
function isBadRequest(e: unknown): boolean {
  if (e instanceof BadRequest) return true;
  return e instanceof RangeError && !isSimulatorMemoryFailure(e) && !/call stack/i.test(e.message);
}

export interface BridgeReply {
  /** The request's id, or null when the line had none or didn't read. */
  id: unknown;
  ok: boolean;
  result?: unknown;
  error?: { code: BridgeErrorCode; message: string };
}

type Args = Record<string, unknown>;

/** The bridge's state and its ops, apart from the stream, so a test can drive it directly. */
export class BridgeSession {
  private readonly explorers = new Map<number, QCExplorer>();
  private nextExplorer = 1;

  constructor(private readonly quantumFactory: () => QuantumChessQuantumAdapterWasm) {}

  /** A session on the SDK's engine. */
  static async create(): Promise<BridgeSession> {
    const mod = await loadQCGameModule();
    return new BridgeSession(() => new QuantumChessQuantumAdapterWasm(mod));
  }

  /** The reply to one request line. Never throws: a failure is an error reply. */
  reply(line: string): BridgeReply {
    let id: unknown = null;
    try {
      let req: unknown;
      try {
        req = JSON.parse(line);
      } catch {
        throw new BadRequest("the line is not JSON");
      }
      if (typeof req !== "object" || req === null || Array.isArray(req)) {
        throw new BadRequest("a request is a JSON object");
      }
      const { id: reqId, op, args } = req as { id?: unknown; op?: unknown; args?: unknown };
      id = reqId ?? null;
      if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
        throw new BadRequest("args must be an object");
      }
      return { id, ok: true, result: this.handle(str(op, "op"), (args ?? {}) as Args) ?? null };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const code: BridgeErrorCode = e instanceof QCRefusalError ? e.code : isBadRequest(e) ? "bad_request" : "internal";
      return { id, ok: false, error: { code, message: protocolMessage(message) } };
    }
  }

  /** One op's result. A request the bridge refuses throws a BadRequest, a caller's RangeError or a QCRefusalError. */
  handle(op: string, args: Args): unknown {
    switch (op) {
      case "hello":
        return {
          protocol: BRIDGE_PROTOCOL,
          spec: SDK_SPEC,
          observation: { planes: OBSERVATION_PLANES, size: OBSERVATION_SIZE, labels: OBSERVATION_LABELS },
          action: { count: ACTION_COUNT },
        };
      case "explorer.new": {
        const maxPly = args.maxPly === undefined || args.maxPly === null ? undefined : int(args.maxPly, "maxPly");
        const rules = rulesOf(args.ruleset);
        const start = args.start === undefined || args.start === null ? undefined : str(args.start, "start");
        return { explorer: this.add(createExplorerAt(start, rules, this.quantumFactory, maxPly)) };
      }
      case "explorer.state": {
        const explorer = this.explorer(args);
        const view = explorer.view;
        return {
          ply: explorer.ply,
          sideToMove: view.sideToMove,
          ending: endingReply(explorer.ending),
          truncated: explorer.truncated,
          position: gameDataToPositionString(view.gameData as Parameters<typeof gameDataToPositionString>[0]),
        };
      }
      case "explorer.legal":
        return { actions: Array.from(this.explorer(args).legalActions()) };
      case "explorer.observe":
        return { planes: littleEndianFloat32(this.explorer(args).observe()).toString("base64") };
      case "explorer.chance": {
        const explorer = this.explorer(args);
        return { measurementPassProbability: explorer.chance(moveOf(args.move)) ?? null };
      }
      case "explorer.apply": {
        const explorer = this.explorer(args);
        const outcome = args.outcome === undefined || args.outcome === null ? undefined : outcomeOf(args.outcome);
        const measure = args.endingMeasurement === undefined || args.endingMeasurement === null ? undefined : endingMeasurementArg(args.endingMeasurement);
        const move = moveOf(args.move);
        const options: QCApplyOptions = { ...(outcome ? { outcome } : {}), ...(measure ? { endingMeasurement: measure } : {}) };
        // Ending numbers out of range, or fewer than the ending's squares,
        // throw a RangeError and nothing is played.
        return applyReply(explorer, explorer.apply(move, options), args.move);
      }
      case "explorer.undo":
        return { undone: this.explorer(args).undo() };
      case "explorer.fork":
        return { explorer: this.add(this.explorer(args).fork()) };
      case "explorer.pairs":
        return { pairs: this.explorer(args).pairs() };
      case "explorer.record": {
        const explorer = this.explorer(args);
        // A line break in a name or the event throws the record's RangeError.
        return {
          pgn: explorer.record(
            {
              ...(args.white !== undefined && args.white !== null ? { white: str(args.white, "white") } : {}),
              ...(args.black !== undefined && args.black !== null ? { black: str(args.black, "black") } : {}),
            },
            args.event !== undefined && args.event !== null ? { headers: { Event: str(args.event, "event") } } : {},
          ),
        };
      }
      case "explorer.close": {
        const id = int(args.explorer, "explorer");
        const explorer = this.explorer(args);
        // The handle goes first: if the release throws, no handle is left naming a released explorer.
        this.explorers.delete(id);
        explorer.dispose();
        return { closed: true };
      }
      case "action.encode": {
        // An index that is a move encodes to itself.
        const move = moveOf(args.move);
        try {
          return { action: encodeAction(typeof move === "number" ? decodeAction(move) : readMoveText(move)) };
        } catch (e) {
          throw new BadRequest(e instanceof Error ? e.message : String(e));
        }
      }
      case "action.decode": {
        const action = int(args.action, "action");
        try {
          return { move: decodeAction(action) };
        } catch (e) {
          throw new BadRequest(e instanceof Error ? e.message : String(e));
        }
      }
      case "record.read": {
        const read = readRecordOn(str(args.pgn, "pgn"), this.quantumFactory);
        // Each move as apply writes it, read off the explorer as it plays the record.
        try {
          const start = read.explorer.view;
          const startPosition = positionToString(start.gameData.position);
          const moves = read.moves.map((m, i) => {
            const last = i === read.moves.length - 1;
            const played = read.explorer.apply(m.choice, {
              ...(m.outcome ? { outcome: m.outcome } : {}),
              ...(last && read.endingMeasurement ? { endingMeasurement: read.endingMeasurement } : {}),
            });
            // A valid record plays: its check replayed it.
            if (!played.success) throw new Error(`record.read: the record's move ${i + 1} was refused (${played.refusal})`);
            return { move: played.moveString!.replace(/\.m[01]/, ""), action: m.action, outcome: m.outcome ?? null };
          });
          return { start: startPosition, ruleset: start.ruleset, moves, endingMeasurement: read.endingMeasurement };
        } finally {
          read.explorer.dispose();
        }
      }
      default:
        throw new BadRequest(`unknown op ${op}`);
    }
  }

  dispose(): void {
    for (const explorer of this.explorers.values()) explorer.dispose();
    this.explorers.clear();
  }

  private add(explorer: QCExplorer): number {
    const id = this.nextExplorer++;
    this.explorers.set(id, explorer);
    return id;
  }

  private explorer(args: Args): QCExplorer {
    const id = int(args.explorer, "explorer");
    const explorer = this.explorers.get(id);
    if (!explorer) throw new BadRequest(`explorer ${id} does not exist`);
    return explorer;
  }
}

/**
 * A failure's message as the protocol states it: the engine and the
 * encoders write theirs for a TypeScript caller, with the name of the
 * function that failed in front. A bridge client has ops, not functions,
 * so that comes off.
 */
function protocolMessage(message: string): string {
  return message.replace(/\b(?:QCEngine|readRecord|createPositionExplorer|encodeAction|decodeAction|encodeObservation)(?:\.\w+)?: /g, "");
}

/** The error message for a refusal the explorer returned for `move` (the request's move argument). */
function refusalMessage(refusal: NonNullable<QCExplorerResult["refusal"]>, move: unknown): string {
  const named = typeof move === "number" ? `action ${move}` : `move "${String(move)}"`;
  switch (refusal) {
    case "game_over": return "the game is over; explorer.undo first, or open a new explorer";
    case "illegal_move": return `${named} is not a legal move`;
    case "no_measurement": return `${named} doesn't measure, or doesn't end the game by measurement, so no outcome can be given for it`;
    case "impossible_outcome": return `the outcome given for ${named} cannot happen`;
    case "size_limit": return `the engine's move size limit refuses ${named}`;
  }
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string") throw new BadRequest(`${what} must be a string`);
  return v;
}

function int(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v)) throw new BadRequest(`${what} must be an integer`);
  return v;
}

/** The rules of a ruleset as a record's QCRuleset tag names it: the switches that are on, "split merge phase share" in that order. */
function rulesOf(v: unknown): RulesConfig {
  if (v === undefined || v === null) return DEFAULT_RULES;
  const name = str(v, "ruleset");
  const rules = rulesForRuleset(name);
  if (!rules) throw new BadRequest(`ruleset "${name}" is not one the record format names (switches split, merge, phase, share, in that order)`);
  return rules;
}

/**
 * A move argument: an action index or a move string. The explorer reads a
 * string on its board; one that doesn't read, or ends in an outcome mark,
 * throws a RangeError there, which is a bad request.
 */
function moveOf(v: unknown): number | string {
  return typeof v === "number" ? int(v, "move") : str(v, "move");
}

const ENDING_MEASUREMENT_FORMS = `endingMeasurement must be "random", {"numbers": [...]} or a list of {square, outcome}`;

/**
 * explorer.apply's `endingMeasurement`: "random"; {"numbers": [...]}, a list
 * of numbers that draw the ending (the explorer checks their range and count
 * when the move ends the game by measurement, and ignores them otherwise);
 * or the ending's outcomes as a list of {square, outcome}, outcome 0 or 1.
 */
function endingMeasurementArg(v: unknown): NonNullable<QCApplyOptions["endingMeasurement"]> {
  if (v === "random") return v;
  if (typeof v === "object" && v !== null && !Array.isArray(v) && "numbers" in v) {
    const { numbers } = v as { numbers: unknown };
    if (!Array.isArray(numbers) || numbers.some((n) => typeof n !== "number")) {
      throw new BadRequest("endingMeasurement's numbers must be a list of numbers");
    }
    return { numbers };
  }
  if (!Array.isArray(v)) throw new BadRequest(ENDING_MEASUREMENT_FORMS);
  return v.map((m: unknown): EndingMeasurement => {
    if (typeof m !== "object" || m === null || Array.isArray(m)) throw new BadRequest(ENDING_MEASUREMENT_FORMS);
    const { square, outcome } = m as { square?: unknown; outcome?: unknown };
    const sq = int(square, "an ending's square");
    if (sq < 0 || sq > 63) throw new BadRequest("an ending's square is a number from 0 to 63");
    const o = int(outcome, "an ending's outcome");
    if (o !== 0 && o !== 1) throw new BadRequest("an ending's outcome is 0 or 1");
    return { square: sq, outcome: o };
  });
}

function outcomeOf(v: unknown): QCForcedOutcome {
  if (v === "m0" || v === "m1") return v;
  throw new BadRequest(`outcome must be "m1" (passes) or "m0" (fails)`);
}

/** An ending as the protocol sends it: its reason, its odds, and its result, null until it is decided. */
function endingReply(ending: QCExplorerEnding | null) {
  return ending ? { reason: ending.reason, odds: ending.odds, result: ending.result ?? null } : null;
}

/** explorer.apply's reply, or its refusal as an error. */
function applyReply(explorer: QCExplorer, r: QCExplorerResult, move: unknown) {
  if (!r.success) throw new QCRefusalError(r.refusal!, refusalMessage(r.refusal!, move));
  const drawn = r.ending?.result !== undefined && (r.ending.reason === "fifty_move" || r.ending.reason === "repetition");
  return {
    move: r.moveString!,
    wasMeasurement: r.wasMeasurement,
    measurementPassed: r.measurementPassed ?? null,
    measurementPassProbability: r.measurementPassProbability ?? null,
    ending: endingReply(r.ending ?? null),
    truncated: explorer.truncated,
    endingMeasurement: drawn ? [...(explorer.view.gameData.position.endingMeasurement ?? [])] : null,
  };
}

/** Serve the protocol on this process's stdin and stdout until stdin closes. */
export async function serveBridge(): Promise<void> {
  const session = await BridgeSession.create();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // One request at a time: the loop takes the next line once this one's reply is written.
  for await (const line of lines) {
    if (line.trim() === "") continue;
    process.stdout.write(JSON.stringify(session.reply(line)) + "\n");
  }
  session.dispose();
}

/** The floats as little-endian float32 bytes, the protocol's order on any host. */
function littleEndianFloat32(xs: Float32Array): Buffer {
  const out = Buffer.alloc(xs.length * 4);
  for (let i = 0; i < xs.length; i++) out.writeFloatLE(xs[i], i * 4);
  return out;
}
