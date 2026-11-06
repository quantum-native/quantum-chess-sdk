// Players module for test/node-entry.test.ts: every spec is a random player.
import { RandomPlayer } from "../dist/index.js";

export function createPlayer(spec, color) {
  return new RandomPlayer(`${spec}-${color}`);
}
