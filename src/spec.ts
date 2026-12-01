import { QC_PGN_FORMAT_VERSION, QC_RULES_VERSION } from "./core";
import { QC_GAME_WASM_SHA256 } from "./quantum";

import { BOT_PROTOCOL } from "./adapters/bot-protocol";
import { ACTION_VERSION, OBSERVATION_VERSION } from "./research/encoding";

/**
 * The SDK release this source is. The published package's version is the
 * same string: the publish repo's package test compares the two, so a
 * release can't ship under a number its own spec export doesn't report.
 */
export const SDK_RELEASE = "1.0.1";

/** Version of the bridge's line protocol (bridge.ts). A change that breaks a client is a new version. */
export const BRIDGE_PROTOCOL = 1;

/** What this build implements, in one place a paper's method section can cite. */
export interface SdkSpec {
  /** The SDK release, as the npm package's version. */
  sdkRelease: string;
  /** Quantum Chess rules version the engine and move generator follow. */
  rulesVersion: string;
  /** Quantum Chess PGN format version the record reader and writer follow. */
  pgnFormatVersion: string;
  /** SHA-256 of the engine binary this build runs, 64 lowercase hex digits. */
  engineSha256: string;
  /** Version of the observation planes (research/encoding.ts). */
  observationVersion: number;
  /** Version of the action index (research/encoding.ts). */
  actionVersion: number;
  /** Version of the bridge protocol. */
  bridgeProtocol: number;
  /** Version of the bot protocol (adapters/bot-protocol.ts), which the HTTP and WebSocket players speak. */
  botProtocol: number;
}

export const SDK_SPEC: SdkSpec = Object.freeze({
  sdkRelease: SDK_RELEASE,
  rulesVersion: QC_RULES_VERSION,
  pgnFormatVersion: QC_PGN_FORMAT_VERSION,
  engineSha256: QC_GAME_WASM_SHA256,
  observationVersion: OBSERVATION_VERSION,
  actionVersion: ACTION_VERSION,
  bridgeProtocol: BRIDGE_PROTOCOL,
  botProtocol: BOT_PROTOCOL,
});
