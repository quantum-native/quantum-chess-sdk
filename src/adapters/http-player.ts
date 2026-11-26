import type {
  QCPlayer,
  QCEngineView,
  QCExplorer,
  QCMoveChoice,
  QCClock,
  QCGameResult
} from "../types";
import {
  DEFAULT_BOT_TIMEOUT_MS,
  QCBotError,
  botErrorOf,
  readMoveReply,
  turnRequest
} from "./bot-protocol";

/**
 * A bot server reached over HTTP, speaking the bot protocol (bot-protocol.ts).
 *
 * Each turn POSTs the turn request to the url as JSON and reads the
 * answer, { "move": "<move string>" }. The server may be written in any
 * language and keeps no state between turns: the request's position string
 * says everything about the game. An answer that is no move throws a
 * QCBotError, which the match counts as the player's error. A turn given up,
 * at the timeout or because the match ended, aborts its request, which
 * closes the connection.
 */
export class HttpPlayerAdapter implements QCPlayer {
  readonly name: string;
  readonly author?: string;
  readonly description?: string;

  private readonly url: string;
  private readonly authToken?: string;
  private readonly timeoutMs: number;
  private abortController: AbortController | null = null;

  constructor(options: {
    url: string;
    name: string;
    author?: string;
    description?: string;
    authToken?: string;
    timeoutMs?: number;
  }) {
    this.url = options.url;
    this.name = options.name;
    this.author = options.author;
    this.description = options.description;
    this.authToken = options.authToken;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BOT_TIMEOUT_MS;
  }

  async chooseMove(
    view: QCEngineView,
    _explorer: QCExplorer,
    clock: QCClock | null
  ): Promise<QCMoveChoice> {
    const controller = new AbortController();
    this.abortController = controller;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    let text: string;
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json"
      };
      if (this.authToken) {
        headers["Authorization"] = `Bearer ${this.authToken}`;
      }
      response = await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(turnRequest(view, clock, this.timeoutMs)),
        signal: controller.signal
      });
      text = await response.text();
    } catch (err) {
      if (timedOut) throw new QCBotError("bot_timeout", `no answer from ${this.url} in ${this.timeoutMs} ms`);
      if (controller.signal.aborted) throw new QCBotError("bot_disconnected", "the match ended, or the player was disposed, before the answer came");
      throw new QCBotError("bot_unreachable", `${this.url}: ${(err as Error)?.message ?? String(err)}`);
    } finally {
      clearTimeout(timeoutId);
      if (this.abortController === controller) this.abortController = null;
    }

    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch {
      if (!response.ok) throw new QCBotError("bot_http_status", `${response.status} ${response.statusText}`.trim());
      throw new QCBotError("bot_bad_reply", `the answer isn't JSON: ${text.slice(0, 200)}`);
    }
    const error = botErrorOf(reply);
    if (error) throw error;
    if (!response.ok) throw new QCBotError("bot_http_status", `${response.status} ${response.statusText}`.trim());
    return readMoveReply(reply, view.gameData);
  }

  /** A turn still waiting when the match ends (it was stopped) is given up. */
  onGameOver(_result: QCGameResult): void {
    this.abortController?.abort();
  }

  dispose(): void {
    this.abortController?.abort();
  }
}
