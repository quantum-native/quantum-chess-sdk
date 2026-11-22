#!/usr/bin/env npx tsx
/**
 * The README's programs, against the built package as a user installs it.
 *
 * Every TypeScript block that imports the package is type-checked, strict,
 * in a scratch project that resolves "@quantum-native/quantum-chess-sdk" to
 * this repository. The README's first bot is saved as my-bot.ts, as the
 * README says, so the blocks that import "./my-bot.js" check against it.
 * The quick programs then run: the first match, the explorer's game and the
 * block that drives the engine, and the Python README's rating recipe on one
 * opening. The rating and the 100 parallel matches are
 * type-checked only; the rating paper's program is run in the monorepo.
 *
 * Run after `npm run build`.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { connect } from "node:net";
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
  // The game's worked example prints the values its comments give.
  {
    const b = blocks.find((x) => /explorer\.apply\("b1\^a3c3"\)/.test(x.code));
    assert(b !== undefined, "the README has the worked split and capture");
    if (b) {
      let out = "";
      try {
        out = execFileSync(join(ROOT, "node_modules", ".bin", "tsx"), [b.file], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
      } catch (err) {
        out = String((err as { stderr?: string }).stderr ?? err);
      }
      const want = ["a3 0.50 c3 0.50", "pass probability 0.50", "c3-d5.m1 a3 0.00 d5 1.00", "c3-d5.m0 a3 1.00 c3 0.00 d5 1.00"];
      for (const line of want) assert(out.split("\n").includes(line), `the worked example prints "${line}":\n    ${out.slice(0, 400)}`);
    }
  }

  // The Python README's rating recipe, as written, in a folder with the package installed:
  // its server and its run, on one opening (two games).
  {
    const pyReadme = readFileSync(join(ROOT, "python", "README.md"), "utf8");
    const server = [...pyReadme.matchAll(/```python\n([\s\S]*?)```/g)].map((m) => m[1]!).find((c) => /HTTPServer/.test(c));
    const rate = [...pyReadme.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]!).find((c) => /rateAgainstReferenceBot/.test(c));
    assert(server !== undefined && rate !== undefined, "the Python README has the rating recipe's server and run");
    if (server && rate) {
      writeFileSync(join(dir, "bot_server.py"), server);
      writeFileSync(join(dir, "rate.mjs"), rate);
      const port = Number(/HTTPServer\(\("127\.0\.0\.1", (\d+)\)/.exec(server)?.[1]);
      const answers = () => new Promise<boolean>((done) => {
        const s = connect(port, "127.0.0.1", () => { s.end(); done(true); }).on("error", () => done(false));
      });
      // A server already on the port would answer in place of the recipe's.
      if (await answers()) throw new Error(`port ${port}, the Python recipe's, is in use; stop what holds it and run again`);
      const bot = spawn("python3", ["bot_server.py"], { cwd: dir, env: { ...process.env, PYTHONPATH: join(ROOT, "python", "src") }, stdio: ["ignore", "ignore", "pipe"] });
      let botErr = "";
      bot.stderr.on("data", (d) => { botErr += d; });
      try {
        const listening = async () => {
          for (let i = 0; i < 150; i++) {
            if (await answers()) return true;
            await new Promise((r) => setTimeout(r, 200));
          }
          return false;
        };
        assert(await listening(), `the recipe's server listens on port ${port}:\n    ${botErr.slice(0, 600)}`);
        let out = "";
        try {
          // Awaited, not synchronous, so the server's stderr keeps draining while the games play.
          out = (await promisify(execFile)(process.execPath, ["rate.mjs", "1"], { cwd: dir, encoding: "utf8", timeout: 600_000 })).stdout;
        } catch (err) {
          out = String((err as { stderr?: string }).stderr ?? err);
        }
        const pgn = (() => { try { return readFileSync(join(dir, "games.pgn"), "utf8"); } catch { return ""; } })();
        const seats = [...pgn.matchAll(/^\[(White|Black) "my-python-bot"\]$/gm)].map((m) => m[1]).sort();
        assert(JSON.stringify(seats) === '["Black","White"]', `the recipe's run records two games, one from each seat:\n    ${out.slice(0, 600)}\n    ${botErr.slice(0, 600)}`);
        const reasons = [...out.matchAll(/^\d+\/2: (?:white|black) \S+ (\S+)$/gm)].map((m) => m[1]);
        const byRules = ["king_capture", "measurement", "annihilation", "no_legal_move", "fifty_move", "repetition"];
        assert(reasons.length === 2 && reasons.every((r) => byRules.includes(r!)), `the recipe's two games end by the rules, not by the bot failing: ${reasons.join(", ")}\n    ${pgn.slice(-700)}\n    ${botErr.slice(0, 1500)}`);
        assert(/botDepth: 2/.test(out) && /standard: false/.test(out), `the recipe's run prints its report:\n    ${out.slice(0, 600)}`);
        assert(!/Traceback/.test(botErr), `the recipe's server answers every turn:\n    ${botErr.slice(0, 600)}`);
      } finally {
        bot.kill();
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nreadme-examples: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
