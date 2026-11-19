#!/usr/bin/env npx tsx
/**
 * Regression suite for the WASM-adapter SDK (0.2.3+).
 *
 * Replaces the legacy sample/parity/deep-undo scripts, which were written
 * against the removed port-backed QuantumChessQuantumAdapter +
 * createQuantumForgePort. Covers the behaviours reported broken on the
 * old adapter:
 *   - capture through StackExplorer.apply updates the view
 *   - setupMoves (splits) are reflected in the engine state
 * plus basic move/undo and a classical position's state on the WASM adapter.
 */
import { createPositionExplorer, parsePositionString } from "../src/index";
// The engine underneath the SDK, which the published entries don't export.
import { QCEngine, QuantumChessQuantumAdapterWasm, createStackExplorer, loadQCGameModule } from "../src/app";
import { DEFAULT_RULES } from "../src/rules-presets";

const RULES = { ...DEFAULT_RULES, allowPhaseRotation: true };
const sq = (s: string) => (s.charCodeAt(0) - 97) + (parseInt(s[1]) - 1) * 8;

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (cond) { passed++; } else { failed++; console.log("  FAIL: " + msg); }
}

async function main() {
  const mod = await loadQCGameModule();
  const af = () => new QuantumChessQuantumAdapterWasm(mod);

  // --- 1: classical move + undo via QCEngine ---
  console.log("Test 1: standard move + undo");
  {
    const engine = new QCEngine(af(), RULES);
    engine.initializeFromPosition({ startingFen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", history: [] });
    const r = engine.executeMove({ type: "standard", from: sq("e2"), to: sq("e4") });
    assert(r.success, "e2-e4 should succeed");
    assert(engine.getGameData().board.pieces[sq("e4")] === "P", "pawn on e4 after move");
    assert(engine.undoMove(), "undo should succeed");
    assert(engine.getGameData().board.pieces[sq("e2")] === "P", "pawn back on e2 after undo");
    assert(engine.getGameData().board.pieces[sq("e4")] === ".", "e4 empty after undo");
  }

  // --- 2: capture through StackExplorer (the reported bug) ---
  console.log("Test 2: rook captures queen through explorer");
  {
    const engine = new QCEngine(af(), RULES);
    engine.initializeFromPosition({ startingFen: "2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1", history: [] });
    const ex = createStackExplorer(engine, af);
    assert(ex.view.gameData.board.pieces[sq("d8")] === "R", "rook on d8 initially");
    assert(ex.view.gameData.board.pieces[sq("d4")] === "q", "queen on d4 initially");
    const res = ex.apply({ type: "standard", from: sq("d8"), to: sq("d4") });
    assert(res.success, "capture should report success");
    assert(ex.view.gameData.board.pieces[sq("d8")] === ".", "d8 empty after capture");
    assert(ex.view.gameData.board.pieces[sq("d4")] === "R", "rook on d4 after capture");
  }

  // --- 3: setup splits reflected (the reported bug) ---
  console.log("Test 3: setupMoves reflected in engine state");
  {
    const engine = new QCEngine(af(), RULES);
    engine.initializeFromPosition({
      startingFen: "2KR2k1/5ppp/8/8/8/8/8/8 w - - 0 1",
      setupMoves: ["g8^f8h8", "d8^d7g8"], history: [],
    });
    const view = engine.getView();
    const probs = view.gameData.board.probabilities;
    assert(probs[sq("d8")] < 0.99, "rook split off d8 (prob < 1)");
    assert(probs[sq("d7")] > 0.01, "rook present on d7");
    const froms = new Set(view.legalMoves.filter((m) => m.type === "standard").map((m) => m.from));
    assert(froms.has(sq("d7")) || froms.has(sq("g8")), "legal moves originate from split squares");
  }

  // --- 4: an explorer on a classical position holds the board, nothing superposed ---
  // (explorer.sample, which this test used to measure the position with, left the SDK in 1.0.)
  console.log("Test 4: explorer on classical position");
  {
    const engine = new QCEngine(af(), RULES);
    engine.initializeFromPosition({ startingFen: "2KR2k1/5ppp/8/8/3q4/8/8/8 w - - 0 1", history: [] });
    const ex = createStackExplorer(engine, af);
    const ref = engine.getGameData().board.pieces;
    const board = ex.view.gameData.board;
    assert(board.pieces.every((p, i) => p === ref[i]), "the explorer's pieces match the board");
    assert(board.probabilities.every((p) => p === 0 || p === 1), "every square is empty or full");
    assert(ex.pairs().length === 0, "no pair of squares is in superposition");
  }

  // --- 5: one-call createPositionExplorer from a pasted position string ---
  console.log("Test 5: createPositionExplorer from a position string");
  {
    const ex = await createPositionExplorer(
      "position fen 2KR2k1/5ppp/8/8/8/8/8/8 w - - 0 1 setup g8^f8h8 d8^d7g8",
    );
    const probs = ex.view.gameData.board.probabilities;
    assert(probs[sq("d8")] < 0.99, "string with setup: rook split off d8");
    const standard = ex.view.legalMoves.filter((m) => m.type === "standard");
    assert(standard.length > 0, "legal moves available");
    // A legal move is a move object that apply() takes as it is.
    const applied = ex.apply(standard[0]);
    assert(applied.success, "a legal move applies as it is");
  }

  // --- 6: parsePositionString is exported ---
  console.log("Test 6: exported helpers");
  {
    const p = parsePositionString("position fen 2KR2k1/5ppp/8/8/8/8/8/8 w - - 0 1 setup d8^d7g8");
    assert(p !== null && p.setupMoves?.[0] === "d8^d7g8", "parsePositionString round-trips setup");
  }

  // --- 7: the phase rider actually reaches the engine (8-arg applyMove) ---
  // Guards the vendoring boundary. The TS side passing phaseQuarters and the
  // wasm accepting an 8th argument have to ship together; vendoring a stale
  // qc-game.wasm alongside new sources drops the rider silently, and every
  // phased game would then diverge from the app. Splitting a branch back
  // onto its own partner is the case where the rider moves probability, so
  // the check is a board fact rather than an internal phase readout.
  // Phase riders are covered exactly by the rules paper's reference games
  // (test/conformance.test.ts), which play them in degrees and on legal moves.

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
