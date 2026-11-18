// The SDK as a line protocol on stdin and stdout, for programs in other
// languages: the Python package starts `node` on this file and drives
// QCEnv through it. One JSON request per line, one JSON reply per line, in
// order:
//
//   -> {"id": 1, "op": "env.new", "args": {"ruleset": "split merge"}}
//   <- {"id": 1, "ok": true, "result": {"env": 1}}
//   <- {"id": 2, "ok": false, "error": {"code": "unknown_env", "message": "env 9 does not exist"}}
//
// Ops: hello, env.new, env.reset, env.state, env.legal, env.observe,
// env.chance, env.step, env.undo, env.clone, env.pairs, env.record,
// env.close, action.encode, action.decode, record.read. A
// move is an action index or a move string ("e2-e4", "g1^f3h3").
// Observations travel as base64 of OBSERVATION_SIZE little-endian float32s.
// Nothing else is written to stdout; diagnostics go to stderr.
//
// The bridge is the engine boundary: the program on the other end gets
// moves, odds and observations, never the engine itself.

import { createInterface } from "node:readline";

import {
  gameDataToPositionString,
  parseMoveString,
  positionToString,
  promotionInMoversCase,
  rulesetTagValue,
  type EndingMeasurement,
} from "./core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";

import { moveStringToChoice } from "./move-choice";
import {
  ACTION_COUNT,
  OBSERVATION_LABELS,
  OBSERVATION_PLANES,
  OBSERVATION_SIZE,
  decodeAction,
  encodeAction,
} from "./research/encoding";
import { QCEnv, readRecord, type QCStepResult } from "./research/env";
import { QCRefusalError } from "./refusal";
import { DEFAULT_RULES, rulesForRuleset } from "./rules-presets";
import { BRIDGE_PROTOCOL, SDK_SPEC } from "./spec";
import type { QCForcedOutcome, QCMoveChoice, QCRefusal } from "./types";

export { BRIDGE_PROTOCOL };

/**
 * Why a request failed, as the error reply's `code`.
 *
 *   bad_request   the line is not a JSON object, or a field is missing or of the wrong type
 *   unknown_op    the op is not one of the protocol's
 *   unknown_env   no open environment has that handle
 *   bad_ruleset   the ruleset is not one the record format names
 *   bad_start     the start position doesn't read, or its moves don't replay
 *   bad_move      a move string that doesn't read as a move or that ends in an
 *                 outcome mark, a move the action index can't spell, or an
 *                 index that is no move
 *   game_over, illegal_move, no_measurement, impossible_outcome, size_limit
 *                 the environment refused the move (QCRefusal)
 *   internal      the bridge itself failed; the environment may be unusable
 */
export type BridgeErrorCode =
  | "bad_request"
  | "unknown_op"
  | "unknown_env"
  | "bad_ruleset"
  | "bad_move"
  | QCRefusal
  | "internal";

/** A request the bridge answers with an error reply. Nothing changed. */
export class BridgeRequestError extends Error {
  override readonly name = "BridgeRequestError";
  constructor(readonly code: BridgeErrorCode, message: string) {
    super(message);
  }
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
  private readonly envs = new Map<number, QCEnv>();
  private nextEnv = 1;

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
        throw new BridgeRequestError("bad_request", "the line is not JSON");
      }
      if (typeof req !== "object" || req === null || Array.isArray(req)) {
        throw new BridgeRequestError("bad_request", "a request is a JSON object");
      }
      const { id: reqId, op, args } = req as { id?: unknown; op?: unknown; args?: unknown };
      id = reqId ?? null;
      if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
        throw new BridgeRequestError("bad_request", "args must be an object");
      }
      return { id, ok: true, result: this.handle(str(op, "op"), (args ?? {}) as Args) ?? null };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const code: BridgeErrorCode = e instanceof BridgeRequestError || e instanceof QCRefusalError ? e.code : "internal";
      return { id, ok: false, error: { code, message: protocolMessage(message) } };
    }
  }

  /** One op's result. A request the bridge refuses throws a BridgeRequestError or the environment's QCRefusalError. */
  handle(op: string, args: Args): unknown {
    switch (op) {
      case "hello":
        return {
          protocol: BRIDGE_PROTOCOL,
          spec: SDK_SPEC,
          observation: { planes: OBSERVATION_PLANES, size: OBSERVATION_SIZE, labels: OBSERVATION_LABELS },
          action: { count: ACTION_COUNT },
        };
      case "env.new": {
        const maxPly = args.maxPly === undefined || args.maxPly === null ? undefined : int(args.maxPly, "maxPly");
        if (maxPly !== undefined && maxPly < 1) throw new BridgeRequestError("bad_request", "maxPly must be 1 or more");
        const env = new QCEnv({
          quantumFactory: this.quantumFactory,
          ruleset: rulesetOf(args.ruleset),
          ...(args.start !== undefined && args.start !== null ? { start: str(args.start, "start") } : {}),
          ...(maxPly !== undefined ? { maxPly } : {}),
        });
        return { env: this.add(env) };
      }
      case "env.reset": {
        const env = this.env(args);
        env.reset(args.start === undefined || args.start === null ? undefined : str(args.start, "start"));
        return this.state(env);
      }
      case "env.state":
        return this.state(this.env(args));
      case "env.legal":
        return { actions: Array.from(this.env(args).legalActions()) };
      case "env.observe":
        return { planes: littleEndianFloat32(this.env(args).observe()).toString("base64") };
      case "env.chance": {
        const env = this.env(args);
        const move = moveOf(args.move);
        spellsTheBoardsMove(env, args.move);
        return env.chance(move);
      }
      case "env.step": {
        const env = this.env(args);
        const outcome = args.outcome === undefined || args.outcome === null ? undefined : outcomeOf(args.outcome);
        const ending = args.ending === undefined || args.ending === null ? undefined : endingOf(args.ending);
        const move = moveOf(args.move);
        spellsTheBoardsMove(env, args.move);
        return stepResult(env.step(move, { ...(outcome ? { outcome } : {}), ...(ending ? { ending } : {}) }));
      }
      case "env.undo":
        return { undone: this.env(args).undo() };
      case "env.clone":
        return { env: this.add(this.env(args).clone()) };
      case "env.pairs":
        return { pairs: this.env(args).view.pairs };
      case "env.record": {
        const env = this.env(args);
        for (const what of ["white", "black", "event"]) {
          const v = args[what];
          if (typeof v === "string" && /[\r\n]/.test(v)) throw new BridgeRequestError("bad_request", `${what} must not hold a line break`);
        }
        return {
          pgn: env.record(
            {
              ...(args.white !== undefined && args.white !== null ? { white: str(args.white, "white") } : {}),
              ...(args.black !== undefined && args.black !== null ? { black: str(args.black, "black") } : {}),
            },
            args.event !== undefined && args.event !== null ? { headers: { Event: str(args.event, "event") } } : {},
          ),
        };
      }
      case "env.close": {
        const id = int(args.env, "env");
        const env = this.env(args);
        // The handle goes first: if the release throws, no handle is left naming a released environment.
        this.envs.delete(id);
        env.dispose();
        return { closed: true };
      }
      case "action.encode": {
        // An index that is a move encodes to itself.
        const move = moveOf(args.move);
        try {
          return { action: encodeAction(typeof move === "number" ? decodeAction(move) : move) };
        } catch (e) {
          throw new BridgeRequestError("bad_move", e instanceof Error ? e.message : String(e));
        }
      }
      case "action.decode": {
        const action = int(args.action, "action");
        try {
          return { move: decodeAction(action) };
        } catch (e) {
          throw new BridgeRequestError("bad_move", e instanceof Error ? e.message : String(e));
        }
      }
      case "record.read": {
        const read = readRecord(str(args.pgn, "pgn"), { quantumFactory: this.quantumFactory });
        // Each move as a step writes it, read off a copy that plays the record.
        let copy: QCEnv | null = null;
        try {
          copy = read.env.clone();
          return {
            start: positionToString(read.env.position()),
            ruleset: read.env.view.ruleset,
            moves: read.moves.map((m, i) => {
              const last = i === read.moves.length - 1;
              const step = copy!.step(m.choice, {
                ...(m.outcome ? { outcome: m.outcome } : {}),
                ...(last && read.ending ? { ending: read.ending } : {}),
              });
              return { move: step.move.moveString.replace(/\.m[01]/, ""), action: m.action, outcome: m.outcome ?? null };
            }),
            ending: read.ending,
          };
        } finally {
          copy?.dispose();
          read.env.dispose();
        }
      }
      default:
        throw new BridgeRequestError("unknown_op", `unknown op ${op}`);
    }
  }

  dispose(): void {
    for (const env of this.envs.values()) env.dispose();
    this.envs.clear();
  }

  private add(env: QCEnv): number {
    const id = this.nextEnv++;
    this.envs.set(id, env);
    return id;
  }

  private env(args: Args): QCEnv {
    const id = int(args.env, "env");
    const env = this.envs.get(id);
    if (!env) throw new BridgeRequestError("unknown_env", `env ${id} does not exist`);
    return env;
  }

  private state(env: QCEnv) {
    return {
      pliesPlayed: env.pliesPlayed,
      sideToMove: env.sideToMove,
      done: env.done,
      result: env.result,
      reason: env.reason,
      position: gameDataToPositionString(env.gameData as Parameters<typeof gameDataToPositionString>[0]),
    };
  }
}

/**
 * A failure's message as the protocol states it: the environment and the
 * record reader write theirs for a TypeScript caller, with the name of the
 * function that failed in front and calls like reset() in the text. A bridge
 * client has ops, not functions, so those come off.
 */
function protocolMessage(message: string): string {
  return message
    .replace(/\b(?:QCEnv|QCEngine|readRecord|encodeAction|decodeAction|encodeObservation)(?:\.\w+)?: /g, "")
    .replace("reset() or undo() first", "env.reset or env.undo first");
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string") throw new BridgeRequestError("bad_request", `${what} must be a string`);
  return v;
}

function int(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v)) throw new BridgeRequestError("bad_request", `${what} must be an integer`);
  return v;
}

/** A ruleset as a record's QCRuleset tag names it: the switches that are on, "split merge phase share" in that order. */
function rulesetOf(v: unknown): string {
  if (v === undefined || v === null) return rulesetTagValue(DEFAULT_RULES);
  const name = str(v, "ruleset");
  if (!rulesForRuleset(name)) {
    throw new BridgeRequestError("bad_ruleset", `ruleset "${name}" is not one the record format names (switches split, merge, phase, share, in that order)`);
  }
  return name;
}

/** A move from an action index or a move string. A string that ends in an outcome mark is no move here: the outcome is step's argument. */
function moveOf(v: unknown): QCMoveChoice | number {
  if (typeof v === "number") return int(v, "move");
  const choice = moveStringToChoice(str(v, "move"));
  if (!choice) throw new BridgeRequestError("bad_move", `move "${String(v)}" does not read as a move`);
  if (parseMoveString(String(v))?.doesMeasurement) {
    throw new BridgeRequestError("bad_move", `move "${String(v)}" ends in an outcome; the outcome is the outcome argument of env.step`);
  }
  return choice;
}

/**
 * A move string given to an environment spells the move the board makes, as a
 * record's move does: a piece letter, x, w or ep the position contradicts
 * names no legal move there. The squares alone would play, so the string is
 * read on the board before they do. A finished game is left to the
 * environment, which refuses with game_over first.
 */
function spellsTheBoardsMove(env: QCEnv, v: unknown): void {
  if (typeof v !== "string" || env.done) return;
  const gameData = env.gameData;
  if (!parseMoveString(promotionInMoversCase(gameData, v), gameData)) {
    throw new QCRefusalError("illegal_move", `move "${v}" is not a legal move: its piece letter, x, w, ep or promotion disagrees with the position`);
  }
}

/** An ending measurement as env.step's `ending` gives it: a list of {square, outcome}, outcome 0 or 1. */
function endingOf(v: unknown): EndingMeasurement[] {
  if (!Array.isArray(v)) throw new BridgeRequestError("bad_request", "ending must be a list of {square, outcome}");
  return v.map((m: unknown) => {
    if (typeof m !== "object" || m === null || Array.isArray(m)) throw new BridgeRequestError("bad_request", "ending must be a list of {square, outcome}");
    const { square, outcome } = m as { square?: unknown; outcome?: unknown };
    const sq = int(square, "an ending's square");
    if (sq < 0 || sq > 63) throw new BridgeRequestError("bad_request", "an ending's square is a number from 0 to 63");
    const o = int(outcome, "an ending's outcome");
    if (o !== 0 && o !== 1) throw new BridgeRequestError("bad_request", "an ending's outcome is 0 or 1");
    return { square: sq, outcome: o };
  });
}

function outcomeOf(v: unknown): QCForcedOutcome {
  if (v === "m0" || v === "m1") return v;
  throw new BridgeRequestError("bad_request", `outcome must be "m1" (passes) or "m0" (fails)`);
}

function stepResult(r: QCStepResult) {
  return {
    move: r.move.moveString,
    wasMeasurement: r.move.wasMeasurement,
    measurementPassed: r.move.measurementPassed ?? null,
    measurementPassProbability: r.move.measurementPassProbability ?? null,
    terminated: r.terminated,
    truncated: r.truncated,
    result: r.result,
    reason: r.reason,
    reward: r.reward,
    endingMeasurement: r.endingMeasurement ?? null,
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
export function littleEndianFloat32(xs: Float32Array): Buffer {
  const out = Buffer.alloc(xs.length * 4);
  for (let i = 0; i < xs.length; i++) out.writeFloatLE(xs[i], i * 4);
  return out;
}
