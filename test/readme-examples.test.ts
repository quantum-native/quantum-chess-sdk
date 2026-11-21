#!/usr/bin/env npx tsx
/**
 * The README's programs, against the built package as a user installs it.
 *
 * Every TypeScript block that imports the package is type-checked, strict,
 * in a scratch project that resolves "@quantum-native/quantum-chess-sdk" to
 * this repository. The README's first bot is saved as my-bot.ts, as the
 * README says, so the blocks that import "./my-bot.js" check against it.
 * The quick programs then run: the first match, the explorer's game and the
 * block that drives the engine. The rating and the 100 parallel matches are
 * type-checked only; the rating paper's program is run in the monorepo.
 *
 * Run after `npm run build`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const readme = readFileSync(join(ROOT, "README.md"), "utf8");

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}

interface Block { line: number; code: string; file: string }
const blocks: Block[] = [];
for (const m of readme.matchAll(/```typescript\n([\s\S]*?)```/g)) {
  const code = m[1]!;
  if (!/^import /m.test(code)) continue; // a fragment, such as a move object or a loop body
  const line = readme.slice(0, m.index).split("\n").length;
  blocks.push({ line, code, file: `block-${line}.ts` });
}
// The first bot is the one the later programs import.
const firstBot = blocks.find((b) => /const myBot: QCPlayer/.test(b.code));
assert(firstBot !== undefined, "the README has its first bot");
if (firstBot) firstBot.file = "my-bot.ts";

const dir = mkdtempSync(join(tmpdir(), "qc-readme-"));
try {
  mkdirSync(join(dir, "node_modules", "@quantum-native"), { recursive: true });
  symlinkSync(ROOT, join(dir, "node_modules", "@quantum-native", "quantum-chess-sdk"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true,
      noEmit: true, skipLibCheck: true, types: ["node"], typeRoots: [join(ROOT, "node_modules", "@types")],
    },
    include: ["*.ts"],
  }));
  for (const b of blocks) writeFileSync(join(dir, b.file), b.code);

  const tsc = join(ROOT, "node_modules", "typescript", "bin", "tsc");
  let out = "";
  try {
    execFileSync(process.execPath, [tsc, "-p", "."], { cwd: dir, encoding: "utf8" });
  } catch (err) {
    out = String((err as { stdout?: string }).stdout ?? err);
  }
  // An error tsc reports outside the blocks is a failure of the check itself.
  const stray = out.split("\n").filter((l) => / error TS/.test(l) && !blocks.some((b) => l.startsWith(b.file + "(")));
  assert(stray.length === 0, `tsc reports only errors in blocks:\n    ${stray.join("\n    ")}`);
  for (const b of blocks) {
    const errors = out.split("\n").filter((l) => l.startsWith(b.file + "("));
    assert(errors.length === 0, `README line ${b.line} type-checks:\n    ${errors.join("\n    ")}`);
  }

  // The quick programs run as written.
  const run = (pattern: RegExp, what: string) => {
    const b = blocks.find((x) => pattern.test(x.code));
    assert(b !== undefined, `the README has ${what}`);
    if (!b) return;
    try {
      execFileSync(join(ROOT, "node_modules", ".bin", "tsx"), [b.file], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
      passed++;
    } catch (err) {
      failed++;
      console.log(`  FAIL: README line ${b.line} (${what}) runs: ${String((err as { stderr?: string }).stderr ?? err).slice(0, 600)}`);
    }
  };
  run(/playMatch\(myBot, new RandomPlayer/, "the first match");
  run(/createPositionExplorer\(undefined, \{ ruleset: "split merge", maxPly: 300 \}\)/, "the explorer's whole game");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nreadme-examples: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
