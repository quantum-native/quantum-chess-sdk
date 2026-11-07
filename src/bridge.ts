// The SDK as a line protocol on stdin and stdout, for programs in other
// languages: the Python package starts `node` on this file and drives
// QCEnv through it. One JSON request per line, one JSON reply per line, in
// order:
//
//   -> {"id": 1, "op": "env.new", "args": {"ruleset": "split merge"}}
//   <- {"id": 1, "ok": true, "result": {"env": 1}}
//   <- {"id": 2, "ok": false, "error": "env 9 does not exist"}
//
// Ops: hello, env.new, env.reset, env.state, env.legal, env.observe,
// env.chance, env.step, env.undo, env.clone, env.pairs, env.record,
// env.close, action.encode, action.decode, record.check. A move is an action
// index or a move string ("e2-e4", "g1^f3h3"). Observations travel as
// base64 of OBSERVATION_SIZE little-endian float32s. Nothing else is
// written to stdout; diagnostics go to stderr.
//
// The bridge is the engine boundary: the program on the other end gets
// moves, odds and observations, never the engine itself.

import { createInterface } from "node:readline";

import {
  gameDataToPositionString,
  parsePgn,
  parseRulesetTag,
  rulesFromRulesetSwitches,
  rulesetTagValue,
  type RulesConfig,
} from "./core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "./quantum";

import { moveStringToChoice } from "./move-choice";
import { checkGameRecord } from "./record-check";
import {
  ACTION_COUNT,
  ACTION_VERSION,
  OBSERVATION_LABELS,
  OBSERVATION_PLANES,
  OBSERVATION_SIZE,
  OBSERVATION_VERSION,
  decodeAction,
  encodeAction,
} from "./research/encoding";
import { QCEnv, type QCStepResult } from "./research/env";
import { DEFAULT_RULES } from "./rules-presets";
import { SDK_SPEC } from "./spec";
import type { QCForcedOutcome, QCMoveChoice } from "./types";

/** Version of this line protocol. A change that breaks a client is a new version. */
export const BRIDGE_PROTOCOL = 1;

type Args = Record<string, unknown>;

/** The bridge's state and its ops, apart from the stream, so a test can drive it directly. */
export class BridgeSession {
  private readonly envs = new Map<number, QCEnv>();
  private nextEnv = 1;

  constructor(private readonly quantumFactory: () => QuantumChessQuantumAdapterWasm) {}

  handle(op: string, args: Args): unknown {
    switch (op) {
      case "hello":
        return {
          protocol: BRIDGE_PROTOCOL,
          spec: SDK_SPEC,
          observation: { version: OBSERVATION_VERSION, planes: OBSERVATION_PLANES, size: OBSERVATION_SIZE, labels: OBSERVATION_LABELS },
          action: { version: ACTION_VERSION, count: ACTION_COUNT },
          defaultRuleset: rulesetTagValue(DEFAULT_RULES),
        };
      case "env.new": {
        const env = new QCEnv({
          quantumFactory: this.quantumFactory,
          rules: rulesOf(args.ruleset),
          ...(args.start !== undefined ? { start: str(args.start, "start") } : {}),
          ...(args.maxPly !== undefined ? { maxPly: int(args.maxPly, "maxPly") } : {}),
        });
        return { env: this.add(env) };
      }
      case "env.reset":
        this.env(args).reset(args.start === undefined ? undefined : str(args.start, "start"));
        return this.state(this.env(args));
      case "env.state":
        return this.state(this.env(args));
      case "env.legal":
        return { actions: Array.from(this.env(args).legalActions()) };
      case "env.observe":
        return { planes: littleEndianFloat32(this.env(args).observe()).toString("base64") };
      case "env.chance":
        return this.env(args).chance(moveOf(args.move));
      case "env.step": {
        const outcome = args.outcome === undefined || args.outcome === null ? undefined : outcomeOf(args.outcome);
        return stepResult(this.env(args).step(moveOf(args.move), outcome ? { outcome } : {}));
      }
      case "env.undo":
        return { undone: this.env(args).undo() };
      case "env.clone":
        return { env: this.add(this.env(args).clone()) };
      case "env.pairs":
        return { pairs: this.env(args).view.pairs };
      case "env.record":
        return {
          pgn: this.env(args).record({
            ...(args.white !== undefined ? { white: str(args.white, "white") } : {}),
            ...(args.black !== undefined ? { black: str(args.black, "black") } : {}),
          }),
        };
      case "env.close": {
        const id = int(args.env, "env");
        this.envs.get(id)?.dispose();
        return { closed: this.envs.delete(id) };
      }
      case "action.encode":
        return { action: encodeAction(moveOf(args.move) as QCMoveChoice) };
      case "action.decode":
        return { move: decodeAction(int(args.action, "action")) };
      case "record.check": {
        const game = parsePgn(str(args.pgn, "pgn"));
        if (!game) return { ok: false, error: "not a PGN record" };
        const quantum = this.quantumFactory();
        try {
          checkGameRecord(game, quantum);
          return { ok: true };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        } finally {
          quantum.dispose();
        }
      }
      default:
        throw new Error(`unknown op ${op}`);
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
    if (!env) throw new Error(`env ${id} does not exist`);
    return env;
  }

  private state(env: QCEnv) {
    return {
      ply: env.ply,
      sideToMove: env.sideToMove,
      done: env.done,
      result: env.result,
      reason: env.reason,
      position: gameDataToPositionString(env.gameData as Parameters<typeof gameDataToPositionString>[0]),
    };
  }
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string") throw new Error(`${what} must be a string`);
  return v;
}

function int(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v)) throw new Error(`${what} must be an integer`);
  return v;
}

/** A ruleset as the rules paper names it: the switches that are on, "split merge phase share" in that order. */
function rulesOf(v: unknown): RulesConfig {
  if (v === undefined || v === null) return DEFAULT_RULES;
  const sw = parseRulesetTag(str(v, "ruleset"));
  if (!sw) throw new Error(`ruleset "${String(v)}" is not one the rules name (switches split, merge, phase, share, in that order)`);
  return { ...DEFAULT_RULES, ...rulesFromRulesetSwitches(sw) };
}

function moveOf(v: unknown): QCMoveChoice | number {
  if (typeof v === "number") return int(v, "move");
  const choice = moveStringToChoice(str(v, "move"));
  if (!choice) throw new Error(`move "${String(v)}" does not read as a move`);
  return choice;
}

function outcomeOf(v: unknown): QCForcedOutcome {
  if (v === "m0" || v === "m1") return v;
  throw new Error(`outcome must be "m1" (passes) or "m0" (fails)`);
}

function stepResult(r: QCStepResult) {
  return {
    move: r.move.moveString,
    measured: r.measured,
    passed: r.passed ?? null,
    passProbability: r.passProbability ?? null,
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
  const mod = await loadQCGameModule();
  const session = new BridgeSession(() => new QuantumChessQuantumAdapterWasm(mod));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    let id: unknown = null;
    let reply: unknown;
    try {
      const req = JSON.parse(line) as { id?: unknown; op?: unknown; args?: Args };
      id = req.id ?? null;
      reply = { id, ok: true, result: session.handle(str(req.op, "op"), req.args ?? {}) ?? null };
    } catch (e) {
      reply = { id, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
  session.dispose();
}

/** The floats as little-endian float32 bytes, the protocol's order on any host. */
export function littleEndianFloat32(xs: Float32Array): Buffer {
  const out = Buffer.alloc(xs.length * 4);
  for (let i = 0; i < xs.length; i++) out.writeFloatLE(xs[i], i * 4);
  return out;
}
