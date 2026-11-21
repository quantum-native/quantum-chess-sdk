#!/usr/bin/env npx tsx
/**
 * The built package's two entries, as a user installs them.
 *
 * - "." (dist/index.js) reaches no Node builtin through its static imports,
 *   so a browser bundler can take it.
 * - "./node" (dist/node.js) runs from the bundle: the reference bot finds
 *   its pinned engine in ai/ and its worker script beside the chunk,
 *   rateAgainstReferenceBot finds the openings in reference/,
 *   playMatchesInParallel finds its worker, and the bridge answers on a
 *   pipe.
 *
 * Run after `npm run build`. Kept short: one bot at depth 1.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SDK_SPEC, RandomPlayer, playMatch, readRecord } from "../dist/index.js";
import { REFERENCE_BOT_BUILD, createReferenceBot, playMatchesInParallel, rateAgainstReferenceBot } from "../dist/node.js";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}

/** Bare specifiers a module reaches through static imports, following relative ones. */
function staticImports(entry: string): Set<string> {
  const bare = new Set<string>();
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/^\s*(?:import|export)\s[^;]*?from\s*"([^"]+)"|^\s*import\s*"([^"]+)"/gm)) {
      const spec = m[1] ?? m[2];
      if (spec.startsWith(".")) visit(resolve(dirname(file), spec));
      else bare.add(spec);
    }
  };
  visit(entry);
  return bare;
}

async function main() {
  console.log('"." reaches no Node builtin');
  const builtins = new Set(builtinModules.flatMap((b) => [b, `node:${b}`]));
  const reached = [...staticImports(resolve(DIST, "index.js"))];
  const nodeOnly = reached.filter((s) => builtins.has(s) || builtins.has(s.split("/")[0]));
  assert(nodeOnly.length === 0, `dist/index.js imports no builtin (reaches ${nodeOnly.join(", ")})`);
  const nodeEntry = [...staticImports(resolve(DIST, "node.js"))];
  assert(nodeEntry.includes("worker_threads"), "the check sees builtins: dist/node.js reaches worker_threads");

  console.log("Reference bot from the bundle");
  assert(REFERENCE_BOT_BUILD.build.length === 8, "REFERENCE_BOT_BUILD names a build");
  const bot = createReferenceBot({ depth: 1 });
  try {
    const played = await playMatch(bot, new RandomPlayer("random"), { maxPly: 40 });
    console.log(`  ${played.moveHistory.length} plies, ${played.reason}, white ${played.moveHistory.filter((m, i) => i % 2 === 0).slice(0, 4).map((m) => m.moveString).join(" ")}`);
    assert(played.moveHistory.length > 0, `the bot played (${played.moveHistory.length} plies, ${played.reason})`);
    assert(played.reason !== "player_exception", `no player exception (${played.reason})`);
    let checked = true;
    try { (await readRecord(played.pgn)).explorer.dispose(); } catch { checked = false; }
    assert(checked, "its record reads back");
  } finally {
    bot.dispose();
  }

  console.log("rateAgainstReferenceBot from the bundle");
  {
    // A player that throws loses each match at once, so the 100 matches take seconds.
    const quiet = console.error;
    console.error = () => {};
    const rating = await rateAgainstReferenceBot({ name: "Failing", async chooseMove() { throw new Error("no move"); } })
      .finally(() => { console.error = quiet; });
    assert(rating.report.openings.count === 50 && rating.matches.length === 100, `it reads the 50 shipped openings and plays 100 matches (${rating.report.openings.count}, ${rating.matches.length})`);
    // The bot's settings, as the rating paper's Appendix declares them: a change here is a new rating version.
    const policy = { ponder: false, fixedDepthOnly: true, strict: true, kingGuard: true, guardTimeLimit: false, readsClock: false, quantumCutoff: 12, safetyCapMs: 1800000 };
    assert(JSON.stringify(rating.report.botPolicy) === JSON.stringify(policy), `the report's botPolicy is the paper's (${JSON.stringify(rating.report.botPolicy)})`);
    assert(rating.report.botBuild === REFERENCE_BOT_BUILD.build && rating.report.botDepth === 2 && rating.report.standard === true, `the report names the pinned build at the standard depth, standard (${rating.report.botBuild}, ${rating.report.botDepth}, ${rating.report.standard})`);
    assert(rating.counts.losses === 100 && rating.aborted === 0, `every match is a loss (${JSON.stringify(rating.counts)}, ${rating.aborted} aborted)`);
  }

  console.log("playMatchesInParallel from the bundle");
  const jobs = [0, 1, 2].map(() => ({ white: "random", black: "random", options: { maxPly: 30 } }));
  const results = await playMatchesInParallel(jobs, { players: new URL("./parallel-players.mjs", import.meta.url), workers: 2 });
  assert(results.length === 3 && results.every((r) => r.played && !r.error), `three games, no errors (${results.map((r) => r.error ?? r.played?.reason).join(", ")})`);

  console.log("Bridge on a pipe");
  const child = spawn(process.execPath, [resolve(DIST, "bridge-main.js")], { stdio: ["pipe", "pipe", "inherit"] });
  const reply = await new Promise<{ ok: boolean; result: { protocol: number } }>((done, fail) => {
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) done(JSON.parse(buf.slice(0, nl)));
    });
    child.on("error", fail);
    child.stdin.write(JSON.stringify({ id: 1, op: "hello", args: {} }) + "\n");
  });
  child.stdin.end();
  assert(reply.ok && reply.result.protocol === SDK_SPEC.bridgeProtocol, `hello answers protocol ${SDK_SPEC.bridgeProtocol}`);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
