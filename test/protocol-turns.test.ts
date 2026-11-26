#!/usr/bin/env npx tsx
/**
 * Bot protocol 1's turn fields and cancels, on the built package.
 *
 * - Every turn request carries refusedMoves, [] on a turn's first ask, and
 *   timeoutMs, the player's own wait; an explorer's view has refusedMoves [].
 * - A WebSocket turn the player gives up on at its timeout is cancelled by
 *   requestId, before the gameOver.
 * - A WebSocket turn still waiting when the match is stopped is cancelled,
 *   before the gameOver.
 * - An HTTP turn still waiting when the match is stopped has its connection
 *   closed at once, not at the player's timeout.
 *
 * A refusal itself can't be forced through the public API; the monorepo's
 * refused-moves tests cover the lists a turn asked again carries.
 *
 * Run after `npm run build`.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import {
  HttpPlayerAdapter, RandomPlayer, WebSocketPlayerAdapter, createPositionExplorer, playMatch,
} from "../dist/index.js";

/** A game that ended without a player failing: any ending but a fault or a stop. */
const endedFairly = (m: { reason: string | null; diagnostics?: { faultPlayer?: unknown } | null }) =>
  !m.diagnostics?.faultPlayer && m.reason !== "abort";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}

type Json = Record<string, any>;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function listen(server: Server): Promise<string> {
  return new Promise((done) => server.listen(0, "127.0.0.1", () => {
    done(`127.0.0.1:${(server.address() as AddressInfo).port}`);
  }));
}
function body(req: IncomingMessage): Promise<string> {
  return new Promise((done) => { let t = ""; req.on("data", (d) => (t += d)); req.on("end", () => done(t)); });
}
function frame(text: string): Buffer {
  const p = Buffer.from(text); const n = p.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : Buffer.from([0x81, 126, n >> 8, n & 255]);
  return Buffer.concat([head, p]);
}
function unframe(buf: Buffer): { messages: string[]; rest: Buffer; closed: boolean } {
  const messages: string[] = []; let closed = false;
  for (;;) {
    if (buf.length < 2) break;
    const op = buf[0] & 15; let n = buf[1] & 127, at = 2;
    if (n === 126) { if (buf.length < 4) break; n = buf.readUInt16BE(2); at = 4; }
    else if (n === 127) { if (buf.length < 10) break; n = Number(buf.readBigUInt64BE(2)); at = 10; }
    if (buf.length < at + 4 + n) break;
    const mask = buf.subarray(at, at + 4); const data = Buffer.from(buf.subarray(at + 4, at + 4 + n));
    for (let i = 0; i < n; i++) data[i] ^= mask[i % 4];
    if (op === 1) messages.push(data.toString());
    if (op === 8) closed = true;
    buf = buf.subarray(at + 4 + n);
  }
  return { messages, rest: buf, closed };
}

/** A WebSocket server that answers the hello and never answers a turn. */
async function silentSocketServer() {
  const received: Json[] = [];
  const server = createServer();
  const sockets = new Set<Duplex>();
  server.on("upgrade", (req, socket: Duplex) => {
    sockets.add(socket); socket.on("error", () => {});
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (d: Buffer) => {
      const got = unframe(Buffer.concat([buf, d])); buf = got.rest;
      for (const t of got.messages) {
        const msg = JSON.parse(t); received.push(msg);
        if (msg.type === "hello") socket.write(frame(JSON.stringify({ protocol: 1, type: "hello" })));
      }
      if (got.closed) socket.end(Buffer.from([0x88, 0]));
    });
  });
  const host = await listen(server);
  return { url: `ws://${host}`, received, close: () => { for (const s of sockets) s.destroy(); server.close(); } };
}

const kinds = (received: Json[]) => received.map((m) => m.type + (m.requestId !== undefined ? "#" + m.requestId : ""));

async function main() {
  console.log("an explorer's view");
  {
    const explorer = await createPositionExplorer();
    assert(Array.isArray(explorer.view.refusedMoves) && explorer.view.refusedMoves.length === 0,
      `explorer.view.refusedMoves is [], got ${JSON.stringify(explorer.view.refusedMoves)}`);
    explorer.dispose();
  }

  console.log("HTTP turn requests carry refusedMoves and timeoutMs");
  {
    const turns: Json[] = [];
    const server = createServer(async (req, res) => {
      const turn = JSON.parse(await body(req)); turns.push(turn);
      const moves = turn.legalMoves.filter((m: string) => !turn.refusedMoves.includes(m));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ move: moves[0] }));
    });
    const host = await listen(server);
    const bot = new HttpPlayerAdapter({ url: `http://${host}/`, name: "http-bot", timeoutMs: 4321 });
    const match = await playMatch(bot, new RandomPlayer("random"), { maxPly: 6 });
    assert(endedFairly(match), `the match ends without a player failing, got ${match.reason}`);
    const whiteMoves = Math.ceil(match.moveHistory.length / 2);
    assert(turns.length === whiteMoves && whiteMoves > 0, `one turn request per White move, got ${turns.length} for ${whiteMoves}`);
    assert(turns.every((t) => Array.isArray(t.refusedMoves) && t.refusedMoves.length === 0),
      `every first ask has refusedMoves [], got ${JSON.stringify(turns.map((t) => t.refusedMoves))}`);
    assert(turns.every((t) => t.timeoutMs === 4321), `every turn carries the player's timeoutMs, got ${JSON.stringify(turns.map((t) => t.timeoutMs))}`);
    const keys = Object.keys(turns[0]).sort().join(",");
    assert(keys === "board,clock,legalMoves,position,protocol,refusedMoves,ruleset,sideToMove,timeoutMs,type",
      `the turn request has the documented fields, got ${keys}`);
    server.close(); server.closeAllConnections();
  }
  {
    const turns: Json[] = [];
    const server = createServer(async (req, res) => {
      const turn = JSON.parse(await body(req)); turns.push(turn);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ move: turn.legalMoves[0] }));
    });
    const host = await listen(server);
    const bot = new HttpPlayerAdapter({ url: `http://${host}/`, name: "http-bot" });
    await playMatch(bot, new RandomPlayer("random"), { maxPly: 2 });
    assert(turns[0]?.timeoutMs === 30000, `timeoutMs is 30000 by default, got ${turns[0]?.timeoutMs}`);
    server.close(); server.closeAllConnections();
  }

  console.log("a WebSocket turn given up at its timeout is cancelled");
  {
    const s = await silentSocketServer();
    const bot = new WebSocketPlayerAdapter({ url: s.url, name: "ws-bot", timeoutMs: 300 });
    const match = await playMatch(bot, new RandomPlayer("random"), { maxPly: 4 });
    await wait(100);
    assert(match.reason === "player_exception" && /^bot_timeout/.test(match.diagnostics?.errorMessage ?? ""),
      `the silent bot loses by bot_timeout, got ${match.reason} ${match.diagnostics?.errorMessage}`);
    const got = kinds(s.received);
    assert(JSON.stringify(got) === JSON.stringify(["hello", "chooseMove#1", "cancel#1", "gameOver"]),
      `the server gets hello, the turn, its cancel, then gameOver, got ${JSON.stringify(got)}`);
    const cancel = s.received.find((m) => m.type === "cancel");
    assert(cancel?.protocol === 1, `the cancel has protocol 1, got ${JSON.stringify(cancel)}`);
    bot.dispose(); s.close();
  }

  console.log("a WebSocket turn waiting when the match is stopped is cancelled");
  {
    const s = await silentSocketServer();
    const bot = new WebSocketPlayerAdapter({ url: s.url, name: "ws-bot", timeoutMs: 30000 });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const match = await playMatch(bot, new RandomPlayer("random"), { maxPly: 4, signal: stop.signal });
    await wait(100);
    assert(match.reason === "abort" && match.result === null, `the stopped match is aborted, got ${match.reason} ${match.result}`);
    const got = kinds(s.received);
    assert(JSON.stringify(got) === JSON.stringify(["hello", "chooseMove#1", "cancel#1", "gameOver"]),
      `the server gets the turn's cancel before gameOver, got ${JSON.stringify(got)}`);
    bot.dispose(); s.close();
  }

  console.log("an HTTP turn waiting when the match is stopped has its connection closed");
  {
    const started = Date.now();
    let closedAt = -1;
    const server = createServer(async (req, res) => {
      await body(req);
      res.on("close", () => { closedAt = Date.now() - started; });
    });
    const host = await listen(server);
    const bot = new HttpPlayerAdapter({ url: `http://${host}/`, name: "http-bot", timeoutMs: 30000 });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const match = await playMatch(bot, new RandomPlayer("random"), { maxPly: 4, signal: stop.signal });
    await wait(200);
    assert(match.reason === "abort", `the stopped match is aborted, got ${match.reason}`);
    assert(closedAt >= 250 && closedAt < 2000, `the server sees the close soon after the stop at 300 ms, got ${closedAt} ms`);
    server.close(); server.closeAllConnections();
  }

  console.log(`\nprotocol-turns: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
