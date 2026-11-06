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
                    self.assertFalse(r.measured)
                else:
                    self.assertEqual(r.pass_probability, odds)
            self.assertIsNone(self.sdk.check_record(env.record(white="a", black="b")))
            for _ in range(plies):
                self.assertTrue(env.undo())
            self.assertFalse(env.undo())
            self.assertEqual(env.state().position, start.position)
            env.close()

    def test_fixed_outcome_and_refusals(self) -> None:
        env = self.sdk.env(start="position fen r3k3/8/8/8/1N6/8/8/R3K3 w - - 0 1 setup b4^a2c2")
        self.assertAlmostEqual(env.chance("a1-a8"), 0.5, places=12)
        self.assertFalse(env.step("a1-a8", outcome="m0").passed)
        env.undo()
        self.assertTrue(env.step("a1-a8", outcome="m1").passed)
        env.undo()
        with self.assertRaisesRegex(BridgeError, "cannot happen"):
            env.step("e1-d1", outcome="m1")
        with self.assertRaisesRegex(BridgeError, "not a legal move"):
            env.step("a1-h8")
        pairs = env.pairs()
        self.assertEqual(len(pairs), 1)
        self.assertAlmostEqual(pairs[0]["p11"], 0.0, places=12)
        copy = env.clone()
        copy.step("e1-d1")
        self.assertEqual(env.state().ply, 0)
        self.assertEqual(copy.state().ply, 1)
        copy.close()
        env.close()

    def test_bad_ruleset_and_unknown_env(self) -> None:
        with self.assertRaisesRegex(BridgeError, "not one the rules name"):
            self.sdk.env(ruleset="merge split")
        with self.assertRaisesRegex(BridgeError, "does not exist"):
            self.sdk.call("env.state", env=999)
        self.assertIsNotNone(self.sdk.check_record("garbage"))


if __name__ == "__main__":
    unittest.main()
