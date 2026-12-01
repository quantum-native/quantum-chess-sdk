import type { QChessGameData } from "../core";
import type {
  QCPlayer,
  QCEngineView,
  QCExplorer,
  QCMoveChoice,
  QCMoveRecord,
  QCClock,
  QCGameResult
} from "../types";
import {
  MAX_WEBSOCKET_BOT_TIMEOUT_MS,
  QCBotError,
  botErrorOf,
  botTimeoutMs,
  cancelMessage,
  gameOverMessage,
  hello,
  opponentMoveMessage,
  readHelloReply,
  readMoveReply,
  turnRequest,
  type BotSocketTurnRequest
} from "./bot-protocol";

interface PendingTurn {
  /** The position the turn was asked on, which its answer is read against. */
  gameData: QChessGameData;
  resolve(choice: QCMoveChoice): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A bot server over one WebSocket, speaking the bot protocol
 * (bot-protocol.ts). The socket opens with a hello each way; then each turn
 * sends the turn request with a requestId and waits for the answer that
 * names it. The adapter also tells the server each opponent move and the
 * game's end, so it can think on the opponent's time.
 *
 * Each match has its own socket. initialize(), which each match calls
 * before its first move, opens it with a hello each way; onGameOver sends
 * the game's end and closes it, a socket still opening included. So a
 * server that closes after a game, before the next has begun or after, is
 * met again at the next one, and a close meant for one game never reaches
 * the next. A player plays one match at a time: the messages name no game.
 * A turn that comes after onGameOver and before the next initialize(), or
 * one still waiting when onGameOver comes, is a second match's, played on
 * the player at once, and throws an Error that says so.
 *
 * A turn that gets no answer within the timeout rejects with bot_timeout,
 * and one the match gives up (its signal) rejects with bot_disconnected;
 * either way the server is sent a
 * cancel naming the turn, and an answer that comes later is dropped. Every
 * turn still waiting when the socket closes rejects with bot_disconnected.
 * A socket the server closed stays closed for the rest of that match:
 * every later turn rejects with bot_disconnected. dispose() is final: it
 * closes the socket, an opening one included, and the turns waiting and
 * any later initialize() or turn reject with bot_disconnected.
 */
export class WebSocketPlayerAdapter implements QCPlayer {
  readonly name: string;
  readonly author?: string;
  readonly description?: string;

  private readonly url: string;
  private readonly timeoutMs: number;
  private ws: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  /** Gives up the connection that is opening, while one is. */
  private cancelOpening: ((error: QCBotError) => void) | null = null;
  private disposed = false;
  /** The connection closed after its hello: turns fail until initialize() opens another. */
  private dropped = false;
  /** onGameOver came: a turn before the next initialize() is another match's. */
  private ended = false;
  private readonly pending = new Map<number, PendingTurn>();
  private nextRequestId = 1;

  constructor(options: {
    url: string;
    name: string;
    author?: string;
    description?: string;
    timeoutMs?: number;
  }) {
    this.url = options.url;
    this.name = options.name;
    this.author = options.author;
    this.description = options.description;
    this.timeoutMs = botTimeoutMs(options.timeoutMs, MAX_WEBSOCKET_BOT_TIMEOUT_MS, "WebSocketPlayerAdapter");
  }

  /**
   * Connect and exchange hellos. Called again while the connection is open,
   * it waits for the same one; after the server closed it, it opens another.
   */
  initialize(): Promise<void> {
    if (this.disposed) return Promise.reject(disposedError());
    this.dropped = false;
    this.ended = false;
    if (!this.connecting) {
      this.connecting = this.connect();
      // A failed connection may be tried again.
      this.connecting.catch(() => { this.connecting = null; });
    }
    return this.connecting;
  }

  private connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        reject(new QCBotError("bot_unreachable", `${this.url}: ${(err as Error)?.message ?? String(err)}`));
        return;
      }
      let opened = false;
      // Settled once the hello came or the connection failed. Afterwards only
      // the live socket (this.ws) touches the waiting turns: a failed socket's
      // late close or message must not reach the turns of the one that
      // replaced it.
      let settled = false;
      const fail = (error: QCBotError) => {
        if (settled) return;
        settled = true;
        this.cancelOpening = null;
        clearTimeout(timer);
        ws.close();
        reject(error);
      };
      this.cancelOpening = fail;
      const timer = setTimeout(() => fail(new QCBotError("bot_timeout", `no hello from ${this.url} in ${this.timeoutMs} ms`)), this.timeoutMs);

      ws.onopen = () => {
        opened = true;
        ws.send(JSON.stringify(hello()));
      };
      // A socket that never opened is unreachable, said at its error: Node 22's
      // WebSocket fires no close after a refused connection. An opened socket
      // closes too, and the close says what failed.
      ws.onerror = () => {
        if (!opened) fail(new QCBotError("bot_unreachable", `could not connect to ${this.url}`));
      };
      ws.onclose = () => {
        if (!settled) {
          fail(opened
            ? new QCBotError("bot_disconnected", `${this.url} closed before its hello`)
            : new QCBotError("bot_unreachable", `could not connect to ${this.url}`));
          return;
        }
        if (this.ws !== ws) return;
        this.ws = null;
        // The next initialize() connects again; a turn before it fails.
        this.connecting = null;
        this.dropped = true;
        this.rejectAll(new QCBotError("bot_disconnected", `${this.url} closed`));
      };
      ws.onmessage = (event) => {
        if (settled) {
          if (this.ws === ws) this.receive(event.data);
          return;
        }
        try {
          readHelloReply(JSON.parse(String(event.data)));
        } catch (err) {
          fail(err instanceof QCBotError ? err : new QCBotError("bot_bad_reply", `the hello isn't JSON: ${String(event.data).slice(0, 200)}`));
          return;
        }
        settled = true;
        this.cancelOpening = null;
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      };
    });
  }

  /** A message after the hello: the answer to the turn it names. */
  private receive(data: unknown): void {
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      this.rejectAll(new QCBotError("bot_bad_reply", `a message isn't JSON: ${String(data).slice(0, 200)}`));
      return;
    }
    const requestId = typeof msg === "object" && msg !== null ? (msg as { requestId?: unknown }).requestId : undefined;
    if (typeof requestId !== "number") {
      this.rejectAll(botErrorOf(msg) ?? new QCBotError("bot_bad_reply", `a message names no requestId: ${JSON.stringify(msg)}`));
      return;
    }
    // An answer to a turn that timed out, or that never was, is dropped.
    const turn = this.pending.get(requestId);
    if (!turn) return;
    this.pending.delete(requestId);
    clearTimeout(turn.timer);
    try {
      turn.resolve(readMoveReply(msg, turn.gameData));
    } catch (err) {
      turn.reject(err as QCBotError);
    }
  }

  private rejectAll(error: QCBotError): void {
    for (const turn of this.pending.values()) {
      clearTimeout(turn.timer);
      turn.reject(error);
    }
    this.pending.clear();
  }

  async chooseMove(
    view: QCEngineView,
    _explorer: QCExplorer,
    clock: QCClock | null,
    signal?: AbortSignal
  ): Promise<QCMoveChoice> {
    // A turn after onGameOver, with no initialize() since, is a second
    // match's, played on this player at once: the caller's mistake, said so.
    if (this.ended) throw this.anotherMatch();
    // A turn connects only a player never connected (one no match
    // initialized); one whose socket closed waits for initialize().
    if (this.dropped) throw new QCBotError("bot_disconnected", `${this.url} closed`);
    await this.initialize();
    if (this.disposed) throw disposedError();
    // A closed socket is gone: its close handler clears it.
    const ws = this.ws;
    if (!ws) {
      throw new QCBotError("bot_disconnected", `${this.url} is not connected`);
    }

    if (signal?.aborted) throw givenUp();

    const requestId = this.nextRequestId++;
    return new Promise<QCMoveChoice>((resolve, reject) => {
      // The turn ends one way: answered, timed out, given up, or the socket gone.
      const giveUp = () => this.endTurn(requestId, givenUp());
      const timer = setTimeout(() => this.endTurn(requestId, new QCBotError("bot_timeout", `no answer from ${this.url} in ${this.timeoutMs} ms`)), this.timeoutMs);
      signal?.addEventListener("abort", giveUp, { once: true });
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
      };
      this.pending.set(requestId, {
        gameData: view.gameData,
        resolve: (choice) => { done(); resolve(choice); },
        reject: (error) => { done(); reject(error); },
        timer,
      });
      const request: BotSocketTurnRequest = { ...turnRequest(view, clock, this.timeoutMs), requestId };
      ws.send(JSON.stringify(request));
    });
  }

  /** A turn the adapter stops waiting for: the server is told, and the turn rejects. */
  private endTurn(requestId: number, error: Error): void {
    const turn = this.pending.get(requestId);
    if (!turn) return;
    this.pending.delete(requestId);
    this.sendCancel(requestId);
    turn.reject(error);
  }

  /** Tell the server the adapter no longer waits for a turn's answer, while the socket is open. */
  private sendCancel(requestId: number): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(cancelMessage(requestId)));
  }

  onOpponentMove(move: QCMoveRecord, view: QCEngineView): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(opponentMoveMessage(move, view)));
    }
  }

  onGameOver(result: QCGameResult): void {
    this.ended = true;
    // A socket still opening is given up: the match it was for is over.
    this.cancelOpening?.(new QCBotError("bot_disconnected", "the match ended before the connection opened"));
    // The match gives up its own turn through the turn's signal before it
    // ends, so a turn still waiting is another match's, played on this
    // player at once (or one asked outside a match).
    for (const requestId of [...this.pending.keys()]) {
      this.endTurn(requestId, this.anotherMatch());
    }
    const ws = this.ws;
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(gameOverMessage(result)));
    // The match's socket ends with it, so the server's own close after the
    // game can't reach the next match, which opens another.
    this.ws = null;
    this.connecting = null;
    this.dropped = true;
    ws.close();
  }

  /** A turn the player can't play: its match is over, so the turn is another match's. */
  private anotherMatch(): Error {
    return new Error(`${this.name} plays one match at a time, and the match it was started for is over: this turn is another match's, played on the same WebSocketPlayerAdapter at once. Give each match its own player.`);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelOpening?.(disposedError());
    this.rejectAll(disposedError());
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }
}

function givenUp(): QCBotError {
  return new QCBotError("bot_disconnected", "the match gave the turn up before the answer came");
}

function disposedError(): QCBotError {
  return new QCBotError("bot_disconnected", "the player was disposed");
}
