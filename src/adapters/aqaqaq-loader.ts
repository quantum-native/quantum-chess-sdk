/**
 * Loads the aqaqaq Emscripten WASM module in an isolated Node vm context.
 *
 * Why this exists: the Emscripten glue references `require`, `__dirname`,
 * `__filename`, and defines `AqaqaqModule` as a global. If multiple adapter
 * instances all eval the glue into `globalThis`, they clobber each other's
 * symbols and create a hang on the second instance's second move.
 *
 * Solution: each call to `loadAqaqaqModule` creates a fresh `vm.Context` with
 * its own copy of those globals, evals the glue inside that context, and
 * pulls out the resulting `AqaqaqModule` factory. Multiple instances are now
 * fully isolated.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { createContext, runInContext } from "node:vm";

/** The parts of the aqaqaq Emscripten module the adapters call. */
export interface AqaqaqModule {
  ccall?: (
    name: string,
    returnType: string,
    argTypes: string[],
    args: unknown[],
    opts?: { async?: boolean },
  ) => unknown;
  callMain?: (args: string[]) => void;
  _main?: (argc: number, argv: number) => number;
  feedStdin?: (line: string) => void;
}

export type AqaqaqModuleFactory = (options: {
  locateFile: (path: string) => string;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
  noInitialRun: boolean;
  noExitRuntime: boolean;
}) => Promise<AqaqaqModule>;

export interface LoadedAqaqaq {
  /** The Emscripten module instance after factory({...}) resolves. */
  module: AqaqaqModule;
  /** Resolved path to the .wasm binary that was loaded. */
  wasmPath: string;
}

export interface AqaqaqLoadOptions {
  /** Print callback for engine stdout (UCI/xboard responses). */
  print: (text: string) => void;
  /** PrintErr callback for engine stderr. Defaults to no-op. */
  printErr?: (text: string) => void;
}

/**
 * The one aqaqaq build in `wasmDir`: its .js glue and .wasm binary, paired by
 * the content hash in their names. Glue from one build does not drive another
 * build's binary, and packages/qc-ai-wasm/dist used to keep forty builds side
 * by side, so a directory holding more than one is refused rather than
 * guessed at. build.sh prunes the old ones.
 */
export function findAqaqaqFiles(wasmDir: string): { jsGluePath: string; wasmPath: string } {
  const hashes = (ext: "js" | "wasm") =>
    new Set(
      readdirSync(wasmDir)
        .map((f) => /^aqaqaq-([0-9a-f]+)\.(js|wasm)$/.exec(f))
        .filter((m): m is RegExpExecArray => m !== null && m[2] === ext)
        .map((m) => m[1]),
    );
  const glue = hashes("js");
  const builds = [...hashes("wasm")].filter((hash) => glue.has(hash)).sort();
  if (builds.length === 0) {
    throw new Error(`Could not find a matching aqaqaq-<hash>.wasm and aqaqaq-<hash>.js in ${wasmDir}`);
  }
  if (builds.length > 1) {
    throw new Error(
      `${wasmDir} holds ${builds.length} aqaqaq builds (${builds.join(", ")}); keep one. ` +
        "packages/qc-ai-wasm/build.sh prunes the old ones.",
    );
  }
  return {
    jsGluePath: resolve(wasmDir, `aqaqaq-${builds[0]}.js`),
    wasmPath: resolve(wasmDir, `aqaqaq-${builds[0]}.wasm`),
  };
}

/**
 * Load the Emscripten JS glue in an isolated Node vm context and instantiate
 * the WASM module. Each call returns a fully independent module that does not
 * share globals with any other call.
 */
export async function loadAqaqaqModule(
  wasmDir: string,
  options: AqaqaqLoadOptions
): Promise<LoadedAqaqaq> {
  const { jsGluePath, wasmPath } = findAqaqaqFiles(wasmDir);

  const jsText = readFileSync(jsGluePath, "utf-8");
  const patchedJs = jsText
    .replace(/import\.meta\.url/g, JSON.stringify("file://" + jsGluePath))
    .replace(/\bexport\s+default\s+\w+\s*;?/g, "");

  // Build a per-instance vm context. Provide the Node globals the Emscripten
  // glue expects. Node built-ins (Promise, Buffer, console, setTimeout, etc.)
  // are wired by passing globalThis members the glue may touch.
  const sandbox: Record<string, unknown> = {
    require: createRequire(jsGluePath),
    __dirname: resolve(wasmDir),
    __filename: jsGluePath,
    // Node globals the Emscripten glue uses
    process,
    Buffer,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
    queueMicrotask,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    fetch: typeof fetch !== "undefined" ? fetch : undefined,
    WebAssembly,
    Atomics,
    SharedArrayBuffer,
    performance,
    // Placeholder for the factory we'll extract after eval
    AqaqaqModule: undefined as unknown
  };

  const context = createContext(sandbox);
  runInContext(patchedJs, context, { filename: jsGluePath });

  const factory = sandbox.AqaqaqModule as AqaqaqModuleFactory;
  if (typeof factory !== "function") {
    throw new Error("AqaqaqModule factory not found after vm eval");
  }

  const module = await factory({
    locateFile: (path: string): string => {
      if (path.endsWith(".wasm")) return wasmPath;
      return resolve(wasmDir, path);
    },
    print: options.print,
    printErr: options.printErr ?? (() => {}),
    noInitialRun: true,
    noExitRuntime: true,
  });

  return { module, wasmPath };
}
