import type { QCPlayer } from "./types";

/**
 * A person playing a match through the game's app, and where they sit: at
 * this device ("local") or across the network ("remote").
 *
 * The SDK's players are programs. The app runs its own games as matches too,
 * with people among the players, and a person is treated differently from a
 * program: the match gives them no explorer, asks them again however often
 * the engine or the server refuses their move, and, under a server's
 * authority, takes a remote person's measurement outcome from the transport
 * that delivered the move. The match tells a person by this brand, which
 * only the app's human players carry (LocalHumanPlayer, RemoteHumanPlayer
 * and the app's own). It is a symbol no program can name, so a program
 * cannot pass for a person. This lives in the `./app` entry, outside the
 * SDK's specification.
 */
export const HUMAN_SEAT: unique symbol = Symbol("qc-sdk.humanSeat");

/** Where a person sits: at this device, or across the network. */
export type HumanSeat = "local" | "remote";

/** A player a person plays: a QCPlayer carrying the HUMAN_SEAT brand. */
export interface HumanPlayer extends QCPlayer {
  readonly [HUMAN_SEAT]: HumanSeat;
}

/** Where the person playing `player` sits, or null when `player` is a program. */
export function humanSeat(player: QCPlayer): HumanSeat | null {
  return (player as Partial<HumanPlayer>)[HUMAN_SEAT] ?? null;
}
