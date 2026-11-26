#!/usr/bin/env npx tsx
/**
 * How a match treats bad answers, slow players and shared players, on the
 * built package.
 *
 * - An answer that isn't a move, or whose fields aren't a move's, loses the
 *   game as an illegal move; the match still returns a result.
 * - An explorer refuses the same answers as illegal moves, and a move's
 *   notes, however malformed, never cost the move.
 * - A move string the position contradicts ("Qg1-f3" at the start) is an
 *   illegal move.
 * - A player on the clock that never answers loses by timeout at its
 *   deadline, and the turn's signal is aborted; the first move is off the
 *   clock.
 * - One HTTP player plays several matches at once.
 * - A player's timeoutMs out of range is a RangeError when it is made.
 * - eloFromMatches refuses a record whose movetext doesn't read.
 *
 * Run after `npm run build`.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
  HttpPlayerAdapter, RandomPlayer, WebSocketPlayerAdapter, createPositionExplorer, eloFromMatches, playMatch,
} from "../dist/index.js";

/** A game that ended without a player failing: any ending but a fault or a stop. */
const endedFairly = (m: { reason: string | null; diagnostics?: { faultPlayer?: unknown } | null }) =>
  !m.diagnostics?.faultPlayer && m.reason !== "abort";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}

function listen(server: Server): Promise<string> {
  return new Promise((done) => server.listen(0, "127.0.0.1", () => {
    done(`127.0.0.1:${(server.address() as AddressInfo).port}`);
  }));
}
function body(req: IncomingMessage): Promise<string> {
  return new Promise((done) => { let t = ""; req.on("data", (d) => (t += d)); req.on("end", () => done(t)); });
}
function throwsRange(make: () => unknown): boolean {
  try { make(); return false; } catch (e) { return e instanceof RangeError; }
}

/** A player that answers its first turn with whatever it was given. */
function answering(answer: unknown) {
  return { name: "odd", async chooseMove() { return answer as any; } };
}

async function main() {
  console.log("answers that aren't moves lose as illegal moves");
  {
    const answers: [string, unknown][] = [
      ["null", null],
      ["a string", "e2-e4"],
      ["an unknown type", { type: "castle", from: 4, to: 6 }],
      ["a square past h8", { type: "standard", from: 12, to: 64 }],
      ["a square given as text", { type: "standard", from: "12", to: 28 }],
      ["a fractional square", { type: "standard", from: 12.5, to: 28 }],
      ["a promotion that isn't text", { type: "standard", from: 12, to: 28, promotion: 7 }],
      ["a phase that isn't finite", { type: "standard", from: 12, to: 28, phaseDegrees: Infinity }],
      ["a split missing a target", { type: "split", from: 1, targetA: 16 }],
    ];
    for (const [what, answer] of answers) {
      let match: Awaited<ReturnType<typeof playMatch>> | undefined;
      try { match = await playMatch(answering(answer), new RandomPlayer("random"), { maxPly: 4 }); }
      catch (e) { assert(false, `${what}: playMatch rejected with ${(e as Error).message}`); continue; }
      assert(match.reason === "illegal_move" && match.result === "black_win",
        `${what}: White loses by illegal_move, got ${match.reason} ${match.result}`);
    }
  }

  console.log("an explorer refuses the same answers as illegal moves");
  {
    const explorer = await createPositionExplorer();
    for (const m of [{ type: "standard", from: 12, to: 28, promotion: 7 }, { type: "standard", from: 12, to: 64 }, null]) {
      let r: any;
      try { r = await explorer.apply(m as any); } catch (e) { r = { threw: (e as Error).message }; }
      assert(r?.success === false && r?.refusal === "illegal_move", `apply(${JSON.stringify(m)}) is refused as illegal_move, got ${JSON.stringify(r)?.slice(0, 120)}`);
    }
    explorer.dispose();
  }

  console.log("a move's notes never cost the move");
  {
    const throwing = { source: "s", get depth(): number { throw new Error("no depth"); } };
    const unreadable = Object.defineProperty({}, "source", { enumerable: true, get() { throw new Error("no source"); } });
    for (const meta of [null, {}, { source: 5 }, { source: "s", scoreCp: Infinity, depth: 4 }, throwing, unreadable]) {
      const noted = { name: "noted", async chooseMove(view: any) { return { ...view.legalMoves[0], meta }; } };
      const match = await playMatch(noted as any, new RandomPlayer("random"), { maxPly: 2 });
      let shown: string; try { shown = JSON.stringify(meta); } catch { shown = "that throws"; }
      assert(match.reason === "max_ply", `a legal move with meta ${shown} is played, got ${match.reason}`);
      if (meta && meta !== throwing && meta !== unreadable && (meta as any).depth === 4) {
        const kept = match.moveHistory[0]?.meta;
        assert(JSON.stringify(kept) === JSON.stringify({ source: "s", depth: 4 }), `the well-typed fields are kept, got ${JSON.stringify(kept)}`);
      }
    }
  }

  console.log("a move string the position contradicts is an illegal move");
  {
    const server = createServer(async (req, res) => {
      await body(req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ move: "Qg1-f3" }));
    });
    const host = await listen(server);
    const bot = new HttpPlayerAdapter({ url: `http://${host}/`, name: "http-bot" });
    const match = await playMatch(bot, new RandomPlayer("random"), { maxPly: 4 });
    assert(match.reason === "illegal_move", `"Qg1-f3" at the start is illegal_move, got ${match.reason}`);
    server.close(); server.closeAllConnections();
  }

  console.log("a player on the clock that never answers loses at its deadline");
  {
    let aborted = false;
    const silent = {
      name: "silent",
      chooseMove(_v: unknown, _e: unknown, _c: unknown, signal?: AbortSignal) {
        signal?.addEventListener("abort", () => { aborted = true; });
        return new Promise<never>(() => {});
      },
    };
    // White's first move is off the clock, so Black is the one charged.
    const started = Date.now();
    const match = await playMatch(new RandomPlayer("random"), silent as any,
      { maxPly: 10, timeControl: { initialSeconds: 0.4, incrementSeconds: 0 } });
    const took = Date.now() - started;
    assert(match.reason === "timeout" && match.result === "white_win",
      `the silent player loses by timeout, got ${match.reason} ${match.result}`);
    assert(took >= 350 && took < 3000, `the match ends at the deadline, about 400 ms, took ${took} ms`);
    assert(aborted, "the silent player's turn signal is aborted");

    // Work done before the call returns counts: 250 ms of synchronous work on
    // 100 ms left, then an answer that never comes, loses at once on its return,
    // and so does a legal move given late, each with the turn's signal aborted.
    for (const late of ["never", "legal"] as const) {
      let lateSignal: AbortSignal | undefined;
      const busy = {
        name: "busy",
        chooseMove(view: any, _e: unknown, clock: any, signal?: AbortSignal) {
          if (clock && clock.remainingMs < 1000) {
            lateSignal = signal;
            const until = Date.now() + 250; while (Date.now() < until) { /* busy */ }
            return late === "never" ? new Promise<never>(() => {}) : view.legalMoves[0];
          }
          return view.legalMoves[0];
        },
      };
      // White's first move is off the clock; Black's first is charged.
      const started = Date.now();
      const m = await playMatch(new RandomPlayer("random"), busy as any,
        { maxPly: 6, timeControl: { initialSeconds: 0.1, incrementSeconds: 0 } });
      const took = Date.now() - started;
      assert(m.reason === "timeout" && m.result === "white_win", `${late}: the busy player loses on time, got ${m.reason} ${m.result}`);
      assert(took < 330, `${late}: the match ends when the busy call returns, about 250 ms, took ${took} ms`);
      assert(lateSignal?.aborted === true, `${late}: the busy turn's signal is aborted`);
    }

    let firstTurnSignal: AbortSignal | undefined;
    let calls = 0;
    const slowFirst = {
      name: "slow-first",
      async chooseMove(view: any, _e: unknown, _c: unknown, signal?: AbortSignal) {
        if (calls++ === 0) { firstTurnSignal = signal; await new Promise((r) => setTimeout(r, 600)); }
        return view.legalMoves[0];
      },
    };
    const offClock = await playMatch(slowFirst as any, new RandomPlayer("random"),
      { maxPly: 2, timeControl: { initialSeconds: 0.3, incrementSeconds: 0 } });
    assert(offClock.reason === "max_ply", `a 600 ms first move on a 300 ms clock still plays, got ${offClock.reason}`);
    assert(firstTurnSignal !== undefined && !firstTurnSignal.aborted, "the first turn's signal isn't aborted");
  }

  console.log("one HTTP player plays several matches at once");
  {
    const server = createServer(async (req, res) => {
      const turn = JSON.parse(await body(req));
      await new Promise((r) => setTimeout(r, 20));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ move: turn.legalMoves[0] }));
    });
    const host = await listen(server);
    const bot = new HttpPlayerAdapter({ url: `http://${host}/`, name: "http-bot" });
    const matches = await Promise.all([1, 2, 3, 4].map(() => playMatch(bot, new RandomPlayer("random"), { maxPly: 8 })));
    assert(matches.every(endedFairly),
      `all four matches end without a player failing, got ${matches.map((m) => m.reason).join(",")}`);
    server.close(); server.closeAllConnections();
  }

  console.log("timeoutMs out of range is a RangeError");
  {
    const http = (timeoutMs: number) => () => new HttpPlayerAdapter({ url: "http://127.0.0.1:9/", name: "b", timeoutMs });
    const ws = (timeoutMs: number) => () => new WebSocketPlayerAdapter({ url: "ws://127.0.0.1:9/", name: "b", timeoutMs });
    assert(throwsRange(http(0)), "HTTP timeoutMs 0 is refused");
    assert(throwsRange(http(300_001)), "HTTP timeoutMs 300,001 is refused");
    assert(!throwsRange(http(300_000)), "HTTP timeoutMs 300,000 is accepted");
    assert(throwsRange(ws(0)), "WebSocket timeoutMs 0 is refused");
    assert(throwsRange(ws(2 ** 31)), "WebSocket timeoutMs 2^31 is refused");
    assert(!throwsRange(ws(2 ** 31 - 1)), "WebSocket timeoutMs 2^31-1 is accepted");
  }

  console.log("eloFromMatches refuses a record whose movetext doesn't read");
  {
    const games = [];
    for (const white of ["p", "q"]) {
      const m = await playMatch(new RandomPlayer(white), new RandomPlayer(white === "p" ? "q" : "p"), { maxPly: 6 });
      games.push(m);
    }
    let fine = true;
    try { eloFromMatches(games, "p"); } catch { fine = false; }
    assert(fine, "two real records are read");
    const broken = games.map((g, i) => i === 0 ? { ...g, pgn: g.pgn.replace(/\n\n1\. /, "\n\n1. zz9-zz9 ") } : g);
    assert(broken[0].pgn !== games[0].pgn, "the test corrupted the first record's movetext");
    let refused = false;
    try { eloFromMatches(broken, "p"); } catch { refused = true; }
    assert(refused, "a record with an unreadable move is refused");
  }

  console.log(`\nanswers-and-clocks: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
