#!/usr/bin/env node
// Entry point of the line protocol in bridge.ts: `node bridge-main.js`.
import { serveBridge } from "./bridge";

serveBridge().catch((e: unknown) => {
  process.stderr.write(`quantum-chess bridge: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(1);
});
