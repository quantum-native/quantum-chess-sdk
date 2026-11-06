import { QC_PGN_FORMAT_VERSION, QC_RULES_VERSION } from "./core";
import { QC_GAME_WASM_SHA256 } from "./quantum";

/** What this build implements, in one place a paper's method section can cite. */
export interface SdkSpec {
  /** Quantum Chess rules version the engine and move generator follow. */
  rulesVersion: string;
  /** Quantum Chess PGN format version the record reader and writer follow. */
  pgnFormatVersion: string;
  /** SHA-256 of the engine binary this build runs. */
  engineSha256: string;
}

export const SDK_SPEC: SdkSpec = Object.freeze({
  rulesVersion: QC_RULES_VERSION,
  pgnFormatVersion: QC_PGN_FORMAT_VERSION,
  engineSha256: QC_GAME_WASM_SHA256,
});
