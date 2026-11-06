import { defineConfig } from "tsup";

// The quantum engine ships as an emscripten module: a JS loader
// (qc-game.js) plus a separate 3.2MB qc-game.wasm. The loader finds the
// wasm at runtime via `new URL('qc-game.wasm', import.meta.url)`, so the
// loader must NOT be bundled — keep it external and copy both files next
// to the built bundle so the relative URL resolves in the installed pkg.
// The Node entry's two worker scripts and the bridge are named entries so
// they land at the dist root under the names the code asks for:
// parallel-matches.ts and node-xboard-adapter.ts resolve
// "./parallel-match-worker.js" and "./aqaqaq-node-worker.js" next to the
// chunk that holds them, and the Python package runs dist/bridge-main.js.
export default defineConfig({
  entry: {
    index: "src/index.ts",
    node: "src/node.ts",
    "adapters/module-worker-runtime": "src/adapters/module-worker-runtime.ts",
    "parallel-match-worker": "src/parallel-match-worker.ts",
    "aqaqaq-node-worker": "src/adapters/aqaqaq-node-worker.ts",
    "bridge-main": "src/bridge-main.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  splitting: true,
  esbuildPlugins: [
    {
      name: "external-qc-game-wasm",
      setup(build) {
        // Any import of the emscripten loader stays external (unbundled).
        build.onResolve({ filter: /qc-game\.js$/ }, (args) => ({
          path: args.path,
          external: true,
        }));
      },
    },
  ],
  // Copy the engine payload next to the bundle. The bundled dynamic
  // import keeps the literal "./wasm/qc-game.js" specifier, which
  // resolves relative to the chunk that holds it (dist root).
  onSuccess:
    "mkdir -p dist/wasm && cp src/quantum/wasm/qc-game.js src/quantum/wasm/qc-game.wasm dist/wasm/",
});
