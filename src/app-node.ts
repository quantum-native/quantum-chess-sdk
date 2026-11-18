/**
 * The `./app/node` entry: the Node-only part of `./app`, for the game's
 * tools. Like `./app`, it is outside the SDK's semver promise and its
 * specification.
 *
 * NodeXBoardAdapter runs an aqaqaq engine build from a folder over xboard.
 * Asyncify allows one engine per process; pass `useWorker: true` to put the
 * WASM in a worker thread, which lets the engine be terminated and respawned
 * without restarting the process (tools/puzzle-discovery/ uses it for wedge
 * recovery).
 */

export type { EffectiveOptions } from "./adapters/xboard-driver";
export { NodeXBoardAdapter, type EngineClock, type NodeXBoardAdapterOptions, type XBoardSearchStats } from "./adapters/node-xboard-adapter";
