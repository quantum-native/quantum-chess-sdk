/**
 * The bot-server protocol, version 1: the messages HttpPlayerAdapter and
 * WebSocketPlayerAdapter exchange with a bot written in any language, and the
 * one error both throw.
 *
 * Every message is a JSON object. A turn asks the bot for a move:
 *
 *   { "protocol": 1, "type": "chooseMove",
 *     "position": "position fen <fen> [setup ...] [moves ...]",
 *     "ruleset": "split merge", "sideToMove": "white" | "black",
 *     "board": { "pieces": [64 strings], "probabilities": [64 numbers] },
 *     "legalMoves": ["e2-e4", ...],
 *     "refusedMoves": ["b1^a3c3", ...],
 *     "clock": { "remainingMs", "incrementMs", "opponentRemainingMs" } | null,
 *     "timeoutMs": 30000 }
 *
 * and the bot answers { "move": "<move string>" }, a move string with no
 * outcome mark, or { "error": { "code": "...", "message": "..." } }.
 * refusedMoves lists the answers to this turn the engine refused or failed
 * on, empty on its first ask; a bot asked again should pick another move,
 * since the third refusal in a row stops the match. timeoutMs is how long
 * the adapter waits for this answer.
 *
 * Over a WebSocket the turn and its answer carry a "requestId" too, the
 * socket opens with a hello each way, and the adapter tells the bot each
 * opponent move and the game's end. When it gives up on a turn, at its
 * timeout or because the match stopped, it sends a cancel naming the turn's
 * requestId, and drops the answer if one comes. Over HTTP it closes the
 * turn's connection instead. Fields a message has beyond these are ignored.
 */

import { gameDataToPositionString, parseMoveString, type QChessGameData } from "../core";
import type { QCClock, QCEngineView, QCGameResult, QCMoveChoice, QCMoveRecord } from "../types";
import { IllegalMoveAnswer, moveToChoice, spellsMoveOn } from "../move-choice";

/** The protocol's version, sent in every message the adapter writes. */
export const BOT_PROTOCOL = 1;

/** How long the adapter waits for an answer, unless told otherwise. */
export const DEFAULT_BOT_TIMEOUT_MS = 30_000;

/**
 * The longest an HTTP bot player waits for an answer: Node's fetch gives up
 * on a response whose headers haven't come in 300 s, whatever the caller's
 * own timer says, and Firefox's does too.
 */
export const MAX_HTTP_BOT_TIMEOUT_MS = 300_000;

/** The longest a WebSocket bot player waits: the longest delay a timer keeps. */
export const MAX_WEBSOCKET_BOT_TIMEOUT_MS = 2 ** 31 - 1;

/** A player's timeoutMs, or a RangeError unless it is a number of ms above 0 and at most `max`. */
export function botTimeoutMs(value: number | undefined, max: number, player: string): number {
  const ms = value ?? DEFAULT_BOT_TIMEOUT_MS;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 || ms > max) {
    throw new RangeError(`${player}: timeoutMs must be a number of ms above 0 and at most ${max}, not ${String(ms)}`);
  }
  return ms;
}

/**
 * Why a bot gave no move:
 *  - bot_timeout: no answer within the adapter's timeout.
 *  - bot_unreachable: the request or the connection could not be made.
 *  - bot_http_status: an HTTP answer with a status other than 2xx and no error object.
 *  - bot_bad_reply: an answer that isn't a JSON object, has no move, holds a
 *    move string that doesn't parse or carries an outcome mark, or a hello
 *    that isn't protocol 1.
 *  - bot_error: the bot answered with an error object; its code and message follow.
 *  - bot_disconnected: the WebSocket closed, the player was disposed, or the
 *    match ended, before the answer came.
 */
export type QCBotErrorCode =
  | "bot_timeout"
  | "bot_unreachable"
  | "bot_http_status"
  | "bot_bad_reply"
  | "bot_error"
  | "bot_disconnected";

/**
 * A bot server gave no move. The message starts with the code, so it reads
 * the same in a match result's diagnostics, where the runner keeps only the
 * message.
 */
export class QCBotError extends Error {
  override readonly name = "QCBotError";
  constructor(readonly code: QCBotErrorCode, message: string) {
    super(`${code}: ${message}`);
  }
}

/** The board the engine shows: for each square a1..h8, its piece ("." for none) and the chance it is there. */
export interface BotBoard {
  pieces: readonly string[];
  probabilities: readonly number[];
}

/** A turn: the bot's position and its legal moves. */
export interface BotTurnRequest {
  protocol: typeof BOT_PROTOCOL;
  type: "chooseMove";
  /** The position string: the starting FEN, setup moves and moves with their outcome marks. */
  position: string;
  /** The ruleset by name, as a record's QCRuleset tag gives it. */
  ruleset: string;
  sideToMove: "white" | "black";
  board: BotBoard;
  /** Every legal move as its move string, in the legal list's order. */
  legalMoves: readonly string[];
  /** The answers to this turn the engine refused or failed on, in order; empty on the turn's first ask. */
  refusedMoves: readonly string[];
  clock: QCClock | null;
  /** How long the adapter waits for this answer, in ms. */
  timeoutMs: number;
}

/** A turn over a WebSocket, which names its answer by requestId. */
export interface BotSocketTurnRequest extends BotTurnRequest {
  requestId: number;
}

/** The bot's move. */
export interface BotMoveReply {
  move: string;
}

/** The bot's refusal to give one, in its own words. */
export interface BotErrorReply {
  error: { code: string; message: string };
}

/** The first message each way on a WebSocket. */
export interface BotHello {
  protocol: typeof BOT_PROTOCOL;
  type: "hello";
}

/** A move the opponent played, with its outcome mark, and the position after it. */
export interface BotOpponentMove {
  protocol: typeof BOT_PROTOCOL;
  type: "opponentMove";
  move: string;
  position: string;
}

/** The game's end. */
export interface BotGameOver {
  protocol: typeof BOT_PROTOCOL;
  type: "gameOver";
  result: QCGameResult["result"];
  reason: QCGameResult["reason"];
}

/** Over a WebSocket: the adapter no longer waits for the answer to this turn. */
export interface BotCancel {
  protocol: typeof BOT_PROTOCOL;
  type: "cancel";
  requestId: number;
}

/** The turn request for a player's view, and how long the adapter waits for its answer. */
export function turnRequest(view: QCEngineView, clock: QCClock | null, timeoutMs: number): BotTurnRequest {
  const board = view.gameData.board;
  return {
    protocol: BOT_PROTOCOL,
    type: "chooseMove",
    position: gameDataToPositionString(view.gameData),
    ruleset: view.ruleset,
    sideToMove: view.sideToMove,
    board: { pieces: board.pieces, probabilities: board.probabilities },
    legalMoves: view.legalMoves.map((m) => m.notation),
    refusedMoves: view.refusedMoves,
    clock,
    timeoutMs,
  };
}

export function hello(): BotHello {
  return { protocol: BOT_PROTOCOL, type: "hello" };
}

export function opponentMoveMessage(move: QCMoveRecord, view: QCEngineView): BotOpponentMove {
  return { protocol: BOT_PROTOCOL, type: "opponentMove", move: move.moveString, position: gameDataToPositionString(view.gameData) };
}

export function gameOverMessage(result: QCGameResult): BotGameOver {
  return { protocol: BOT_PROTOCOL, type: "gameOver", result: result.result, reason: result.reason };
}

export function cancelMessage(requestId: number): BotCancel {
  return { protocol: BOT_PROTOCOL, type: "cancel", requestId };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The bot's error object as a QCBotError, or null when the answer holds none. */
export function botErrorOf(reply: unknown): QCBotError | null {
  if (!isObject(reply) || !("error" in reply)) return null;
  const error = reply.error;
  const code = isObject(error) && typeof error.code === "string" ? error.code : "unknown";
  const message = isObject(error) && typeof error.message === "string" ? error.message : JSON.stringify(error);
  return new QCBotError("bot_error", `${code}: ${message}`);
}

/**
 * The move object of a bot's answer, which has been read as JSON. Throws the
 * bot's own error as bot_error, and anything else that isn't a move as
 * bot_bad_reply. A move string the position contradicts reads as a move
 * and isn't legal: it throws IllegalMoveAnswer, which the match scores as
 * an illegal move.
 */
export function readMoveReply(reply: unknown, gameData: QChessGameData): QCMoveChoice {
  const error = botErrorOf(reply);
  if (error) throw error;
  if (!isObject(reply) || typeof reply.move !== "string") {
    throw new QCBotError("bot_bad_reply", `the answer has no move string: ${JSON.stringify(reply)}`);
  }
  const parsed = parseMoveString(reply.move);
  if (!parsed) throw new QCBotError("bot_bad_reply", `the move "${reply.move}" doesn't parse`);
  if (parsed.doesMeasurement) {
    throw new QCBotError("bot_bad_reply", `the move "${reply.move}" carries an outcome mark; the engine draws outcomes`);
  }
  // Read on the board, as the explorer and a record read a move string: a
  // piece letter, x, w or ep the position contradicts makes the move
  // illegal, as the explorer finds it, and it isn't played by its squares.
  if (!spellsMoveOn(gameData, reply.move)) {
    throw new IllegalMoveAnswer(reply.move, "its piece letter, x, w, ep or promotion disagrees with the position");
  }
  return moveToChoice(parsed);
}

/** A hello answer read as JSON: nothing when it is protocol 1, else the error. */
export function readHelloReply(reply: unknown): void {
  const error = botErrorOf(reply);
  if (error) throw error;
  if (!isObject(reply) || reply.type !== "hello") {
    throw new QCBotError("bot_bad_reply", `the server's first message isn't a hello: ${JSON.stringify(reply)}`);
  }
  if (reply.protocol !== BOT_PROTOCOL) {
    throw new QCBotError("bot_bad_reply", `the server speaks protocol ${JSON.stringify(reply.protocol)}, not ${BOT_PROTOCOL}`);
  }
}
