#!/usr/bin/env npx tsx
/**
 * The built package's bot-server players, against local servers.
 *
 * - HttpPlayerAdapter plays a match against a server that answers the bot
 *   protocol with a legal move, and each request has the documented shape.
 * - A server that answers malformed JSON, an HTTP 500, a move that reads
 *   but isn't legal, or a move with an outcome mark ends the match as the
 *   README says, and the adapter throws the QCBotError with the documented
 *   code.
 * - WebSocketPlayerAdapter plays a match over a socket: hello each way, the
 *   turn requests with their requestIds, the opponent's moves and the end.
 *   The server is a few lines of node:http's upgrade event.
 * - QCRefusalError: chance on an illegal move is "illegal_move", a garbage
 *   start is "bad_start".
 *
 * Run after `npm run build`.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import {
  HttpPlayerAdapter, QCBotError, QCRefusalError, RandomPlayer, SDK_SPEC,
  WebSocketPlayerAdapter, createPositionExplorer, playMatch,
} from "../dist/index.js";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}

type Json = Record<string, any>;

function listen(server: Server): Promise<string> {
  return new Promise((done) => server.listen(0, "127.0.0.1", () => {
    done(`127.0.0.1:${(server.address() as AddressInfo).port}`);
  }));
}
function close(server: Server): Promise<void> {
  return new Promise((done) => { server.close(() => done()); server.closeAllConnections(); });
}
function body(req: IncomingMessage): Promise<string> {
  return new Promise((done) => {
    let text = "";
    req.on("data", (d: Buffer) => { text += d.toString(); });
    req.on("end", () => done(text));
  });
}

/** An HTTP bot server whose answer to each turn is `answer(turn)`. */
async function httpServer(answer: (turn: Json) => { status?: number; text: string }) {
  const requests: Json[] = [];
  const headers: IncomingMessage["headers"][] = [];
  const server = createServer(async (req, res) => {
    const text = await body(req);
    let turn: Json = {};
    try { turn = JSON.parse(text); } catch { /* answered below */ }
    requests.push(turn);
    headers.push(req.headers);
    const a = answer(turn);
    res.writeHead(a.status ?? 200, { "Content-Type": "application/json" });
    res.end(a.text);
  });
  const host = await listen(server);
  return { url: `http://${host}/move`, requests, headers, close: () => close(server) };
}

const pick = (turn: Json): string => turn.legalMoves[Math.floor(Math.random() * turn.legalMoves.length)];

/** Frames of the WebSocket protocol, as far as short text messages need. */
function frame(text: string): Buffer {
  const payload = Buffer.from(text);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : Buffer.from([0x81, 126, n >> 8, n & 255]);
  return Buffer.concat([head, payload]);
}
/** The text messages in a buffer of masked client frames, and whether a close frame came. */
function unframe(buf: Buffer): { messages: string[]; rest: Buffer; closed: boolean } {
  const messages: string[] = [];
  let closed = false;
  for (;;) {
    if (buf.length < 2) break;
    const opcode = buf[0] & 15;
    let n = buf[1] & 127, at = 2;
    if (n === 126) { if (buf.length < 4) break; n = buf.readUInt16BE(2); at = 4; }
    else if (n === 127) { if (buf.length < 10) break; n = Number(buf.readBigUInt64BE(2)); at = 10; }
    if (buf.length < at + 4 + n) break;
    const mask = buf.subarray(at, at + 4);
    const data = Buffer.from(buf.subarray(at + 4, at + 4 + n));
    for (let i = 0; i < n; i++) data[i] ^= mask[i % 4];
    if (opcode === 1) messages.push(data.toString());
    if (opcode === 8) closed = true;
    buf = buf.subarray(at + 4 + n);
  }
  return { messages, rest: buf, closed };
}

/** A WebSocket bot server: hello back, then a random legal move for each turn. */
async function socketServer(opts: { closeOnGameOver?: boolean } = {}) {
  const received: Json[] = [];
  const sockets = new Set<Duplex>();
  let connections = 0;
  const server = createServer();
  server.on("upgrade", (req, socket: Duplex) => {
    sockets.add(socket);
    connections++;
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (d: Buffer) => {
      const got = unframe(Buffer.concat([buf, d]));
      buf = got.rest;
      for (const text of got.messages) {
        const msg = JSON.parse(text) as Json;
        received.push(msg);
        if (msg.type === "hello") socket.write(frame(JSON.stringify({ protocol: 1, type: "hello" })));
        if (msg.type === "chooseMove") socket.write(frame(JSON.stringify({ requestId: msg.requestId, move: pick(msg) })));
        if (msg.type === "gameOver" && opts.closeOnGameOver) socket.end(Buffer.from([0x88, 0]));
      }
      if (got.closed) socket.end(Buffer.from([0x88, 0]));
    });
  });
  const host = await listen(server);
  return {
    url: `ws://${host}`, received, connections: () => connections,
    close: async () => { for (const s of sockets) s.destroy(); await close(server); },
  };
}

/** The error the adapter throws when asked for one move at the start. */
async function adapterError(player: HttpPlayerAdapter): Promise<unknown> {
  const explorer = await createPositionExplorer();
  try {
    await player.chooseMove(explorer.view, explorer, null);
    return null;
  } catch (e) {
    return e;
  } finally {
    explorer.dispose();
  }
}

async function main() {
  console.log("HttpPlayerAdapter against a server that answers legal moves");
  {
    const server = await httpServer((turn) => ({ text: JSON.stringify({ move: pick(turn) }) }));
    const bot = new HttpPlayerAdapter({ url: server.url, name: "http-bot", authToken: "secret" });
    try {
      const played = await playMatch(bot, new RandomPlayer("random"), { maxPly: 20 });
      assert(played.reason !== "player_exception" && played.reason !== "illegal_move", `the match ended by ${played.reason}, not by a bot failure`);
      assert(server.requests.length >= 5, `the server was asked each turn (${server.requests.length} requests)`);
      const turn = server.requests[0];
      assert(turn.protocol === SDK_SPEC.botProtocol && turn.protocol === 1, "protocol is 1, SDK_SPEC.botProtocol");
      assert(turn.type === "chooseMove", "type is chooseMove");
      assert(typeof turn.position === "string" && turn.position.startsWith("position fen "), "position is a position string");
      assert(turn.ruleset === "split merge", "ruleset is the default ruleset's name");
      assert(turn.sideToMove === "white", "sideToMove is white on the first turn");
      assert(turn.board.pieces.length === 64 && turn.board.probabilities.length === 64, "board holds 64 pieces and 64 probabilities");
      assert(turn.board.pieces[0] === "R" && turn.board.probabilities[0] === 1, "square a1 is a rook with probability 1");
      assert(Array.isArray(turn.legalMoves) && turn.legalMoves.length === 22 && turn.legalMoves.includes("e2-e4") && turn.legalMoves.includes("b1^a3c3"), "legalMoves holds the 22 opening moves, splits included, as move strings");
      assert(turn.clock === null, "clock is null without a time control");
      assert(server.requests.every((r) => r.protocol === 1 && r.type === "chooseMove"), "every request is a turn request of protocol 1");
      assert(server.headers.every((h) => h["content-type"] === "application/json" && h.authorization === "Bearer secret"), "every request is JSON with the bearer token");
      const second = server.requests[1];
      assert(second.sideToMove === "white" && second.position.includes(" moves ") && second.legalMoves.length > 0, "the bot's second turn is White's again, on a position with moves");
    } finally {
      bot.dispose();
      await server.close();
    }
  }

  console.log("HttpPlayerAdapter against servers that give no move");
  {
    const cases: { name: string; answer: () => { status?: number; text: string }; code: QCBotError["code"] }[] = [
      { name: "malformed JSON", answer: () => ({ text: "{not json" }), code: "bot_bad_reply" },
      { name: "no move string", answer: () => ({ text: JSON.stringify({ move: 7 }) }), code: "bot_bad_reply" },
      { name: "a move that doesn't read", answer: () => ({ text: JSON.stringify({ move: "banana" }) }), code: "bot_bad_reply" },
      { name: "a move with an outcome mark", answer: () => ({ text: JSON.stringify({ move: "e2-e4.m1" }) }), code: "bot_bad_reply" },
      { name: "HTTP 500", answer: () => ({ status: 500, text: "boom" }), code: "bot_http_status" },
      { name: "an error object", answer: () => ({ status: 400, text: JSON.stringify({ error: { code: "unsupported_protocol", message: "no" } }) }), code: "bot_error" },
    ];
    for (const c of cases) {
      const server = await httpServer(c.answer);
      const bot = new HttpPlayerAdapter({ url: server.url, name: "bad-bot", timeoutMs: 5000 });
      try {
        const err = await adapterError(bot);
        assert(err instanceof QCBotError && err.code === c.code, `${c.name}: the adapter throws QCBotError ${c.code} (got ${(err as QCBotError)?.code ?? err})`);
        assert(err instanceof QCBotError && err.message.startsWith(`${c.code}: `), `${c.name}: the message starts with the code`);
        const played = await playMatch(bot, new RandomPlayer("random"), { maxPly: 20 });
        assert(played.reason === "player_exception" && played.result === "black_win", `${c.name}: the match ends player_exception, black wins (got ${played.reason}, ${played.result})`);
        assert(played.diagnostics?.faultPlayer === "white" && played.diagnostics?.errorMessage?.startsWith(`${c.code}: `) === true, `${c.name}: diagnostics name white and the code`);
      } finally {
        bot.dispose();
        await server.close();
      }
    }

    // The README: a move that reads as a move but isn't legal is an illegal
    // move, and the match ends with illegal_move, not player_exception.
    const server = await httpServer(() => ({ text: JSON.stringify({ move: "a1-a8" }) }));
    const bot = new HttpPlayerAdapter({ url: server.url, name: "illegal-bot" });
    try {
      const played = await playMatch(bot, new RandomPlayer("random"), { maxPly: 20 });
      assert(played.reason === "illegal_move" && played.result === "black_win", `an illegal move ends the match illegal_move, black wins (got ${played.reason}, ${played.result})`);
      assert(played.diagnostics?.faultPlayer === "white", "the fault is white's");
    } finally {
      bot.dispose();
      await server.close();
    }

    const dead = await httpServer(() => ({ text: "{}" }));
    const url = dead.url;
    await dead.close();
    const gone = new HttpPlayerAdapter({ url, name: "gone-bot", timeoutMs: 5000 });
    const err = await adapterError(gone);
    assert(err instanceof QCBotError && err.code === "bot_unreachable", `a closed port throws bot_unreachable (got ${(err as QCBotError)?.code ?? err})`);
    const slow = createServer(() => { /* never answers */ });
    const host = await listen(slow);
    const waiting = new HttpPlayerAdapter({ url: `http://${host}/`, name: "slow-bot", timeoutMs: 200 });
    const late = await adapterError(waiting);
    assert(late instanceof QCBotError && late.code === "bot_timeout", `no answer within timeoutMs throws bot_timeout (got ${(late as QCBotError)?.code ?? late})`);
    await close(slow);
  }

  console.log("WebSocketPlayerAdapter against a socket server");
  {
    const server = await socketServer();
    const bot = new WebSocketPlayerAdapter({ url: server.url, name: "ws-bot" });
    try {
      const played = await playMatch(bot, new RandomPlayer("random"), { maxPly: 12 });
      assert(played.reason !== "player_exception" && played.reason !== "illegal_move", `the match ended by ${played.reason}, not by a bot failure`);
      assert(played.moveHistory.length >= 6, `the match played moves (${played.moveHistory.length} plies)`);
      // The server reads the end message a moment after the match returns.
      for (let i = 0; i < 100 && !server.received.some((m) => m.type === "gameOver"); i++) await new Promise((r) => setTimeout(r, 10));
      const [first, ...rest] = server.received;
      assert(first?.type === "hello" && first.protocol === 1, "the first message is the hello, protocol 1");
      const turns = rest.filter((m) => m.type === "chooseMove");
      assert(turns.length >= 3 && turns.every((t, i) => t.requestId === i + 1 && t.protocol === 1), `the turns carry requestIds 1, 2, 3, ... (${turns.length} turns)`);
      const opponent = rest.filter((m) => m.type === "opponentMove");
      assert(opponent.length >= 3 && opponent.every((m) => typeof m.move === "string" && String(m.position).startsWith("position fen ")), `the server is told each opponent move with the position after it (${opponent.length})`);
      assert(rest.at(-1)?.type === "gameOver" && rest.at(-1)?.reason === played.reason, "the last message is gameOver with the match's reason");
    } finally {
      bot.dispose();
      await server.close();
    }
    const gone = new WebSocketPlayerAdapter({ url: server.url, name: "ws-gone", timeoutMs: 2000 });
    const explorer = await createPositionExplorer();
    try {
      await gone.chooseMove(explorer.view, explorer, null);
      assert(false, "a closed server throws");
    } catch (e) {
      assert(e instanceof QCBotError && e.code === "bot_unreachable", `a closed server throws bot_unreachable (got ${(e as QCBotError).code ?? e})`);
    } finally {
      explorer.dispose();
      gone.dispose();
    }
  }

  console.log("WebSocketPlayerAdapter against a server that closes after each game");
  {
    const server = await socketServer({ closeOnGameOver: true });
    const bot = new WebSocketPlayerAdapter({ url: server.url, name: "ws-bot" });
    try {
      for (let game = 1; game <= 3; game++) {
        const played = await playMatch(bot, new RandomPlayer("random"), { maxPly: 8 });
        assert(played.reason === "max_ply", `game ${game} plays to the ply limit (got ${played.reason})`);
        // Let the server's close reach the player before the next match.
        for (let i = 0; i < 100 && server.connections() === game && server.received.filter((m) => m.type === "gameOver").length < game; i++) await new Promise((r) => setTimeout(r, 10));
        await new Promise((r) => setTimeout(r, 50));
      }
      assert(server.connections() === 3, `three games open three sockets (got ${server.connections()})`);
      const hellos = server.received.filter((m) => m.type === "hello").length;
      assert(hellos === 3, `each socket starts with a hello (got ${hellos})`);
    } finally {
      bot.dispose();
      await server.close();
    }
  }

  console.log("QCRefusalError");
  {
    const explorer = await createPositionExplorer();
    try {
      let err: unknown = null;
      try { explorer.chance("a1-a8"); } catch (e) { err = e; }
      assert(err instanceof QCRefusalError && err.code === "illegal_move", `chance on an illegal move throws illegal_move (got ${(err as QCRefusalError)?.code ?? err})`);
    } finally {
      explorer.dispose();
    }
    let err: unknown = null;
    try { await createPositionExplorer("position fen this is not a fen"); } catch (e) { err = e; }
    assert(err instanceof QCRefusalError && err.code === "bad_start", `a garbage start rejects with bad_start (got ${(err as QCRefusalError)?.code ?? err})`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
