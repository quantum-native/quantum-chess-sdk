// The check of a build against the SDK specification's test vectors
// (docs/papers/qc-sdk/reference/qc-sdk-<version>-test-vectors.json, shipped in
// the package's reference folder). The file's README gives its layout and the
// tolerances; a reader who had not seen this code wrote its expected values
// from the specification.
//
// Everything but the statistics goes through a BridgeSession, so the check
// reads the same JSON another language's client would.

import type { QuantumChessQuantumAdapterWasm } from "./quantum";

import { BridgeSession } from "./bridge";
import { OBSERVATION_PLANES, OBSERVATION_SIZE } from "./research/encoding";
import {
  bradleyTerry,
  eloFromGames,
  eloFromPairs,
  eloFromScore,
  fitLuckWeight,
  luckAdjustedElo,
  measurementLuck,
  normalQuantile,
  pairCounts,
  scoreFromElo,
  sprt,
} from "./research/stats";
import { SDK_RELEASE } from "./spec";

/** The format name a test vector file carries. */
export const TEST_VECTORS_FORMAT = "qc-sdk-test-vectors";

interface Named {
  name?: string;
  note?: string;
}

export interface ActionVector extends Named {
  move: string;
  action: number;
  object?: unknown;
  encodeOnly?: boolean;
}

export interface PositionVector extends Named {
  start?: string;
  ruleset?: string;
  state?: unknown;
  /** Plane number to one value for every square, or to a map from square to value (other squares 0). */
  planes?: Record<string, number | Record<string, number>>;
  legal?: number[];
  legalIncludes?: number[];
  legalExcludes?: number[];
  pairs?: unknown[];
}

/** A line of a session: a request and the reply expected to it. */
export interface BridgeLine {
  send: unknown;
  expect: unknown;
}

/**
 * A line of a session that checks an environment's record: the check sends
 * env.record with `record` as its arguments, compares the record's tag pairs
 * with `tags`, expects record.check to pass it, and compares record.read's
 * result with `read`.
 */
export interface BridgeRecordLine {
  record: Record<string, unknown>;
  /** The record's tag pairs, in order, as [tag, value]. */
  tags: [string, string][];
  read: unknown;
}

export interface BridgeVector extends Named {
  lines: (BridgeLine | BridgeRecordLine)[];
}

export interface StatisticsVector extends Named {
  fn: string;
  args: unknown[];
  expect?: unknown;
  refuses?: boolean;
}

export interface TestVectorsFile {
  format: string;
  sdkVersion: string;
  actions?: ActionVector[];
  notActions?: (Named & { action: number })[];
  notEncodable?: (Named & { move: string })[];
  positions?: PositionVector[];
  bridge?: BridgeVector[];
  statistics?: StatisticsVector[];
}

const TEST_VECTOR_KEYS: ReadonlySet<string> = new Set([
  "format", "sdkVersion", "actions", "notActions", "notEncodable", "positions", "bridge", "statistics",
] satisfies (keyof TestVectorsFile)[]);

/** One case that differs: where, and the first value that differs in it. */
export interface TestVectorMismatch {
  section: string;
  /** The case's index in its section, or -1 for the file itself. */
  index: number;
  name?: string;
  field: string;
  expected: unknown;
  actual: unknown;
}

export const PLANE_TOLERANCE = 1e-6;
export const BRIDGE_NUMBER_TOLERANCE = 1e-9;
export const RATING_TOLERANCE = 1e-3;
export const STATISTICS_TOLERANCE = 1e-6;

/** The string a vector writes where any value matches. */
const ANY = "<any>";

interface Difference {
  field: string;
  expected: unknown;
  actual: unknown;
}

interface CompareOptions {
  /** Whether two numbers agree, given the key the value sits under. */
  close: (expected: number, actual: number, key: string) => boolean;
  /** True when the expected object may hold fewer keys than the actual one. */
  subset?: boolean;
}

function asNumber(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (v === "inf") return Number.POSITIVE_INFINITY;
  if (v === "-inf") return Number.NEGATIVE_INFINITY;
  return null;
}

/** The first difference between an expected value and an actual one, or null. */
function difference(expected: unknown, actual: unknown, options: CompareOptions, field = "", key = ""): Difference | null {
  if (expected === ANY) return null;
  const differs: Difference = { field: field || "(value)", expected, actual };
  const en = asNumber(expected);
  if (en !== null) {
    if (typeof actual !== "number") return differs;
    if (!Number.isFinite(en) || !Number.isFinite(actual)) return en === actual ? null : differs;
    // Two integers agree only when they are equal. A tolerance relative to
    // the value would pass a count of 1,000,001 for 1,000,000.
    if (Number.isInteger(en) && Number.isInteger(actual)) return en === actual ? null : differs;
    return options.close(en, actual, key) ? null : differs;
  }
  if (expected === null || typeof expected !== "object") return expected === actual ? null : differs;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return differs;
    for (let i = 0; i < expected.length; i++) {
      const d = difference(expected[i], actual[i], options, `${field}[${i}]`, key);
      if (d) return d;
    }
    return null;
  }
  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return differs;
  const e = expected as Record<string, unknown>;
  const a = actual as Record<string, unknown>;
  if (!options.subset) {
    const extra = Object.keys(a).find((k) => !Object.hasOwn(e, k));
    if (extra !== undefined) return { field: field ? `${field}.${extra}` : extra, expected: undefined, actual: a[extra] };
  }
  for (const k of Object.keys(e)) {
    const at = field ? `${field}.${k}` : k;
    // An own key only: every object answers to "constructor" through its prototype.
    if (!Object.hasOwn(a, k)) return { field: at, expected: e[k], actual: undefined };
    const d = difference(e[k], a[k], options, at, k);
    if (d) return d;
  }
  return null;
}

/** Two angles agree when they are the same direction, so pi and -pi do. */
function sameAngle(a: number, b: number, tolerance: number): boolean {
  const d = Math.abs(a - b) % (2 * Math.PI);
  return Math.min(d, 2 * Math.PI - d) <= tolerance;
}

const BRIDGE_COMPARE: CompareOptions = {
  close: (e, a, key) => (key === "radians" ? sameAngle(e, a, BRIDGE_NUMBER_TOLERANCE) : Math.abs(e - a) <= BRIDGE_NUMBER_TOLERANCE),
};

const STATISTICS_COMPARE: CompareOptions = {
  close: (e, a) => Math.abs(e - a) <= STATISTICS_TOLERANCE * Math.max(1, Math.abs(e)),
  subset: true,
};

const RATING_COMPARE: CompareOptions = { close: (e, a) => Math.abs(e - a) <= RATING_TOLERANCE, subset: true };

type Reply = { ok: boolean; result?: unknown; error?: { code: string } };

/** A reply as it reads after its trip through JSON. */
async function send(session: BridgeSession, request: unknown): Promise<Reply> {
  const line = typeof request === "string" ? request : JSON.stringify(request);
  return JSON.parse(JSON.stringify(await session.reply(line)));
}

function call(session: BridgeSession, op: string, args: Record<string, unknown>): Promise<Reply> {
  return send(session, { id: 0, op, args });
}

/** A record's tag pairs, in order: the lines before its movetext that read as [Tag "value"]. */
export function recordTags(pgn: string): [string, string][] {
  const tags: [string, string][] = [];
  for (const line of pgn.split(/\r?\n/)) {
    const m = /^\[(\w+)\s+"((?:[^"\\]|\\.)*)"\]\s*$/.exec(line.trim());
    if (!m) break;
    tags.push([m[1]!, m[2]!.replace(/\\(.)/g, "$1")]);
  }
  return tags;
}

/** A record line's first difference, or null. */
async function checkRecordLine(session: BridgeSession, line: BridgeRecordLine, field: string): Promise<Difference | null> {
  const written = await call(session, "env.record", line.record);
  if (!written.ok) return { field: `${field}.record`, expected: "a record", actual: written.error };
  const pgn = (written.result as { pgn: string }).pgn;
  const tags = difference(line.tags, recordTags(pgn), BRIDGE_COMPARE, `${field}.tags`);
  if (tags) return tags;
  const checked = await call(session, "record.check", { pgn });
  const d = difference({ ok: true, error: null }, checked.ok ? checked.result : checked.error, BRIDGE_COMPARE, `${field}.check`);
  if (d) return d;
  const read = await call(session, "record.read", { pgn });
  if (!read.ok) return { field: `${field}.read`, expected: line.read, actual: read.error };
  return difference(line.read, read.result, BRIDGE_COMPARE, `${field}.read`);
}

const STATISTICS: Record<string, (...args: never[]) => unknown> = {
  scoreFromElo,
  eloFromScore,
  normalQuantile,
  eloFromGames,
  eloFromPairs,
  pairCounts,
  sprt,
  bradleyTerry,
  measurementLuck,
  fitLuckWeight,
  luckAdjustedElo,
};

/**
 * Check a build against a test vector file. Returns the cases that differ,
 * each with the first value that differs in it. An empty list means the build
 * conforms.
 */
export async function checkTestVectors(
  file: TestVectorsFile,
  newQuantum: () => QuantumChessQuantumAdapterWasm,
): Promise<TestVectorMismatch[]> {
  const out: TestVectorMismatch[] = [];
  if (file.format !== TEST_VECTORS_FORMAT) {
    return [{ section: "file", index: -1, field: "format", expected: TEST_VECTORS_FORMAT, actual: file.format }];
  }
  const version = SDK_RELEASE.split(".").slice(0, 2).join(".");
  if (file.sdkVersion !== version) {
    return [{ section: "file", index: -1, field: "sdkVersion", expected: version, actual: file.sdkVersion }];
  }
  // A section this check doesn't know holds cases it would pass by never
  // running them, a misspelled "bridge" included.
  const unknown = Object.keys(file).filter((k) => !TEST_VECTOR_KEYS.has(k));
  if (unknown.length > 0) {
    return [{ section: "file", index: -1, field: unknown[0]!, expected: "a section this check runs", actual: unknown }];
  }
  const miss = (section: string, index: number, v: Named, d: Difference): void => {
    out.push({ section, index, ...(v.name !== undefined ? { name: v.name } : {}), ...d });
  };
  /** Report a reply that should have been a result, or compare its result. */
  const result = (reply: Reply, field: string): { result: unknown } | Difference => {
    if (!reply.ok) return { field, expected: "a result", actual: reply.error };
    return { result: reply.result };
  };
  const refused = (reply: Reply, field: string, code: string): Difference | null => {
    if (reply.ok) return { field, expected: code, actual: reply.result };
    return reply.error?.code === code ? null : { field, expected: code, actual: reply.error?.code };
  };

  const session = new BridgeSession(newQuantum);

  for (const [i, v] of (file.actions ?? []).entries()) {
    const encoded = result(await call(session, "action.encode", { move: v.move }), "action.encode");
    if (!("result" in encoded)) {
      miss("actions", i, v, encoded);
      continue;
    }
    const d = difference({ action: v.action }, encoded.result, BRIDGE_COMPARE, "action.encode");
    if (d) {
      miss("actions", i, v, d);
      continue;
    }
    if (v.encodeOnly) continue;
    const decoded = result(await call(session, "action.decode", { action: v.action }), "action.decode");
    if (!("result" in decoded)) {
      miss("actions", i, v, decoded);
      continue;
    }
    const dd = difference({ move: v.object }, decoded.result, BRIDGE_COMPARE, "action.decode");
    if (dd) miss("actions", i, v, dd);
  }

  for (const [i, v] of (file.notActions ?? []).entries()) {
    const d = refused(await call(session, "action.decode", { action: v.action }), "action.decode", "bad_move");
    if (d) miss("notActions", i, v, d);
  }

  for (const [i, v] of (file.notEncodable ?? []).entries()) {
    const d = refused(await call(session, "action.encode", { move: v.move }), "action.encode", "bad_move");
    if (d) miss("notEncodable", i, v, d);
  }

  for (const [i, v] of (file.positions ?? []).entries()) {
    const d = await checkPosition(session, v, result);
    if (d) miss("positions", i, v, d);
  }

  for (const [i, v] of (file.bridge ?? []).entries()) {
    const own = new BridgeSession(newQuantum);
    for (const [n, line] of v.lines.entries()) {
      if ("record" in line) {
        const d = await checkRecordLine(own, line, `lines[${n}]`);
        if (d) {
          miss("bridge", i, v, d);
          break;
        }
        continue;
      }
      // The bridge skips a blank line, so the reply to one is no reply.
      const blank = typeof line.send === "string" && line.send.trim() === "";
      const d = difference(line.expect, blank ? null : await send(own, line.send), BRIDGE_COMPARE, `lines[${n}]`);
      if (d) {
        miss("bridge", i, v, d);
        break;
      }
    }
    own.dispose();
  }
  session.dispose();

  for (const [i, v] of (file.statistics ?? []).entries()) {
    const d = checkStatistic(v);
    if (d) miss("statistics", i, v, d);
  }

  return out;
}

async function checkPosition(
  session: BridgeSession,
  v: PositionVector,
  result: (reply: Reply, field: string) => { result: unknown } | Difference,
): Promise<Difference | null> {
  const made = result(
    await call(session, "env.new", { ...(v.start !== undefined ? { start: v.start } : {}), ...(v.ruleset !== undefined ? { ruleset: v.ruleset } : {}) }),
    "env.new",
  );
  if (!("result" in made)) return made;
  const env = (made.result as { env: number }).env;
  try {
    if (v.state !== undefined) {
      const r = result(await call(session, "env.state", { env }), "state");
      if (!("result" in r)) return r;
      const d = difference(v.state, r.result, BRIDGE_COMPARE, "state");
      if (d) return d;
    }
    if (v.planes !== undefined) {
      const r = result(await call(session, "env.observe", { env }), "planes");
      if (!("result" in r)) return r;
      const bytes = Buffer.from((r.result as { planes: string }).planes, "base64");
      if (bytes.length !== 4 * OBSERVATION_SIZE) return { field: "planes", expected: `${4 * OBSERVATION_SIZE} bytes`, actual: `${bytes.length} bytes` };
      for (const [planeKey, want] of Object.entries(v.planes)) {
        const plane = Number(planeKey);
        if (!Number.isInteger(plane) || plane < 0 || plane >= OBSERVATION_PLANES) return { field: `planes.${planeKey}`, expected: "a plane number", actual: planeKey };
        if (typeof want !== "number") {
          // A square the loop below never reads would be an expectation nobody checks.
          const stray = Object.keys(want).find((k) => !/^(?:[0-9]|[1-5][0-9]|6[0-3])$/.test(k));
          if (stray !== undefined) return { field: `planes.${plane}[${stray}]`, expected: "a square from 0 to 63", actual: stray };
        }
        for (let s = 0; s < 64; s++) {
          const expected = typeof want === "number" ? want : (want[String(s)] ?? 0);
          const actual = bytes.readFloatLE(4 * (64 * plane + s));
          if (!(Math.abs(expected - actual) <= PLANE_TOLERANCE)) return { field: `planes.${plane}[${s}]`, expected, actual };
        }
      }
    }
    if (v.legal !== undefined || v.legalIncludes !== undefined || v.legalExcludes !== undefined) {
      const r = result(await call(session, "env.legal", { env }), "legal");
      if (!("result" in r)) return r;
      const actions = (r.result as { actions: number[] }).actions;
      if (v.legal !== undefined) {
        const d = difference(v.legal, actions, BRIDGE_COMPARE, "legal");
        if (d) return d;
      }
      const held = new Set(actions);
      for (const a of v.legalIncludes ?? []) if (!held.has(a)) return { field: "legalIncludes", expected: a, actual: "not in the list" };
      for (const a of v.legalExcludes ?? []) if (held.has(a)) return { field: "legalExcludes", expected: `no ${a}`, actual: a };
    }
    if (v.pairs !== undefined) {
      const r = result(await call(session, "env.pairs", { env }), "pairs");
      if (!("result" in r)) return r;
      const d = difference(v.pairs, (r.result as { pairs: unknown[] }).pairs, BRIDGE_COMPARE, "pairs");
      if (d) return d;
    }
    return null;
  } finally {
    await call(session, "env.close", { env });
  }
}

function checkStatistic(v: StatisticsVector): Difference | null {
  const fn = STATISTICS[v.fn];
  if (!fn) return { field: "fn", expected: "a function of the statistics", actual: v.fn };
  let actual: unknown;
  try {
    actual = (fn as (...args: unknown[]) => unknown)(...v.args);
  } catch (e) {
    return v.refuses ? null : { field: v.fn, expected: v.expect, actual: `refused: ${(e as Error).message}` };
  }
  if (actual instanceof Map) actual = Object.fromEntries(actual);
  if (v.refuses) return { field: v.fn, expected: "a refusal", actual };
  return difference(v.expect, actual, v.fn === "bradleyTerry" ? RATING_COMPARE : STATISTICS_COMPARE, v.fn);
}
