"""The Python package against the SDK's bridge.

Runs against an installed SDK, or, when QC_SDK_BRIDGE is unset, against the
monorepo's TypeScript source through tsx:

    python3 -m unittest discover -s packages/qc-sdk/python/tests
"""

from __future__ import annotations

import os
import random
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "src"))

from quantum_chess_sdk import Bridge, BridgeError  # noqa: E402

SDK = HERE.parent.parent  # packages/qc-sdk in the monorepo, the root of the SDK repo
if "QC_SDK_BRIDGE" not in os.environ and "QC_SDK_DIR" not in os.environ:
    tsx = next((d / "node_modules" / ".bin" / "tsx" for d in [SDK, *SDK.parents] if (d / "node_modules" / ".bin" / "tsx").exists()), None)
    if tsx is None:
        raise SystemExit("no tsx found above the SDK source; set QC_SDK_BRIDGE or QC_SDK_DIR")
    os.environ["QC_SDK_BRIDGE"] = f"{tsx} {SDK / 'src' / 'bridge-main.ts'}"


class BridgeStartTest(unittest.TestCase):
    """A bridge that fails to start raises BridgeError and leaves no process behind."""

    def test_a_first_line_that_is_not_json(self) -> None:
        with self.assertRaises(BridgeError) as raised:
            Bridge(command=[sys.executable, "-c", "import sys; sys.stdin.readline(); print('not json', flush=True); sys.stdin.read()"])
        self.assertIn("isn't JSON", str(raised.exception))

    def test_a_process_that_exits_at_once(self) -> None:
        with self.assertRaises(BridgeError):
            Bridge(command=[sys.executable, "-c", "pass"])

    def test_another_protocol(self) -> None:
        reply = '{"id": 1, "ok": true, "result": {"protocol": 99}}'
        with self.assertRaises(BridgeError) as raised:
            Bridge(command=[sys.executable, "-c", f"import sys; sys.stdin.readline(); print('{reply}', flush=True); sys.stdin.read()"])
        self.assertIn("protocol 99", str(raised.exception))


class BridgeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.sdk = Bridge()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.sdk.close()

    def test_spec(self) -> None:
        self.assertEqual(self.sdk.spec["rulesVersion"], "1.0")
        self.assertEqual(self.sdk.spec["pgnFormatVersion"], "1.0")
        self.assertEqual(len(self.sdk.spec["engineSha256"]), 64)
        self.assertEqual(self.sdk.spec["sdkRelease"], "1.0.0")
        self.assertEqual(self.sdk.spec["bridgeProtocol"], 1)
        self.assertEqual((self.sdk.spec["observationVersion"], self.sdk.spec["actionVersion"]), (1, 1))

    def test_random_games_record_and_undo(self) -> None:
        rng = random.Random(3)
        for _ in range(3):
            env = self.sdk.env(ruleset="split merge", max_ply=80)
            start = env.state()
            obs = env.observe()
            self.assertEqual(len(obs), env.observation_size)
            plies = 0
            while not env.state().done:
                legal = env.legal_actions()
                self.assertEqual(legal, sorted(set(legal)))
                action = rng.choice(legal)
                odds = env.chance(action)
                r = env.step(action)
                plies += 1
                if odds is None:
                    self.assertFalse(r.was_measurement)
                else:
                    self.assertEqual(r.measurement_pass_probability, odds)
            self.assertIsNone(self.sdk.check_record(env.record(white="a", black="b")))
            for _ in range(plies):
                self.assertTrue(env.undo())
            self.assertFalse(env.undo())
            self.assertEqual(env.state().position, start.position)
            env.close()

    def test_fixed_outcome_and_refusals(self) -> None:
        env = self.sdk.env(start="position fen r3k3/8/8/8/1N6/8/8/R3K3 w - - 0 1 setup b4^a2c2")
        self.assertAlmostEqual(env.chance("a1-a8"), 0.5, places=12)
        self.assertFalse(env.step("a1-a8", outcome="m0").measurement_passed)
        env.undo()
        self.assertTrue(env.step("a1-a8", outcome="m1").measurement_passed)
        env.undo()
        self.assertEqual(self.code(lambda: env.step("e1-d1", outcome="m1")), "no_measurement")
        self.assertEqual(self.code(lambda: env.step("a1-h8")), "illegal_move")
        self.assertEqual(self.code(lambda: env.chance("a1-h8")), "illegal_move")
        self.assertEqual(self.code(lambda: env.step("a1-a8.m1")), "bad_move")
        self.assertEqual(self.code(lambda: env.step("a1-a8.m1", outcome="m1")), "bad_move")
        self.assertEqual(self.code(lambda: env.chance("a1-a8.m1")), "bad_move")
        self.assertEqual(self.code(lambda: env.step("zz")), "bad_move")
        self.assertEqual(env.state().plies_played, 0)
        pairs = env.pairs()
        self.assertEqual(len(pairs), 1)
        self.assertAlmostEqual(pairs[0]["p11"], 0.0, places=12)
        copy = env.clone()
        copy.step("e1-d1")
        self.assertEqual(env.state().plies_played, 0)
        self.assertEqual(copy.state().plies_played, 1)
        copy.close()
        env.close()
        env.close()  # a second close does nothing
        self.assertEqual(self.code(lambda: env.state()), "unknown_env")

    def test_certain_capture_and_game_over(self) -> None:
        env = self.sdk.env(start="position fen 4k3/8/8/8/8/8/p7/R3K3 w - - 0 1", max_ply=1)
        self.assertEqual(env.chance("a1-a2"), 1.0)
        self.assertEqual(self.code(lambda: env.step("a1-a2", outcome="m0")), "impossible_outcome")
        r = env.step("a1-a2")
        self.assertEqual((r.move, r.was_measurement, r.measurement_passed, r.truncated, r.reason), ("a1-a2.m1", True, True, True, "max_ply"))
        self.assertEqual(self.code(lambda: env.step("e8-e7")), "game_over")
        self.assertEqual(self.code(lambda: env.chance("e8-e7")), "game_over")
        env.close()

    def test_ending_given_record_read_and_bot_move(self) -> None:
        # Repetition measures the half king left on f3; the outcome 0 loses it.
        start = "position fen 4k3/8/8/8/8/r7/4K3/7N w - - 0 1 moves e2^d3f3 a3-d3.m1 h1-g3 e8-d8 g3-h1 d8-e8 h1-g3 e8-d8 g3-h1"
        f3 = 21
        env = self.sdk.env(start=start)
        self.assertEqual(env.bot_move(1), env.bot_move(1, seed=1))
        self.assertEqual(env.state().plies_played, 0)
        self.assertEqual(self.code(lambda: env.bot_move(0)), "bad_request")
        self.assertEqual(self.code(lambda: env.step("d8-e8", ending=[{"square": 20, "outcome": 0}])), "impossible_outcome")
        self.assertEqual(self.code(lambda: env.step("d8-d7", ending=[])), "no_measurement")
        r = env.step("d8-e8", ending=[{"square": f3, "outcome": 0}])
        self.assertEqual((r.result, r.reward, r.ending_measurement), ("black_win", 1, [{"square": f3, "outcome": 0}]))
        self.assertEqual(self.code(lambda: env.bot_move(1)), "game_over")
        record = self.sdk.read_record(env.record())
        self.assertEqual((record.start, record.ruleset), ("position fen 4k3/8/8/8/8/r7/4K3/7N w - - 0 1", "split merge"))
        self.assertEqual(record.moves[1].move, "a3-d3")
        self.assertEqual(record.moves[1].outcome, "m1")
        self.assertEqual(record.ending, [{"square": f3, "outcome": 0}])
        env.close()
        # Played back from what read_record gives, the record ends as it says.
        replay = self.sdk.env(start=record.start, ruleset=record.ruleset)
        for i, m in enumerate(record.moves):
            last = i == len(record.moves) - 1
            r = replay.step(m.action if m.action is not None else m.move, outcome=m.outcome, ending=record.ending if last else None)
        self.assertEqual(r.result, "black_win")
        replay.close()
        self.assertEqual(self.code(lambda: self.sdk.read_record("garbage")), "bad_start")

    def test_bad_ruleset_and_unknown_env(self) -> None:
        self.assertEqual(self.code(lambda: self.sdk.env(ruleset="merge split")), "bad_ruleset")
        self.assertEqual(self.code(lambda: self.sdk.env(start="position fen nonsense")), "bad_start")
        self.assertEqual(self.code(lambda: self.sdk.call("env.state", env=999)), "unknown_env")
        self.assertEqual(self.code(lambda: self.sdk.call("env.close", env=999)), "unknown_env")
        self.assertEqual(self.code(lambda: self.sdk.call("nope")), "unknown_op")
        self.assertEqual(self.code(lambda: self.sdk.call("env.state")), "bad_request")
        self.assertIsNotNone(self.sdk.check_record("garbage"))

    def code(self, call) -> str:  # type: ignore[no-untyped-def]
        with self.assertRaises(BridgeError) as raised:
            call()
        return str(raised.exception.code)


class PackagingTest(unittest.TestCase):
    """The version is written in two places, and `install` asks npm for the SDK releases it drives."""

    def test_versions_agree_and_install_names_this_major(self) -> None:
        import re

        import quantum_chess_sdk
        from quantum_chess_sdk.bridge import INSTALL_SPEC, SDK_MAJOR

        pyproject = (HERE.parent / "pyproject.toml").read_text()
        declared = re.search(r'^version = "([^"]+)"$', pyproject, re.M)
        self.assertIsNotNone(declared)
        self.assertEqual(declared.group(1), quantum_chess_sdk.__version__)
        self.assertEqual(int(quantum_chess_sdk.__version__.split(".")[0]), SDK_MAJOR)
        self.assertEqual(INSTALL_SPEC, f"@quantum-native/quantum-chess-sdk@^{SDK_MAJOR}.0.0")
        self.assertTrue((HERE.parent / "LICENSE").read_text().startswith("MIT License"))


if __name__ == "__main__":
    unittest.main()
