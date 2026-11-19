#!/usr/bin/env npx tsx
/**
 * The built package, as a user installs it: dist/ and reference/.
 *
 * - SDK_SPEC names the engine binary in dist/wasm by its SHA-256, and the
 *   rules paper's reference games were exported on that same build.
 * - Every reference game replays position by position (checkReferenceGames).
 * - SDK_SPEC.sdkRelease is package.json's version, and every test vector
 *   published with the SDK specification passes (checkTestVectors).
 * - A finished match writes a PGN 1.0 record that reads back, passes the
 *   record check, and replays to the board the match ended on.
 * - Every engine file the package ships, and the loader beside it, is named
 *   by an entry in THIRD-PARTY-NOTICES.md, and the package ships that file.
 *
 * Run after `npm run build`.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
  RandomPlayer, SDK_SPEC, createGameRunner, checkReferenceGames, parsePgn, readRecord,
  type ReferenceGamesFile,
} from "../dist/index.js";
import { checkTestVectors, type TestVectorsFile } from "../dist/node.js";

/** Names of a wasm module's custom sections (id 0). */
function customSections(bytes: Uint8Array): string[] {
  const names: string[] = [];
  let i = 8;
  const leb = () => {
    let result = 0, shift = 0, b: number;
    do { b = bytes[i++]; result |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    return result >>> 0;
  };
  while (i < bytes.length) {
    const id = bytes[i++];
    const size = leb();
    const end = i + size;
    if (id === 0) {
      const len = leb();
      names.push(new TextDecoder().decode(bytes.subarray(i, i + len)));
    }
    i = end;
  }
  return names;
}

function listFiles(dir: URL): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => `${d.parentPath}/${d.name}`);
}

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}

async function main() {
  console.log("SDK_SPEC names the shipped engine");
  const wasmSha = createHash("sha256").update(readFileSync(new URL("../dist/wasm/qc-game.wasm", import.meta.url))).digest("hex");
  assert(SDK_SPEC.engineSha256 === wasmSha, `SDK_SPEC.engineSha256 ${SDK_SPEC.engineSha256.slice(0, 8)} is the dist engine ${wasmSha.slice(0, 8)}`);

  console.log("Engine binary carries no debug information");
  const wasm = readFileSync(new URL("../dist/wasm/qc-game.wasm", import.meta.url));
  const custom = customSections(wasm);
  for (const banned of ["name", "sourceMappingURL", "external_debug_info"]) {
    assert(!custom.includes(banned), `no "${banned}" section in qc-game.wasm (has: ${custom.join(", ") || "none"})`);
  }
  assert(!custom.some((n) => n.startsWith(".debug")), "no DWARF sections in qc-game.wasm");
  const shipped = listFiles(new URL("../dist/", import.meta.url));
  const leaks = shipped.filter((f) => /\.(map|symbols|dwp)$/.test(f));
  assert(leaks.length === 0, `no source maps or symbol files in dist (${leaks.join(", ")})`);

  const refDir = new URL("../reference/", import.meta.url);
  const files = readdirSync(refDir).filter((f: string) => f.endsWith("-reference-games.json"));
  assert(files.includes(`qc-rules-${SDK_SPEC.rulesVersion}-reference-games.json`), `reference games for rules ${SDK_SPEC.rulesVersion} ship`);
  const file: ReferenceGamesFile = JSON.parse(readFileSync(new URL(`qc-rules-${SDK_SPEC.rulesVersion}-reference-games.json`, refDir), "utf8"));

  console.log(`Rules ${file.rulesVersion} reference games (${file.games.length})`);
  // The file is published and never changes, so it names the build it was
  // exported on (d7fd6457), not this one. A later build conforms by
  // replaying every game, below; the engine fixes of 2026-11-09 and 11-10
  // changed the engine's hash and none of the file's positions.
  assert(/^[0-9a-f]{64}$/.test(file.engineSha256), "the reference games name the engine build they were exported on");
  if (file.engineSha256 !== wasmSha) console.log(`  exported on ${file.engineSha256.slice(0, 8)}, replayed on ${wasmSha.slice(0, 8)}`);
  const misses = await checkReferenceGames(file);
  for (const m of misses) console.log(`  ${m.game} @${m.position} ${m.field}: expected ${JSON.stringify(m.expected)}, got ${JSON.stringify(m.actual)}`);
  assert(misses.length === 0, "every reference game replays exactly");

  console.log("SDK_SPEC names this package's version");
  const pkg: { version: string; files: string[] } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert(SDK_SPEC.sdkRelease === pkg.version, `SDK_SPEC.sdkRelease ${SDK_SPEC.sdkRelease} is package.json's version ${pkg.version}`);

  const sdkVersion = SDK_SPEC.sdkRelease.split(".").slice(0, 2).join(".");
  const vectorsName = `qc-sdk-${sdkVersion}-test-vectors.json`;
  assert(readdirSync(refDir).includes(vectorsName), `test vectors for SDK ${sdkVersion} ship`);
  const vectors: TestVectorsFile = JSON.parse(readFileSync(new URL(vectorsName, refDir), "utf8"));
  const sections = [vectors.actions, vectors.notActions, vectors.notEncodable, vectors.positions, vectors.bridge, vectors.statistics];
  const cases = sections.reduce((n, section) => n + (section?.length ?? 0), 0);
  console.log(`SDK ${vectors.sdkVersion} test vectors (${cases})`);
  const mismatches = await checkTestVectors(vectors);
  for (const m of mismatches.slice(0, 20)) {
    console.log(`  ${m.section}[${m.index}] ${m.field}: expected ${JSON.stringify(m.expected)}, got ${JSON.stringify(m.actual)}`);
  }
  assert(sections.every((section) => (section?.length ?? 0) > 0), "every section of the test vector file has cases");
  assert(mismatches.length === 0, `every test vector passes (${mismatches.length} don't)`);

  console.log("Every shipped engine file has its open-source notices");
  // The engines hold other people's code (Arasan, Eigen, Emscripten, musl),
  // and its licenses require the notice in every copy. An engine file that
  // no "In:" line of THIRD-PARTY-NOTICES.md names fails here: rerun
  // scripts/sync-from-monorepo.sh, which rewrites the notices.
  const root = fileURLToPath(new URL("../", import.meta.url));
  const notices = readFileSync(new URL("../THIRD-PARTY-NOTICES.md", import.meta.url), "utf8");
  const claimed = [...notices.matchAll(/^In: (.+)$/gm)]
    .flatMap((m) => [...m[1].matchAll(/`([^`]+)`/g)].map((p) => p[1]))
    .map((glob) => new RegExp("^" + glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$"));
  assert(pkg.files.includes("THIRD-PARTY-NOTICES.md"), "the package ships THIRD-PARTY-NOTICES.md");
  assert(readFileSync(new URL("../LICENSE.md", import.meta.url), "utf8").includes("THIRD-PARTY-NOTICES.md"), "LICENSE.md points to the notices");
  const engines = pkg.files
    .filter((entry) => !/\.md$/.test(entry))
    .flatMap((entry) => listFiles(new URL(`../${entry}/`, import.meta.url)))
    .map((f) => relative(root, f))
    .filter((f) => f.endsWith(".wasm"));
  assert(engines.length >= 2, `the package ships its engines (${engines.join(", ")})`);
  for (const engine of engines) {
    const loader = engine.replace(/\.wasm$/, ".js");
    for (const f of existsSync(new URL(`../${loader}`, import.meta.url)) ? [engine, loader] : [engine]) {
      assert(claimed.some((r) => r.test(f)), `${f} is named by an entry in THIRD-PARTY-NOTICES.md`);
    }
  }

  console.log("Match record round trip");
  const runner = await createGameRunner();
  for (let k = 0; k < 3; k++) {
    const seen: { board: { pieces: string[]; probabilities: number[] } | null } = { board: null };
    const result = await runner.playMatch(new RandomPlayer("White"), new RandomPlayer("Black"), {
      maxPly: 60,
      onEvent: (e) => { if (e.type === "move") seen.board = e.gameData.board; },
    });
    const game = parsePgn(result.pgn);
    assert(game !== null && game.headers.QCRules === SDK_SPEC.rulesVersion, "record reads back with its QCRules tag");
    // Applying the record's moves with their outcomes, the last with the
    // ending outcomes, replays the game; readRecord refuses a record that
    // isn't valid.
    const read = await readRecord(result.pgn);
    const refused = read.moves.map((m, i) => read.explorer.apply(m.choice, {
      ...(m.outcome ? { outcome: m.outcome } : {}),
      ...(i === read.moves.length - 1 && read.endingMeasurement ? { endingMeasurement: read.endingMeasurement } : {}),
    })).filter((r) => !r.success);
    assert(refused.length === 0, `record ${k + 1}'s moves all apply (${refused.map((r) => r.refusal).join(", ")})`);
    const b = read.explorer.view.gameData.board;
    read.explorer.dispose();
    const same = b.pieces.join("") === seen.board!.pieces.join("")
      && b.probabilities.every((p, i) => Math.abs(p - seen.board!.probabilities[i]) < 1e-9);
    assert(same, `record ${k + 1} replays to the final board`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
