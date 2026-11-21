#!/usr/bin/env npx tsx
/**
 * Writes THIRD-PARTY-NOTICES.md: the copyright and license text owed for the
 * open-source code inside the engines this package ships.
 *
 * The list is the one the Quantum Chess app ships its own notices from
 * (apps/web/thirdParty/notices.ts in the monorepo). A test there fails when a
 * wasm build compiles a native dependency the list doesn't account for, so the
 * engines copied here and their notices come from one reviewed place.
 * sync-from-monorepo.sh runs this after it copies the engines.
 *
 * Usage: npx tsx scripts/third-party-notices.ts [/path/to/quantum-chess/web-native]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface Component {
  name: string;
  copyright: string[];
  licenseFile: string;
  note?: string;
  files: RegExp[];
}

const SDK = resolve(fileURLToPath(import.meta.url), "../..");
// The monorepo is expected beside this repository unless an argument or MONO names it.
const MONO = process.argv[2] ?? process.env.MONO ?? resolve(SDK, "../quantum-chess/web-native");
const WEB_NOTICES = resolve(MONO, "apps/web/thirdParty");

const matches = (c: Component, path: string) => c.files.some((r) => r.test(path));

/**
 * Each engine file this repository holds, with the path the app serves the
 * same file at, which is what the app's list is keyed by.
 */
const AQAQAQ_WASM = "ai/aqaqaq-0.wasm";
const AQAQAQ_LOADER = "ai/aqaqaq-0.js";
const QC_GAME_WASM = "assets/qc-game-0.wasm";

const SHIPPED: { here: string[]; has: (c: Component) => boolean }[] = [
  { here: ["ai/aqaqaq-*.wasm"], has: (c) => matches(c, AQAQAQ_WASM) },
  { here: ["ai/aqaqaq-*.js"], has: (c) => matches(c, AQAQAQ_LOADER) },
  { here: ["dist/wasm/qc-game.wasm", "src/quantum/wasm/qc-game.wasm"], has: (c) => matches(c, QC_GAME_WASM) },
  // The app bundles qc-game's loader into its own JavaScript, so its list has
  // no path for it. Here the loader is a file. It holds what an Emscripten
  // loader holds and the engine beside it also holds: the Emscripten runtime.
  {
    here: ["dist/wasm/qc-game.js", "src/quantum/wasm/qc-game.js"],
    has: (c) => matches(c, AQAQAQ_LOADER) && matches(c, QC_GAME_WASM),
  },
];

async function main() {
  const { COMPONENTS } = (await import(resolve(WEB_NOTICES, "notices.ts"))) as { COMPONENTS: Component[] };

  for (const s of SHIPPED) {
    if (!COMPONENTS.some(s.has)) throw new Error(`the app's list has no component for ${s.here.join(", ")}`);
  }

  const out: string[] = [
    "# Third-party notices",
    "",
    "The engines in this package, and the JavaScript loaders beside them, include",
    "the open-source code listed here. Each entry names the files it is in, its",
    "copyright and its license. The Quantum Native Engine License in",
    "[LICENSE.md](LICENSE.md) does not limit the rights these licenses give you.",
    "",
    "`scripts/third-party-notices.ts` writes this file from the list the Quantum",
    "Chess app ships its own notices from. Change it there.",
  ];

  for (const c of COMPONENTS) {
    const here = SHIPPED.filter((s) => s.has(c)).flatMap((s) => s.here);
    if (here.length === 0) continue;
    const text = readFileSync(resolve(WEB_NOTICES, "licenses", c.licenseFile), "utf8").trimEnd();
    if (text.includes("```")) throw new Error(`${c.licenseFile} holds a code fence`);
    out.push(
      "",
      `## ${c.name.replace(/ \(.*\)$/, "")}`,
      "",
      `In: ${here.map((p) => `\`${p}\``).join(", ")}`,
      "",
      ...c.copyright,
    );
    if (c.note) out.push("", c.note);
    out.push("", "```text", text, "```");
  }

  writeFileSync(resolve(SDK, "THIRD-PARTY-NOTICES.md"), out.join("\n") + "\n");
  console.log(`THIRD-PARTY-NOTICES.md: ${out.filter((l) => l.startsWith("## ")).map((l) => l.slice(3)).join(", ")}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
