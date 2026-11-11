/**
 * SHA-256 of the qc-game.wasm this package ships (src/wasm). A paper's method
 * section can name the engine by it, and the rules paper's reference games
 * name the build they were exported on the same way. The engine-copies test
 * fails until this matches the built binary, so a rebuild must update it.
 */
export const QC_GAME_WASM_SHA256 = "53bcb4fd50fe9c2a9c744b18b15dbb33d0fb26e6e6dcd7261682acf665c5ad1d";
