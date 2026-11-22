#!/usr/bin/env npx tsx
/**
 * The built package's match and outcome rules, as the README and the SDK
 * paper give them:
 *
 * - chooseMove may return a move directly, not only a promise of one.
 * - A returned move's fields are each read once.
 * - timeControl needs both fields, a start above 0 and an increment of 0 or
 *   more; anything else is a RangeError before either player starts.
 * - An outcome other than "m1" or "m0" is a RangeError, in an explorer's
 *   apply and in a match's forcedOutcomes when its ply is played.
 * - onGameOver goes only to players the match started: when White's
 *   initialize throws, Black is neither started nor told.
 * - eloFromMatches refuses a record with no QCRuleset tag.
 *
 * Run after `npm run build`.
 */
import {
  createPositionExplorer,
  eloFromMatches,
  playMatch,
  RandomPlayer,
  type PlayedMatch,
  type QCPlayer,
} from "../dist/index.js";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}
async function rejects(run: () => Promise<unknown>, type: new (...a: never[]) => Error, msg: string) {
  try {
    await run();
    assert(false, `${msg}: no error`);
  } catch (err) {
    assert(err instanceof type, `${msg}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  }
}

// A player that returns its move directly, not in a promise.
const plain: QCPlayer = {
  name: "plain",
  chooseMove: (view) => view.legalMoves[0]!,
};
{
  const r = await playMatch(plain, new RandomPlayer("random"), { maxPly: 12 });
  assert(r.reason !== "player_exception" && r.totalPly > 0, `a plain returned move plays: ${r.reason} after ${r.totalPly} plies`);
}

// Each field of a returned move is read once.
{
  const reads = new Map<string, number>();
  const counting: QCPlayer = {
    name: "counting",
    chooseMove: (view) => {
      const move = view.legalMoves[0]!;
      return new Proxy(move, {
        get(target, key, receiver) {
          // "then" is the promise machinery asking whether the answer is a promise, not a field of the move.
          if (typeof key === "string" && key !== "then") reads.set(key, (reads.get(key) ?? 0) + 1);
          return Reflect.get(target, key, receiver);
        },
      });
    },
  };
  await playMatch(counting, new RandomPlayer("random"), { maxPly: 1 });
  const twice = [...reads].filter(([, n]) => n > 1);
  assert(reads.size > 0 && twice.length === 0, `each field of a returned move is read once: ${JSON.stringify([...reads])}`);
}

// timeControl: both fields required, a start above 0, an increment of 0 or more.
for (const [label, timeControl] of [
  ["a start of 0", { initialSeconds: 0, incrementSeconds: 0 }],
  ["a negative increment", { initialSeconds: 60, incrementSeconds: -1 }],
  ["no increment", { initialSeconds: 60 }],
  ["no start", { incrementSeconds: 1 }],
] as const) {
  let started = 0;
  const watcher = (name: string): QCPlayer => ({ name, initialize: async () => { started++; }, chooseMove: (v) => v.legalMoves[0]! });
  await rejects(() => playMatch(watcher("w"), watcher("b"), { timeControl: timeControl as never, maxPly: 2 }), RangeError, `timeControl with ${label} is a RangeError`);
  assert(started === 0, `timeControl with ${label} is refused before either player starts (${started} started)`);
}
{
  const r = await playMatch(plain, new RandomPlayer("random"), { timeControl: { initialSeconds: 60, incrementSeconds: 0 }, maxPly: 2 });
  assert(r.reason === "max_ply", `a start above 0 with an increment of 0 plays: ${r.reason}`);
}

// An outcome other than m1 or m0 is a RangeError.
{
  const explorer = await createPositionExplorer();
  try {
    explorer.apply("b1^a3c3");
    explorer.apply("d7-d5");
    let threw: unknown;
    try { explorer.apply("c3-d5", { outcome: "m2" as never }); } catch (err) { threw = err; }
    assert(threw instanceof RangeError, `apply with the outcome "m2" is a RangeError: ${String(threw)}`);
    assert(explorer.chance("c3-d5") !== undefined, "the refused apply left the position as it was");
  } finally {
    explorer.dispose();
  }
  await rejects(() => playMatch(plain, plain, { forcedOutcomes: { 1: "pass" as never }, maxPly: 4 }), RangeError, `forcedOutcomes with the outcome "pass" is a RangeError`);
}

// onGameOver goes only to the players the match started.
{
  const told: string[] = [];
  const startedNames: string[] = [];
  const white: QCPlayer = {
    name: "white",
    initialize: async () => { startedNames.push("white"); throw new Error("white fails to start"); },
    chooseMove: (v) => v.legalMoves[0]!,
    onGameOver: () => { told.push("white"); },
  };
  const black: QCPlayer = {
    name: "black",
    initialize: async () => { startedNames.push("black"); },
    chooseMove: (v) => v.legalMoves[0]!,
    onGameOver: () => { told.push("black"); },
  };
  const r = await playMatch(white, black, { maxPly: 4 });
  assert(r.result === "black_win" && r.reason === "player_exception", `White failing to start gives Black the win: ${r.result} ${r.reason}`);
  assert(JSON.stringify(startedNames) === '["white"]', `Black is never started: ${JSON.stringify(startedNames)}`);
  assert(JSON.stringify(told) === '["white"]', `only the started player is told the game is over: ${JSON.stringify(told)}`);
}

// eloFromMatches refuses a record with no QCRuleset tag.
{
  const m = await playMatch(plain, new RandomPlayer("random"), { maxPly: 4 });
  assert(/\[QCRuleset "/.test(m.pgn), "a match's record has a QCRuleset tag");
  const untagged = { ...m, pgn: m.pgn.replace(/^\[QCRuleset "[^"]*"\]\n/m, "") } as PlayedMatch;
  let threw: unknown;
  try { eloFromMatches([untagged], "plain"); } catch (err) { threw = err; }
  assert(threw instanceof Error, "eloFromMatches refuses a record with no QCRuleset tag");
  let fine = true;
  try { eloFromMatches([m], "plain"); } catch { fine = false; }
  assert(fine, "eloFromMatches takes the same record with its tag");
}

console.log(`\nmatch-rules: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
