// Player module for the strength measurement: "d<depth>" is the reference
// bot at that depth.

import { createReferenceBot } from "../../src/reference-bot";
import type { QCPlayer } from "../../src/types";

export function createPlayer(spec: string): QCPlayer {
  const m = /^d(\d+)$/.exec(spec);
  if (!m) throw new Error(`players: ${spec} is not d<depth>`);
  const depth = Number(m[1]);
  return createReferenceBot({ depth, name: `d${depth}` });
}
