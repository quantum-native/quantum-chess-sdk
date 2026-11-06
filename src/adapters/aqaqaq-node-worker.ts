/**
 * Node worker_threads bridge for the aqaqaq WASM engine.
 *
 * Each engine instance runs in its own Worker thread with its own event
 * loop. This prevents Asyncify starvation when multiple engines run in
 * the same Node process (e.g., head-to-head matches).
 *
 * Protocol: same postMessage protocol as the browser's aqaqaq-worker.ts,
 * plus the clock the engine reads:
 *   parent → worker:  { type: "init", jsGluePath, wasmPath, clock }
 *   parent → worker:  { type: "uci-in", line }
 *   worker → parent:  { type: "ready" }
 *   worker → parent:  { type: "uci-out", line }
 *   worker → parent:  { type: "stderr-out", line }
 *   worker → parent:  { type: "error", message }
 */
import { parentPort } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { createContext, runInContext } from "node:vm";
// Types only: this file runs under Node's own type stripping, which cannot
// resolve an extensionless import of a value. The parent finds the build
// (findAqaqaqFiles) and sends both paths in the init message.
import type { AqaqaqModule, AqaqaqModuleFactory } from "./aqaqaq-loader";

let Module: AqaqaqModule | null = null;

/**
 * A thrown value as readable text. With -fwasm-exceptions a C++ exception
 * that reaches JS is a WebAssembly.Exception, not an Error: it has no
 * message, and String gives "[object WebAssembly.Exception]". It carries a
 * stack when the runtime recorded one. A copy of the app worker's
 * describeThrown: this file can import no values (see above).
 */
function describeThrown(err: unknown): string {
  if (err instanceof Error) return err.message + (err.stack ? "\n" + err.stack : "");
  if (typeof err === "object" && err !== null) {
    const stack = (err as { stack?: unknown }).stack;
    // "[object WebAssembly.Exception]" names the kind; V8 starts the stack
    // of a non-Error with a bare "Error" or "Error: " line.
    const name = Object.prototype.toString.call(err).slice(8, -1);
    if (typeof stack === "string" && stack) return `${name}\n${stack.replace(/^Error:? *\n/, "")}`;
  }
  return String(err);
}

/** "wall" is the host clock; "thread-cpu" is this thread's CPU time (see init). */
type EngineClock = "wall" | "thread-cpu";

/** This thread's user + system CPU time, ms. */
function threadCpuMs(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

async function init(jsGluePath: string, wasmPath: string, clock: EngineClock) {
  try {
    const wasmDir = dirname(jsGluePath);
    const jsText = readFileSync(jsGluePath, "utf-8");
    const patchedJs = jsText
      .replace(/import\.meta\.url/g, JSON.stringify("file://" + jsGluePath))
      .replace(/\bexport\s+default\s+\w+\s*;?/g, "");

    const sandbox: Record<string, unknown> = {
      require: createRequire(jsGluePath),
      __dirname: wasmDir,
      __filename: jsGluePath,
      process, Buffer, console, setTimeout, clearTimeout,
      setInterval, clearInterval, setImmediate, clearImmediate,
      queueMicrotask, URL, URLSearchParams, TextEncoder, TextDecoder,
      fetch: typeof fetch !== "undefined" ? fetch : undefined,
      WebAssembly, Atomics, SharedArrayBuffer,
      // The engine times its search by std::chrono's steady clock, which the
      // glue reads from performance.now(). On "thread-cpu" that is this
      // thread's CPU time, so a search on a busy machine gets the same work
      // for its `st` as on an idle one. Every build reads it the same way.
      performance: clock === "thread-cpu" ? { now: threadCpuMs } : performance,
      AqaqaqModule: undefined as unknown
    };

    const context = createContext(sandbox);
    runInContext(patchedJs, context, { filename: jsGluePath });

    const factory = sandbox.AqaqaqModule as AqaqaqModuleFactory;
    if (typeof factory !== "function") throw new Error("AqaqaqModule factory not found");

    Module = await factory({
      locateFile: (path: string) => path.endsWith(".wasm") ? wasmPath : resolve(wasmDir, path),
      print: (text: string) => parentPort!.postMessage({ type: "uci-out", line: text }),
      printErr: (text: string) => parentPort!.postMessage({ type: "stderr-out", line: text }),
      noInitialRun: true,
      noExitRuntime: true,
    });

    // Start the engine's main loop
    if (typeof Module.ccall === "function") {
      Module.ccall("main", "number", ["number", "number"], [0, 0], { async: true });
    } else if (typeof Module.callMain === "function") {
      Module.callMain([]);
    }

    parentPort!.postMessage({ type: "ready" });
  } catch (err) {
    parentPort!.postMessage({ type: "error", message: describeThrown(err) });
  }
}

type ParentMessage =
  | { type: "init"; jsGluePath: string; wasmPath: string; clock?: EngineClock }
  | { type: "uci-in"; line: string };

parentPort!.on("message", (msg: ParentMessage) => {
  switch (msg.type) {
    case "init":
      init(msg.jsGluePath, msg.wasmPath, msg.clock ?? "wall");
      break;
    case "uci-in":
      Module?.feedStdin?.(msg.line);
      break;
  }
});
