/**
 * SHA-256 of the qc-game.wasm this package ships (src/wasm). A paper's method
 * section can name the engine by it, and the rules paper's reference games
 * name the build they were exported on the same way. The engine-copies test
 * fails until this matches the built binary, so a rebuild must update it.
 */
export const QC_GAME_WASM_SHA256 = "d7fd6457038289d370d972fa1b17c54d8e8ff94c51fe36511cef26137d11084b";
