"""The Python package against the SDK's bridge.

Point the tests at a bridge with QC_SDK_BRIDGE (the command line, for example
``node /path/to/dist/bridge-main.js``) or QC_SDK_DIR (a folder whose
node_modules holds the SDK), then run from the package folder:

    PYTHONPATH=src python3 -m unittest discover -s tests

With neither set, the tests look for the SDK's TypeScript source above this
folder and run it through tsx; a source checkout has that, an sdist does not.
"""

from __future__ import annotations

import gc
import os
import random
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "src"))

from quantum_chess_sdk import Bridge, BridgeError  # noqa: E402
from quantum_chess_sdk.bridge import _find_command  # noqa: E402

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


# A stand-in bridge: answers hello, and replies to every other request with its op.
# The op "slow" waits half a second first; "cut" sends half a line, waits, then the rest.
FAKE = r"""
import json, sys, time
for line in sys.stdin:
    req = json.loads(line)
    if req["op"] == "hello":
        result = {"protocol": 1, "spec": {}, "observation": {"planes": 21, "size": 1344}, "action": {"count": 5}}
    else:
        result = {"op": req["op"]}
    if req["op"] == "slow":
        time.sleep(0.5)
    text = json.dumps({"id": req["id"], "ok": True, "result": result}) + "\n"
    if req["op"] == "cut":
        sys.stdout.write(text[:9]); sys.stdout.flush(); time.sleep(0.3); text = text[9:]
    sys.stdout.write(text); sys.stdout.flush()
"""


class InterruptTest(unittest.TestCase):
    """A call cut short by KeyboardInterrupt must not make later calls read its reply."""

    def setUp(self) -> None:
        self.sdk = Bridge(command=[sys.executable, "-c", FAKE])
        self.addCleanup(self.sdk.close)

    def interrupt_during(self, op: str) -> None:
        timer = threading.Timer(0.1, __import__("_thread").interrupt_main)
        timer.start()
        try:
            with self.assertRaises(KeyboardInterrupt):
                self.sdk.call(op)
        finally:
            timer.cancel()

    def test_the_reply_of_an_interrupted_call_is_skipped(self) -> None:
        self.interrupt_during("slow")
        self.assertEqual(self.sdk.call("a"), {"op": "a"})
        self.assertEqual(self.sdk.call("b"), {"op": "b"})

    def test_a_reply_cut_in_two_by_the_interrupt(self) -> None:
        self.interrupt_during("cut")
        self.assertEqual(self.sdk.call("a"), {"op": "a"})
        self.assertEqual(self.sdk.call("b"), {"op": "b"})

    def test_an_interrupt_while_sending_breaks_the_bridge(self) -> None:
        stdin = self.sdk._proc.stdin
        with mock.patch.object(stdin, "write", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.sdk.call("a")
        with self.assertRaises(BridgeError) as raised:
            self.sdk.call("b")
        self.assertIn("broken", str(raised.exception))


class FindCommandTest(unittest.TestCase):
    """How a bridge command is found."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name).resolve()
        env = mock.patch.dict(os.environ, {}, clear=False)
        env.start()
        self.addCleanup(env.stop)
        for name in ("QC_SDK_BRIDGE", "QC_SDK_DIR"):
            os.environ.pop(name, None)
        os.environ["XDG_CACHE_HOME"] = str(self.dir / "cache")

    def test_a_string_command_is_split(self) -> None:
        self.assertEqual(_find_command("node /a/b c.js", None), ["node", "/a/b", "c.js"])
        self.assertEqual(_find_command(["node", "/a b/c.js"], None), ["node", "/a b/c.js"])
        argv = [sys.executable, "-c", "import sys; sys.stdin.readline(); print('x', flush=True)"]
        with self.assertRaises(BridgeError) as raised:  # starts, and answers hello with a non-JSON line
            Bridge(command=" ".join(__import__("shlex").quote(a) for a in argv))
        self.assertIn("isn't JSON", str(raised.exception))

    def test_environment_command_is_split_by_platform(self) -> None:
        os.environ["QC_SDK_BRIDGE"] = r"node C:\x\bridge.js"
        with mock.patch("os.name", "nt"):
            self.assertEqual(_find_command(None, None), ["node", r"C:\x\bridge.js"])
        # A quoted Windows path with a space loses its quotes, which Popen adds back.
        os.environ["QC_SDK_BRIDGE"] = r'"C:\Program Files\nodejs\node.exe" "C:\my sdk\bridge.js"'
        with mock.patch("os.name", "nt"):
            self.assertEqual(_find_command(None, None), [r"C:\Program Files\nodejs\node.exe", r"C:\my sdk\bridge.js"])
        os.environ["QC_SDK_BRIDGE"] = "node '/a b/bridge.js'"
        self.assertEqual(_find_command(None, None), ["node", "/a b/bridge.js"])

    def test_package_script_then_shim_in_node_modules(self) -> None:
        shim = self.dir / "node_modules" / ".bin" / "quantum-chess-sdk-bridge"
        shim.parent.mkdir(parents=True)
        shim.write_text("")
        self.assertEqual(_find_command(None, str(self.dir)), [str(shim)])
        script = self.dir / "node_modules" / "@quantum-native" / "quantum-chess-sdk" / "dist" / "bridge-main.js"
        script.parent.mkdir(parents=True)
        script.write_text("")
        self.assertEqual(_find_command(None, str(self.dir)), ["node", str(script)])

    def test_a_folder_without_the_sdk_is_named(self) -> None:
        os.environ["QC_SDK_DIR"] = str(self.dir / "empty")
        with self.assertRaises(BridgeError) as raised:
            _find_command(None, None)
        self.assertIn(str(self.dir / "empty"), str(raised.exception))

    def test_the_command_on_path(self) -> None:
        bindir = self.dir / "bin"
        bindir.mkdir()
        exe = bindir / "quantum-chess-sdk-bridge"
        exe.write_text("#!/bin/sh\n")
        exe.chmod(0o755)
        cwd = os.getcwd()
        os.chdir(self.dir)
        self.addCleanup(os.chdir, cwd)
        with mock.patch.dict(os.environ, {"PATH": str(bindir)}):
            self.assertEqual(_find_command(None, None), [str(exe)])
        with mock.patch.dict(os.environ, {"PATH": ""}):
            with self.assertRaises(BridgeError) as raised:
                _find_command(None, None)
        self.assertIn("npm install @quantum-native/quantum-chess-sdk@^1", str(raised.exception))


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
            self.assertIn('[Event "?"]', env.record())
            self.assertIn('[Event "Spring ladder"]', env.record(event="Spring ladder"))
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

    def test_ending_given_and_record_read(self) -> None:
        # Repetition measures the half king left on f3; the outcome 0 loses it.
        start = "position fen 4k3/8/8/8/8/r7/4K3/7N w - - 0 1 moves e2^d3f3 a3-d3.m1 h1-g3 e8-d8 g3-h1 d8-e8 h1-g3 e8-d8 g3-h1"
        f3 = 21
        env = self.sdk.env(start=start)
        self.assertEqual(self.code(lambda: env.step("d8-e8", ending=[{"square": 20, "outcome": 0}])), "impossible_outcome")
        self.assertEqual(self.code(lambda: env.step("d8-d7", ending=[])), "no_measurement")
        r = env.step("d8-e8", ending=[{"square": f3, "outcome": 0}])
        self.assertEqual((r.result, r.reward, r.ending_measurement), ("black_win", 1, [{"square": f3, "outcome": 0}]))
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

    def test_env_with_and_garbage_collection(self) -> None:
        with self.sdk.env() as env:
            handle = env._id
            self.assertEqual(env.state().plies_played, 0)
            with env.clone() as copy:
                self.assertNotEqual(copy._id, handle)
            self.assertEqual(self.code(lambda: copy.state()), "unknown_env")
        self.assertEqual(self.code(lambda: env.state()), "unknown_env")
        # An Env (a clone too) dropped without close() is closed by the next call.
        lost = self.sdk.env()
        lost_clone = lost.clone()
        ids = (lost._id, lost_clone._id)
        del lost, lost_clone
        gc.collect()
        for i in ids:
            self.assertEqual(self.code(lambda: self.sdk.call("env.state", env=i)), "unknown_env")

    def test_actions_with_index(self) -> None:
        class Index:
            def __init__(self, n: int) -> None:
                self.n = n

            def __index__(self) -> int:
                return self.n

        env = self.sdk.env(start="position fen 4k3/8/8/8/8/8/p7/R3K3 w - - 0 1")
        action = env.legal_actions()[0]
        self.assertEqual(env.chance(Index(action)), env.chance(action))
        by_index = env.step(Index(action))
        env.undo()
        self.assertEqual(env.step(action), by_index)
        self.assertEqual(env.decode(Index(3314)), env.decode(3314))
        with self.assertRaises(TypeError):
            env.step(1.5)  # type: ignore[arg-type]
        env.close()

    def test_decode_and_labels(self) -> None:
        env = self.sdk.env()
        self.assertEqual(env.decode(3314), {"type": "standard", "from": 51, "to": 50})
        self.assertEqual(self.code(lambda: env.decode(self.sdk.hello["action"]["count"])), "bad_move")
        self.assertEqual("".join(env.observation_labels), "PNBRQKpnbrqk")
        from quantum_chess_sdk.env import OBSERVATION_LABELS

        self.assertEqual(tuple(env.observation_labels), OBSERVATION_LABELS)
        env.close()

    def test_step_numbers_are_floats(self) -> None:
        env = self.sdk.env(start="position fen 4k3/8/8/8/8/8/p7/R3K3 w - - 0 1")
        r = env.step("a1-a2")
        self.assertIs(type(r.measurement_pass_probability), float)
        self.assertIs(type(r.reward), float)
        env.close()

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

    def test_typing_marker_is_shipped(self) -> None:
        self.assertTrue((HERE.parent / "src" / "quantum_chess_sdk" / "py.typed").is_file())
        self.assertIn("py.typed", (HERE.parent / "pyproject.toml").read_text())


if __name__ == "__main__":
    unittest.main()
