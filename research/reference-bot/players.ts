// Player module for the strength measurement: "d<depth>:s<seed>" is the
// reference bot at that depth and engine seed.

import { createReferenceBot } from "../../src/reference-bot";
import type { QCPlayer } from "../../src/types";

export function createPlayer(spec: string): QCPlayer {
  const m = /^d(\d+):s(\d+)$/.exec(spec);
  if (!m) throw new Error(`players: ${spec} is not d<depth>:s<seed>`);
  const depth = Number(m[1]);
  return createReferenceBot({ depth, seed: Number(m[2]), name: `d${depth}` });
}
