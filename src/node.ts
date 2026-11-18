/**
 * Node-only entry point: the reference bot, matches across worker threads,
 * the bridge and the test-vector check. They import `node:fs`,
 * `node:worker_threads` and other built-ins, so they can't be bundled into
 * a browser build. Keeping them behind this subpath
 * (`@quantum-native/quantum-chess-sdk/node`) means browser bundlers never
 * see the Node imports.
 */

// Many matches at once across worker threads, each with its own engine.
export { playMatchesInParallel, type MatchJob, type MatchJobOptions, type MatchJobResult, type ParallelMatchOptions } from "./parallel-matches";

// The reference bot: one pinned aqaqaq build at a fixed depth and seed.
export {
  REFERENCE_BOT_BUILD,
  REFERENCE_BOT_DEPTHS,
  createReferenceBot,
  type ReferenceBotOptions,
} from "./reference-bot";

// The line protocol other languages (the Python package) drive the SDK through.
export { BridgeSession, serveBridge, type BridgeErrorCode, type BridgeReply } from "./bridge";

// The check against the SDK specification's test vectors (the package's reference folder).
export { checkTestVectors, type BridgeLine, type BridgeRecordLine, type TestVectorMismatch, type TestVectorsFile } from "./test-vectors";
