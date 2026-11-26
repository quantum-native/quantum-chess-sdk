import type {
  QCPlayer,
  QCEngineView,
  QCExplorer,
  QCMoveChoice,
  QCClock
} from "../types";
import {
  MAX_HTTP_BOT_TIMEOUT_MS,
  QCBotError,
  botErrorOf,
  botTimeoutMs,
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
 * at the timeout or by the match (its signal), aborts its request, which
 * closes the connection; nothing else does, so one player may play in
 * several matches at once. timeoutMs is at most 300,000 ms
 * (MAX_HTTP_BOT_TIMEOUT_MS), the longest fetch waits for an answer.
 */
export class HttpPlayerAdapter implements QCPlayer {
  readonly name: string;
  readonly author?: string;
  readonly description?: string;

  private readonly url: string;
  private readonly authToken?: string;
  private readonly timeoutMs: number;
  /** The requests on their way, for dispose. */
  private readonly inFlight = new Set<AbortController>();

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
    this.timeoutMs = botTimeoutMs(options.timeoutMs, MAX_HTTP_BOT_TIMEOUT_MS, "HttpPlayerAdapter");
  }

  async chooseMove(
    view: QCEngineView,
    _explorer: QCExplorer,
    clock: QCClock | null,
    signal?: AbortSignal
  ): Promise<QCMoveChoice> {
    if (signal?.aborted) throw givenUp();
    const controller = new AbortController();
    const giveUp = () => controller.abort();
    signal?.addEventListener("abort", giveUp, { once: true });
    this.inFlight.add(controller);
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
      if (controller.signal.aborted) throw givenUp();
      throw new QCBotError("bot_unreachable", `${this.url}: ${(err as Error)?.message ?? String(err)}`);
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", giveUp);
      this.inFlight.delete(controller);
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

  /** Gives up every request on its way. */
  dispose(): void {
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
  }
}

function givenUp(): QCBotError {
  return new QCBotError("bot_disconnected", "the turn was given up, or the player disposed, before the answer came");
}
