/**
 * Node-only entry point. These adapters import `node:fs`,
 * `node:worker_threads`, and other built-ins via the aqaqaq WASM loader,
 * so they cannot be bundled into a browser build. Keeping them behind a
 * separate subpath (`@quantum-native/quantum-chess-sdk/node`) means
 * browser bundlers (Vite) never see the transitive Node imports.
 *
 * The engine speaks xboard, the canonical Quantum Chess protocol: it
 * exposes the full quantum option set (White quantum, QCE ply, Correct
 * measure eval, native measurement reporting), which UCI lacks.
 *
 * Asyncify constraint: one engine per process. Pass `useWorker: true` to
 * NodeXBoardAdapter to put the WASM in a node `worker_thread` instead,
 * which lets the engine be terminated and respawned without restarting
 * the host process (used by tools/puzzle-discovery/ for wedge recovery).
 */

export type { EffectiveOptions } from "./adapters/xboard-driver";
export { NodeXBoardAdapter, type EngineClock, type NodeXBoardAdapterOptions, type XBoardSearchStats } from "./adapters/node-xboard-adapter";

// Many matches at once across worker threads, each with its own engine.
export { playMatchesInParallel, type MatchJob, type MatchJobOptions, type MatchJobResult, type ParallelMatchOptions } from "./parallel-matches";

// The reference bot: one pinned aqaqaq build at a fixed depth and seed.
export {
  REFERENCE_BOT_BUILD,
  REFERENCE_BOT_DEPTHS,
  REFERENCE_BOT_POLICY,
  createReferenceBot,
  verifyReferenceBotBuild,
  type ReferenceBotOptions,
} from "./reference-bot";
export { REFERENCE_BOT_STRENGTH } from "./reference-bot-strength";

// The line protocol other languages (the Python package) drive the SDK through.
export { BridgeRequestError, BridgeSession, serveBridge, type BridgeErrorCode, type BridgeReply } from "./bridge";

// The check against the SDK specification's test vectors (the package's reference folder).
export { TEST_VECTORS_FORMAT, checkTestVectors, type BridgeLine, type BridgeRecordLine, type TestVectorMismatch, type TestVectorsFile } from "./test-vectors";
