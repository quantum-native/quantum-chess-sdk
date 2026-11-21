// What the explorer's operations cost, as the SDK specification's section
// "Costs" reports them: apply then undo (the engine drawing the outcome, and
// the outcome given), chance, legalActions, observe, a fork, the explorer a
// match builds for a player, a 60-ply rollout and its 60 undos, a whole game
// of random moves, and the WebAssembly heap they hold.
//
// From the SDK's folder (packages/qc-sdk in the monorepo, the repository's
// root in the public SDK repository):
//
//   npx tsx research/explorer-costs.ts [--quick] [--only explorer,copy,rollout,episode,heap] [--seed 1]
//
// is one run. It prints one JSON object on stdout: the revision, the load
// average and, per measurement, the median, min and max of its rounds.
// Progress goes to stderr.
//
//   npx tsx research/explorer-costs.ts --runs 4 [--label name] [--sdk <dir>] [--quick] [--only ...] [--seed 1]
//
// runs the first form --runs times, each run a fresh Node process, and
// summarises: per measurement, the median over the runs of each run's
// median, with their min and max. It writes the runs and the summary to
// research/explorer-costs/results/<label>.json and the summary to <label>.txt.
// --sdk runs the copy of this script in another SDK folder instead, so two
// trees can be measured with one command each.
//
// A real run needs an idle machine. Other jobs running beside it, a test
// suite or a bot ladder, change the figures more than most regressions do.
// Check `uptime` first: each run records its 1-minute load average, and the
// summary lists them. --quick is a smoke run with few rounds and few moves,
// some 6 s; its figures say only that every measurement runs. A full run is
// estimated from its parts' costs at one to two minutes, most of it at ply
// 159; it has not been timed on an idle machine yet.
//
// The positions are the start of a recorded game of random moves
// (explorer-costs/long-game.json) and its positions at plies 80 and 159,
// reached by replaying its moves with their recorded outcomes. The move
// timings use a seeded sample of each position's legal moves: all of them at
// the start and at ply 80, 24 at ply 159, where a move takes some 25 to 90 ms.
//
// The quantum module is loaded with WebAssembly.instantiate wrapped, so its
// memory, malloc and free are in reach and heap growth can be refused:
// `heapBytes` is the memory's size, its high-water mark, and `usedBytes` is
// that less the free space malloc can hand out without growing it, found by
// allocating blocks from 128 MiB down to 1 KiB with growth refused. The heap
// measurements run in fresh processes of their own, so the high-water mark
// is theirs.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { QC_RULES_VERSION, type QChessPosition } from "../src/core";
import { QuantumChessQuantumAdapterWasm, loadQCGameModule } from "../src/quantum";

import { QCEngine } from "../src/engine";
import { createPositionExplorer, moveStringToChoice } from "../src/index";
import { rulesForRuleset } from "../src/rules-presets";
import { createLazyStackExplorer, createStackExplorer, type QuantumAdapterFactory } from "../src/stack-explorer";
import type { QCExplorer, QCForcedOutcome, QCMoveChoice } from "../src/types";

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}
const has = (name: string) => argv.includes(`--${name}`);

const SCRIPT = fileURLToPath(import.meta.url);
const HERE = dirname(SCRIPT);
const SDK = realpathSync(resolve(HERE, ".."));
const QUICK = has("quick");
const MODE = flag("mode") ?? "main";
const GROUPS = ["explorer", "copy", "rollout", "episode", "heap"];
const ONLY = flag("only")?.split(",") ?? null;
for (const g of ONLY ?? []) if (!GROUPS.includes(g)) throw new Error(`explorer-costs: --only takes ${GROUPS.join(", ")}, not ${g}`);
const SEED = Number(flag("seed") ?? "1");

const log = (...a: unknown[]) => console.error("[explorer-costs]", ...a);

function revision(dir: string): string {
  const head = spawnSync("git", ["-C", dir, "rev-parse", "--short=8", "HEAD"], { encoding: "utf8" });
  if (head.status !== 0) return "unknown";
  const dirty = spawnSync("git", ["-C", dir, "status", "--porcelain", "--", "src"], { encoding: "utf8" }).stdout.trim();
  return head.stdout.trim() + (dirty ? "+dirty" : "");
}

// ---------------------------------------------------------------------------
// Several runs, each in a fresh process, and their summary
// ---------------------------------------------------------------------------

interface Stat { unit: string; median: number; min: number; max: number; n: number; [k: string]: unknown }
interface RunOutput { sdk: string; rev: string; loadAverage: number[]; results: Record<string, Stat> }

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
}

/**
 * A measured SDK folder as the results name it: relative to this package,
 * "." for the package itself, so a committed result names no one's disk.
 */
function shownSdk(dir: string): string {
  return relative(SDK, dir) || ".";
}

function runSeveral(runs: number): void {
  const target = realpathSync(resolve(flag("sdk") ?? SDK));
  const shown = shownSdk(target);
  const script = join(target, "research", "explorer-costs.ts");
  const pass: string[] = [];
  if (QUICK) pass.push("--quick");
  for (const name of ["only", "seed"]) {
    const v = flag(name);
    if (v !== undefined) pass.push(`--${name}`, v);
  }
  const outputs: RunOutput[] = [];
  for (let i = 0; i < runs; i++) {
    log(`run ${i + 1}/${runs}: ${script}`);
    const started = Date.now();
    const r = spawnSync(process.execPath, [...process.execArgv, script, ...pass], {
      cwd: target,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 1 << 26,
    });
    if (r.status !== 0) throw new Error(`explorer-costs: run ${i + 1} failed (status ${r.status})`);
    outputs.push({ ...(JSON.parse(r.stdout.trim().split("\n").at(-1)!) as RunOutput), sdk: shown });
    log(`run ${i + 1} took ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }

  // Fields that must be the same in every run: the lines and games played.
  const IDENTITY = ["lineHash", "plies", "ops"];
  const names = [...new Set(outputs.flatMap((o) => Object.keys(o.results)))];
  const summary = names.map((name) => {
    const got = outputs.map((o) => o.results[name]).filter((s): s is Stat => s !== undefined);
    const medians = got.map((s) => s.median);
    const differs = IDENTITY.filter((k) => got.some((s) => s[k] !== undefined) && new Set(got.map((s) => JSON.stringify(s[k]))).size > 1);
    return {
      name,
      unit: got[0]!.unit,
      median: median(medians),
      min: Math.min(...medians),
      max: Math.max(...medians),
      runs: medians.length,
      rounds: got[0]!.n,
      ...(differs.length ? { differs } : {}),
    };
  });

  const fmt = (v: number, unit: string) => {
    if (unit === "bytes") return `${(v / 2 ** 20).toFixed(2)}M`;
    if (Math.abs(v) >= 100) return v.toFixed(0);
    if (Math.abs(v) >= 1) return v.toFixed(2);
    return v.toPrecision(3);
  };
  const header = ["measurement", "unit", "median [min..max] of the runs' medians", ""];
  const lines = summary.map((r) => [
    r.name,
    r.unit === "bytes" ? "MiB" : r.unit,
    `${fmt(r.median, r.unit)} [${fmt(r.min, r.unit)}..${fmt(r.max, r.unit)}]`,
    r.differs ? `DIFFERS: ${r.differs.join(", ")}` : "",
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i]!.length)));
  const table = [header, ...lines].map((l) => l.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
  const rev = outputs[0]!.rev;
  const text = [
    `Explorer costs: ${runs} run(s)${pass.length ? ` (${pass.join(" ")})` : ""}`,
    `SDK: ${shown === "." ? "this package" : shown} (rev ${rev}), Node ${process.version}`,
    `1-minute load average at the end of each run, in order: ${outputs.map((o) => o.loadAverage[0]!.toFixed(1)).join(" ")}`,
    "",
    table,
    "",
    "DIFFERS marks a measurement whose line, game or move count was not the same in every run, so its runs don't compare.",
    "",
  ].join("\n");

  const label = flag("label") ?? `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}-${rev}`;
  const dir = join(HERE, "explorer-costs", "results");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${label}.json`), JSON.stringify({ label, sdk: shown, runs, pass, summary, outputs }, null, 1) + "\n");
  writeFileSync(join(dir, `${label}.txt`), text);
  process.stdout.write(text);
  log(`wrote ${join(dir, `${label}.json`)} and ${label}.txt`);
}

const RUNS = flag("runs");
if (RUNS !== undefined) {
  const runs = Number(RUNS);
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`explorer-costs: --runs takes a whole number of 1 or more, not ${RUNS}`);
  runSeveral(runs);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// The quantum module, with its heap in reach
// ---------------------------------------------------------------------------

interface HeapExports { memory: WebAssembly.Memory; malloc: (n: number) => number; free: (p: number) => void }
let wasm: HeapExports | null = null;
let refuseGrowth = false;
let simsMade = 0;

const instantiate = WebAssembly.instantiate;
WebAssembly.instantiate = (async (source: BufferSource | WebAssembly.Module, imports?: WebAssembly.Imports) => {
  const env = imports?.env as Record<string, unknown> | undefined;
  const grow = env?.emscripten_resize_heap;
  if (env && typeof grow === "function") env.emscripten_resize_heap = (n: number) => (refuseGrowth ? 0 : (grow as (n: number) => number)(n));
  const made = source instanceof WebAssembly.Module ? await instantiate(source, imports) : await instantiate(source, imports);
  const instance = made instanceof WebAssembly.Instance ? made : made.instance;
  const ex = instance.exports as Partial<HeapExports>;
  if (ex.memory && ex.malloc && ex.free) wasm = { memory: ex.memory, malloc: ex.malloc, free: ex.free };
  return made;
}) as typeof WebAssembly.instantiate;
const mod = await loadQCGameModule();
WebAssembly.instantiate = instantiate;
if (!wasm) throw new Error("explorer-costs: the quantum module's memory, malloc and free were not captured");
{
  const Made = mod.QCGame;
  mod.QCGame = function QCGameCounted() {
    simsMade++;
    return new Made();
  } as unknown as typeof Made;
}
const factory: QuantumAdapterFactory = () => new QuantumChessQuantumAdapterWasm(mod);

// The SDK's own loadQCGameModule() calls must get this module, or the heap
// figures read a module nobody plays on.
{
  const before = simsMade;
  new QuantumChessQuantumAdapterWasm(await loadQCGameModule()).dispose();
  if (simsMade !== before + 1) throw new Error("explorer-costs: the SDK's quantum module is not the one measured");
}

interface HeapRead { heapBytes: number; usedBytes: number }
function heap(): HeapRead {
  const { memory, malloc, free } = wasm!;
  const heapBytes = memory.buffer.byteLength;
  const held: number[] = [];
  let freeBytes = 0;
  refuseGrowth = true;
  try {
    let size = 1 << 27;
    while (size >= 1024 && held.length < 200_000) {
      const p = malloc(size);
      if (p) {
        held.push(p);
        freeBytes += size;
      } else {
        size >>= 1;
      }
    }
  } finally {
    for (const p of held) free(p);
    refuseGrowth = false;
  }
  return { heapBytes, usedBytes: heapBytes - freeBytes };
}

// ---------------------------------------------------------------------------
// Positions: the long game's start, ply 80 and ply 159, as start + history
// ---------------------------------------------------------------------------

const RULES = rulesForRuleset("split merge")!;
const toChoice = (s: string): QCMoveChoice => {
  const c = moveStringToChoice(s);
  if (!c) throw new Error(`explorer-costs: cannot read move ${s}`);
  return c;
};

const longGame = JSON.parse(readFileSync(join(HERE, "explorer-costs", "long-game.json"), "utf8")) as { position: string };
const [fenPart, movesPart] = longGame.position.split(" moves ");
const LONG_FEN = fenPart!.replace(/^position fen /, "").trim();
const LONG_MOVES = movesPart!.trim().split(/\s+/);
const LONG_STEPS = LONG_MOVES.map((t) => {
  const m = /^(.*?)(?:\.(m[01]))?$/.exec(t)!;
  return { choice: toChoice(m[1]!), outcome: m[2] as QCForcedOutcome | undefined };
});
const positionAt = (n: number): QChessPosition => ({ startingFen: LONG_FEN, history: LONG_MOVES.slice(0, n) });
const POSITIONS: Record<string, QChessPosition> = { start: positionAt(0), ply80: positionAt(80), ply159: positionAt(159) };

function engineAt(pos: QChessPosition): QCEngine {
  const engine = new QCEngine(factory(), RULES);
  engine.initializeFromPosition({ ...pos, rulesVersion: QC_RULES_VERSION });
  return engine;
}

function playLong(ex: QCExplorer, from: number, to: number): void {
  for (let i = from; i < to; i++) {
    const { choice, outcome } = LONG_STEPS[i]!;
    const r = ex.apply(choice, outcome ? { outcome } : undefined);
    if (!r.success) throw new Error(`explorer-costs: the long game's move ${i + 1} was refused (${r.refusal})`);
  }
}

// ---------------------------------------------------------------------------
// The heap runs, each in a fresh process:
//   heap-held:      an explorer from the start applies the long game's 159
//                   moves without undoing, holding a frame for each it keeps.
//   heap-committed: the same moves on an engine that commits after each, so
//                   it holds none. held less committed is what undo holds.
// ---------------------------------------------------------------------------

function heapRun(mode: string): HeapRead {
  // Both runs hold an engine at the start, so they differ only in the frames.
  const base = engineAt(POSITIONS.start!);
  let read: HeapRead;
  if (mode === "heap-held") {
    const ex = createStackExplorer(base, factory);
    playLong(ex, 0, LONG_STEPS.length);
    read = heap();
    ex.dispose();
  } else if (mode === "heap-committed") {
    const engine = engineAt(POSITIONS.start!);
    LONG_STEPS.forEach(({ choice, outcome }, i) => {
      if (outcome) engine.setForceMeasurement(outcome, { refuseImpossible: true });
      const r = engine.executeMove(choice);
      if (outcome) engine.setForceMeasurement("random");
      if (!r.success) throw new Error(`explorer-costs: the long game's move ${i + 1} was refused`);
      engine.commitUndoStack();
    });
    read = heap();
    engine.getQuantum().dispose();
  } else throw new Error(`explorer-costs: unknown mode ${mode}`);
  base.getQuantum().dispose();
  return read;
}

if (MODE !== "main") {
  process.stdout.write(JSON.stringify(heapRun(MODE)) + "\n");
  process.exit(0);
}

function heapChild(mode: string): HeapRead {
  const run = spawnSync(process.execPath, [...process.execArgv, SCRIPT, "--mode", mode], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (run.status !== 0) throw new Error(`explorer-costs: the ${mode} run failed (status ${run.status})`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1)!) as HeapRead;
}

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

const results: Record<string, Stat> = {};
function record(name: string, samples: number[], unit: string, more: Record<string, unknown> = {}): void {
  if (samples.length === 0) {
    log(`${name}: no samples`);
    return;
  }
  const s = [...samples].sort((a, b) => a - b);
  const r: Stat = { unit, median: median(s), min: s[0]!, max: s.at(-1)!, n: s.length, ...more };
  results[name] = r;
  log(`${name}: ${r.median.toFixed(4)} ${unit} (${r.min.toFixed(4)}..${r.max.toFixed(4)}, n=${r.n})`);
}
const now = () => performance.now();
const want = (group: string) => !ONLY || ONLY.includes(group);

/** Seeded uniform [0, 1). */
function lcg(seed: number): () => number {
  let x = seed >>> 0;
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

const ROUNDS = QUICK
  ? { explorer: 2, reps: 20, copy: 1, rollout: 2, episode: 1 }
  : { explorer: 11, reps: 100, copy: 15, rollout: 15, episode: 7 };

const startedAt = now();
const engines: Record<string, QCEngine> = {};
for (const [name, pos] of Object.entries(POSITIONS)) engines[name] = engineAt(pos);

// The per-move measurements use a seeded sample of each position's legal moves.
const SAMPLE: Record<string, number> = QUICK ? { start: 8, ply80: 16, ply159: 4 } : { start: 1000, ply80: 1000, ply159: 24 };
function sample<T>(name: string, all: readonly T[]): T[] {
  const rng = lcg(SEED * 31 + name.length);
  const order = all.map((x, i) => ({ x, k: rng(), i })).sort((a, b) => a.k - b.k).slice(0, SAMPLE[name] ?? all.length);
  return order.sort((a, b) => a.i - b.i).map((o) => o.x);
}

/** A move's own fields, in a fixed order, without a legal move's extra fields. */
function moveFields(c: QCMoveChoice): Record<string, unknown> {
  const fields = c as unknown as Record<string, unknown>;
  const keys = ["type", "from", "to", "targetA", "targetB", "sourceA", "sourceB", "promotion", "phaseDegrees", "sharePercent"];
  return Object.fromEntries(keys.filter((k) => fields[k] !== undefined).map((k) => [k, fields[k]]));
}

// apply then undo, with the outcome drawn and given; chance; legalActions; observe.
if (want("explorer")) {
  for (const [name, engine] of Object.entries(engines)) {
    const ex = createStackExplorer(engine, factory);
    // Moves the explorer refuses are sorted out before the timed loops.
    const choices = sample(name, ex.view.legalMoves);
    const plain = choices.filter((c) => {
      const ok = ex.apply(c).success;
      if (ok) ex.undo();
      return ok;
    });
    const given = choices.flatMap((choice) =>
      (["m1", "m0"] as const)
        .filter((outcome) => {
          const ok = ex.apply(choice, { outcome }).success;
          if (ok) ex.undo();
          return ok;
        })
        .map((outcome) => ({ choice, outcome })),
    );
    log(`${name}: ${ex.view.legalMoves.length} legal moves, ${choices.length} sampled, ${plain.length} applied, ${choices.length - plain.length} refused, ${given.length} applies with the outcome given`);
    const a: number[] = [];
    const f: number[] = [];
    const ch: number[] = [];
    const la: number[] = [];
    const ob: number[] = [];
    for (let round = 0; round < ROUNDS.explorer; round++) {
      let t = now();
      for (const c of plain) if (ex.apply(c).success) ex.undo();
      a.push((now() - t) / plain.length);
      if (given.length) {
        t = now();
        for (const { choice, outcome } of given) if (ex.apply(choice, { outcome }).success) ex.undo();
        f.push((now() - t) / given.length);
      }
      t = now();
      for (const c of choices) ex.chance(c);
      ch.push((now() - t) / choices.length);
      t = now();
      for (let i = 0; i < ROUNDS.reps; i++) ex.legalActions();
      la.push((now() - t) / ROUNDS.reps);
      t = now();
      for (let i = 0; i < ROUNDS.reps; i++) ex.observe();
      ob.push((now() - t) / ROUNDS.reps);
    }
    record(`explorer.applyUndo.${name}`, a, "ms/op", { ops: plain.length });
    record(`explorer.applyUndoForced.${name}`, f, "ms/op", { ops: given.length });
    record(`explorer.chance.${name}`, ch, "ms/op", { ops: choices.length });
    record(`explorer.legalActions.${name}`, la, "ms/op");
    record(`explorer.observe.${name}`, ob, "ms/op");
    ex.dispose();
  }
}

// A fork, and the explorer a match builds for a player each turn, built and its view first read.
if (want("copy")) {
  for (const [name, engine] of Object.entries(engines)) {
    const lazyView: number[] = [];
    const fork: number[] = [];
    const parent = createStackExplorer(engine, factory);
    for (let round = 0; round < ROUNDS.copy; round++) {
      let t = now();
      const lazy = createLazyStackExplorer(engine, RULES, factory);
      void lazy.view;
      lazyView.push(now() - t);
      lazy.dispose();
      t = now();
      const forked = parent.fork();
      fork.push(now() - t);
      forked.dispose();
    }
    record(`copy.lazyFirstView.${name}`, lazyView, "ms");
    record(`copy.fork.${name}`, fork, "ms");
    parent.dispose();
  }
}

// From the start and from ply 80: 60 plies, each reading the legal moves and
// applying one, then 60 undos.
if (want("rollout")) {
  const DEPTH = 60;
  for (const name of ["start", "ply80"]) {
    // The line is drawn once, before the timed rounds. Each ply tries the
    // legal moves in a seeded order and plays the first the explorer takes
    // that doesn't end the game, so the line goes deep; a measuring move is
    // taken back and played again with an outcome drawn by its odds. The
    // line ends early only where every move is refused or ends the game, and
    // then with the first move that ended it, if one did.
    const rng = lcg(SEED * 7919 + (name === "start" ? 0 : 80));
    const line: { choice: QCMoveChoice; outcome?: QCForcedOutcome }[] = [];
    let stopped: string;
    {
      const ex = createStackExplorer(engines[name]!, factory);
      while (line.length < DEPTH && !ex.ending) {
        const order = ex.view.legalMoves.map((c) => ({ c, k: rng() })).sort((a, b) => a.k - b.k).map((o) => o.c);
        let ending: { choice: QCMoveChoice; outcome?: QCForcedOutcome } | null = null;
        let played = false;
        for (const choice of order) {
          let r = ex.apply(choice);
          if (!r.success) continue;
          const pass = r.measurementPassProbability;
          const outcome: QCForcedOutcome | undefined = pass === undefined ? undefined : rng() < pass ? "m1" : "m0";
          if (outcome) {
            ex.undo();
            r = ex.apply(choice, { outcome });
            if (!r.success) throw new Error(`explorer-costs: ${JSON.stringify(choice)} refused outcome ${outcome} at odds ${pass}`);
          }
          if (r.ending) {
            ex.undo();
            ending ??= { choice, ...(outcome ? { outcome } : {}) };
            continue;
          }
          line.push({ choice, ...(outcome ? { outcome } : {}) });
          played = true;
          break;
        }
        if (played) continue;
        if (ending) {
          ex.apply(ending.choice, ending.outcome ? { outcome: ending.outcome } : undefined);
          line.push(ending);
        }
        break;
      }
      stopped = ex.ending ? "every move ended the game" : line.length < DEPTH ? "no move was taken" : "depth reached";
      ex.dispose();
    }
    const lineHash = sha(JSON.stringify(line.map(({ choice, outcome }) => ({ choice: moveFields(choice), outcome }))));
    log(`rollout.${name}: line of ${line.length} plies (${lineHash}), stopped because ${stopped}`);
    const total: number[] = [];
    const undo: number[] = [];
    let rebuilds = 0;
    for (let round = 0; round < ROUNDS.rollout; round++) {
      const ex = createStackExplorer(engines[name]!, factory);
      const t0 = now();
      for (const { choice, outcome } of line) {
        void ex.view.legalMoves;
        if (!ex.apply(choice, outcome ? { outcome } : undefined).success) throw new Error("explorer-costs: a rollout move was refused on replay");
      }
      const t1 = now();
      const sims = simsMade;
      for (let i = 0; i < line.length; i++) if (!ex.undo()) throw new Error("explorer-costs: a rollout undo failed");
      const t2 = now();
      rebuilds += simsMade - sims;
      total.push(t2 - t0);
      undo.push(t2 - t1);
      ex.dispose();
    }
    // simsBuiltInUndo counts the simulations made during the undos: above 0,
    // undo rebuilt the game from its record, past the frames it let go.
    record(`rollout.explorer.${name}`, total, "ms", { plies: line.length, lineHash, simsBuiltInUndo: rebuilds / ROUNDS.rollout });
    record(`rollout.explorerUndo.${name}`, undo, "ms", { plies: line.length });
  }
}

// A whole game of random moves from the start, up to 300 plies, reading
// legalActions and applying an action index at each ply, then the heap in use
// at its end.
if (want("episode")) {
  const MAX_PLY = 300;
  const play = (ex: QCExplorer, action: number, outcome?: QCForcedOutcome) =>
    ex.apply(action, outcome ? { outcome, endingMeasurement: "random" } : { endingMeasurement: "random" }).success;
  // The game is drawn once: each ply a uniform legal action, its outcome
  // drawn by its exact odds; an action the engine refuses is skipped.
  const rng = lcg(SEED * 104729 + 3);
  const line: { action: number; outcome?: QCForcedOutcome }[] = [];
  {
    const ex = await createPositionExplorer(POSITIONS.start!, { maxPly: MAX_PLY });
    for (let tries = 0; ex.ending === null && !ex.truncated && tries < MAX_PLY * 20; tries++) {
      const actions = ex.legalActions();
      const action = actions[Math.floor(rng() * actions.length)]!;
      const pass = ex.chance(action);
      const outcome: QCForcedOutcome | undefined = pass === undefined ? undefined : rng() < pass ? "m1" : "m0";
      if (play(ex, action, outcome)) line.push({ action, ...(outcome ? { outcome } : {}) });
    }
    ex.dispose();
  }
  const lineHash = sha(JSON.stringify(line));
  log(`episode: ${line.length} plies (${lineHash})`);
  const perStep: number[] = [];
  const total: number[] = [];
  let end: HeapRead | null = null;
  for (let round = 0; round < ROUNDS.episode; round++) {
    const ex = await createPositionExplorer(POSITIONS.start!, { maxPly: MAX_PLY });
    const t0 = now();
    for (const { action, outcome } of line) {
      ex.legalActions();
      if (!play(ex, action, outcome)) throw new Error("explorer-costs: an episode move was refused on replay");
    }
    const t = now() - t0;
    total.push(t);
    perStep.push(t / line.length);
    end = heap();
    ex.dispose();
  }
  record("episode.total", total, "ms", { plies: line.length, lineHash });
  record("episode.perStep", perStep, "ms/op", { plies: line.length });
  if (end) record("episode.endUsedBytes", [end.usedBytes], "bytes");
}

// The heap held for undo after the long game's 159 moves, and the heap's
// high-water mark then.
if (want("heap")) {
  const held = heapChild("heap-held");
  const committed = heapChild("heap-committed");
  record("heap.framesFromStart.n159", [held.usedBytes - committed.usedBytes], "bytes", { heldUsed: held.usedBytes, committedUsed: committed.usedBytes });
  record("heap.heldHeapAt159", [held.heapBytes], "bytes");
}

for (const e of Object.values(engines)) e.getQuantum().dispose();

process.stdout.write(
  JSON.stringify({
    sdk: ".",
    rev: revision(SDK),
    quick: QUICK,
    seed: SEED,
    node: process.version,
    loadAverage: loadavg(),
    wallMs: now() - startedAt,
    simsMade,
    results,
  }) + "\n",
);
