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
import inspect
import os
import random
import signal
import socket
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "src"))

from quantum_chess_sdk import Bridge, BridgeError, Ending, Odds  # noqa: E402
from quantum_chess_sdk.bridge import _find_command  # noqa: E402

SDK = HERE.parent.parent  # packages/qc-sdk in the monorepo, the root of the SDK repo
if "QC_SDK_BRIDGE" not in os.environ and "QC_SDK_DIR" not in os.environ:
    tsx = next((d / "node_modules" / ".bin" / "tsx" for d in [SDK, *SDK.parents] if (d / "node_modules" / ".bin" / "tsx").exists()), None)
    if tsx is None:
        raise SystemExit("no tsx found above the SDK source; set QC_SDK_BRIDGE or QC_SDK_DIR")
    os.environ["QC_SDK_BRIDGE"] = f"{tsx} {SDK / 'src' / 'bridge-main.ts'}"


# A client that waits, takes one Ctrl-C, then calls the bridge again.
CTRL_C_CLIENT = """
import sys, time
sys.path.insert(0, sys.argv[1])
from quantum_chess_sdk import Bridge
with Bridge() as sdk:
    print("ready", flush=True)
    try:
        time.sleep(60)
    except KeyboardInterrupt:
        print("interrupted", flush=True)
    print("protocol", sdk.call("hello")["protocol"], flush=True)
"""


@unittest.skipUnless(hasattr(os, "killpg"), "needs process groups")
class BridgeCtrlCTest(unittest.TestCase):
    """A terminal's Ctrl-C goes to its whole process group; the bridge is outside it and keeps running."""

    def test_a_ctrl_c_to_the_process_group_leaves_the_bridge_running(self) -> None:
        import subprocess

        # The client in a group of its own stands for a terminal's foreground job.
        client = subprocess.Popen(
            [sys.executable, "-c", CTRL_C_CLIENT, str(HERE.parent / "src")],
            stdout=subprocess.PIPE, text=True, start_new_session=True,
        )
        self.addCleanup(lambda: client.poll() is None and client.kill())
        assert client.stdout is not None
        self.addCleanup(client.stdout.close)
        self.assertEqual(client.stdout.readline(), "ready\n")
        os.killpg(client.pid, signal.SIGINT)
        self.assertEqual(client.stdout.readline(), "interrupted\n")
        self.assertRegex(client.stdout.readline(), r"^protocol \d+$")
        self.assertEqual(client.wait(timeout=60), 0)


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
# It holds back the reply to "slow", and all but the first 9 characters of the
# reply to "cut", until the next request arrives, so the held part reaches the
# pipe only after the test's interrupt. Once it holds a reply it writes the op
# as a line to the socket on the port in argv[1], which the test waits for.
FAKE = r"""
import json, socket, sys
report = socket.create_connection(("127.0.0.1", int(sys.argv[1])))
held = ""
def send(text):
    sys.stdout.write(text); sys.stdout.flush()
for line in sys.stdin:
    req = json.loads(line)
    if req["op"] == "hello":
        result = {"protocol": 1, "spec": {}, "observation": {"planes": 21, "size": 1344, "labels": []}, "action": {"count": 5}}
    else:
        result = {"op": req["op"]}
    text = json.dumps({"id": req["id"], "ok": True, "result": result}) + "\n"
    send(held)
    held = ""
    if req["op"] == "slow":
        held = text
    elif req["op"] == "cut":
        send(text[:9])
        held = text[9:]
    else:
        send(text)
        continue
    report.sendall((req["op"] + "\n").encode())
"""

class InterruptTest(unittest.TestCase):
    """A call cut short by KeyboardInterrupt must not make later calls read its reply."""

    @classmethod
    def setUpClass(cls) -> None:
        # The line of Bridge._request that reads a reply: the tests interrupt the call there.
        # Found here, not at import, so a change to _request fails these tests alone.
        lines, start = inspect.getsourcelines(Bridge._request)
        found = [start + i for i, text in enumerate(lines) if ".stdout.readline()" in text]
        if len(found) != 1:
            raise AssertionError(f"Bridge._request reads a reply on {len(found)} lines, not one")
        cls.read_line = found[0]

    def setUp(self) -> None:
        server = socket.socket()
        self.addCleanup(server.close)
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        server.settimeout(30)
        self.sdk = Bridge(command=[sys.executable, "-c", FAKE, str(server.getsockname()[1])])
        self.addCleanup(self.sdk.close)
        conn, _ = server.accept()
        self.addCleanup(conn.close)
        conn.settimeout(30)
        self.reports = conn.makefile("r")
        self.addCleanup(self.reports.close)

    def interrupt_during(self, op: str) -> None:
        """Call ``op`` and send SIGINT once the call waits in its read for a reply the fake holds back."""
        if not hasattr(signal, "pthread_kill"):
            self.skipTest("needs signal.pthread_kill to interrupt a blocked read")
        import fcntl
        import termios

        main = threading.main_thread().ident
        assert main == threading.get_ident()
        stdout = self.sdk._proc.stdout
        assert stdout is not None
        hit: list = []
        failure: list = []
        done = threading.Event()

        # One KeyboardInterrupt, raised only during the call: the sender below may repeat the signal.
        # It records the line of Bridge._request it lands in; a decoder that
        # readline runs may be the frame it interrupts.
        def on_sigint(signum: int, frame: Any) -> None:
            if not hit and not done.is_set():
                while frame is not None and frame.f_code is not Bridge._request.__code__:
                    frame = frame.f_back
                hit.append(None if frame is None else frame.f_lineno)
                raise KeyboardInterrupt

        def unread_bytes() -> int:
            return int.from_bytes(fcntl.ioctl(stdout.fileno(), termios.FIONREAD, bytes(4)), sys.byteorder)

        def waiting_in_read() -> bool:
            frame = sys._current_frames().get(main)
            return frame is not None and frame.f_code is Bridge._request.__code__ and frame.f_lineno == self.read_line

        def interrupt() -> None:
            try:
                # The fake holds its reply and the request has gone out in full.
                self.assertEqual(self.reports.readline(), op + "\n")
                # The call has read what the fake sent and waits in its read for the rest.
                deadline = time.monotonic() + 30
                while not (waiting_in_read() and unread_bytes() == 0):
                    if done.is_set() or time.monotonic() > deadline:
                        raise AssertionError("the call never waited for its reply")
                    time.sleep(0.001)
            except BaseException as e:
                failure.append(e)  # the signal below still frees the call, which would wait forever
            # A signal that lands just before the read blocks wakes nothing,
            # so it is sent again until the call has raised.
            while not done.is_set():
                signal.pthread_kill(main, signal.SIGINT)
                done.wait(0.05)

        # The handler stays until the test ends, so a repeat still on its way is caught.
        self.addCleanup(signal.signal, signal.SIGINT, signal.signal(signal.SIGINT, on_sigint))
        sender = threading.Thread(target=interrupt)
        sender.start()
        try:
            with self.assertRaises(KeyboardInterrupt):
                self.sdk.call(op)
        finally:
            done.set()
            sender.join()
        if failure:
            raise failure[0]
        self.assertEqual(hit, [self.read_line], "the interrupt missed the read")

    def test_the_reply_of_an_interrupted_call_is_skipped(self) -> None:
        self.interrupt_during("slow")
        self.assertEqual(self.sdk.call("a"), {"op": "a"})  # reads the reply to "slow" first
        self.assertEqual(self.sdk.call("b"), {"op": "b"})

    def test_a_reply_cut_in_two_by_the_interrupt(self) -> None:
        self.interrupt_during("cut")
        self.assertEqual(self.sdk.call("a"), {"op": "a"})  # reads the rest of the reply to "cut" first
        self.assertEqual(self.sdk.call("b"), {"op": "b"})

    def interrupt_as_sent(self, method: str) -> None:
        """Call "a" with a real SIGINT raised once stdin's ``method`` has done its work, then check the bridge still works."""
        stdin = self.sdk._proc.stdin
        real = getattr(stdin, method)

        def then_interrupt(*args: Any) -> Any:
            result = real(*args)
            signal.raise_signal(signal.SIGINT)
            return result

        # Python's own handler: the interrupt is a KeyboardInterrupt.
        self.addCleanup(signal.signal, signal.SIGINT, signal.signal(signal.SIGINT, signal.default_int_handler))
        with mock.patch.object(stdin, method, side_effect=then_interrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.sdk.call("a")
        # The request went out whole, so its reply is skipped and the bridge goes on.
        self.assertEqual(self.sdk.call("b"), {"op": "b"})
        self.assertEqual(self.sdk.call("c"), {"op": "c"})

    def test_an_interrupt_as_the_request_is_written(self) -> None:
        self.interrupt_as_sent("write")

    def test_an_interrupt_as_the_request_is_flushed(self) -> None:
        self.interrupt_as_sent("flush")

    def test_a_second_interrupt_stops_a_stuck_send(self) -> None:
        # A send stuck on a full pipe, as when the bridge stops reading: the
        # first Ctrl-C waits for it, a second stops it and breaks the bridge.
        stdin = self.sdk._proc.stdin
        presses: list = []
        got_past: list = []

        def stuck(*args: Any) -> Any:
            for _ in range(2):
                presses.append(None)
                signal.raise_signal(signal.SIGINT)
            got_past.append(None)  # the second Ctrl-C did not stop the send
            return 0

        self.addCleanup(signal.signal, signal.SIGINT, signal.signal(signal.SIGINT, signal.default_int_handler))
        with mock.patch.object(stdin, "write", side_effect=stuck):
            with self.assertRaises(KeyboardInterrupt):
                self.sdk.call("a")
        self.assertEqual(len(presses), 2)
        self.assertEqual(got_past, [])
        with self.assertRaises(BridgeError) as raised:
            self.sdk.call("b")
        self.assertIn("broken", str(raised.exception))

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
        # The client drives any 1.0.x npm package (install asks for ^1.0.0).
        self.assertRegex(self.sdk.spec["sdkRelease"], r"^1\.0\.\d+$")
        self.assertEqual(self.sdk.spec["bridgeProtocol"], 1)
        self.assertEqual((self.sdk.spec["observationVersion"], self.sdk.spec["actionVersion"]), (1, 1))

    def test_random_games_record_and_undo(self) -> None:
        rng = random.Random(3)
        for _ in range(3):
            explorer = self.sdk.explorer(ruleset="split merge", max_ply=80)
            start = explorer.state()
            obs = explorer.observe()
            self.assertEqual(len(obs), self.sdk.observation_size)
            plies = 0
            state = start
            while state.ending is None and not state.truncated:
                legal = explorer.legal_actions()
                self.assertEqual(legal, sorted(set(legal)))
                action = rng.choice(legal)
                odds = explorer.chance(action)
                # An episode draws an ending by measurement as a game does.
                r = explorer.apply(action, ending_measurement="random")
                plies += 1
                if odds is None:
                    self.assertFalse(r.was_measurement)
                else:
                    self.assertEqual(r.measurement_pass_probability, odds)
                state = explorer.state()
                self.assertEqual((r.ending, r.truncated), (state.ending, state.truncated))
                self.assertEqual(state.ply, start.ply + plies)
            if state.ending is not None:
                self.assertIsNotNone(state.ending.result)
            self.assertEqual(explorer.legal_actions(), [])
            self.sdk.read_record(explorer.record(white="a", black="b"))
            self.assertIn('[Event "?"]', explorer.record())
            self.assertIn('[Event "Spring ladder"]', explorer.record(event="Spring ladder"))
            for _ in range(plies):
                self.assertTrue(explorer.undo())
            self.assertFalse(explorer.undo())
            self.assertEqual(explorer.state(), start)
            explorer.close()

    def test_fixed_outcome_and_refusals(self) -> None:
        explorer = self.sdk.explorer(start="position fen r3k3/8/8/8/1N6/8/8/R3K3 w - - 0 1 setup b4^a2c2")
        self.assertAlmostEqual(explorer.chance("a1-a8"), 0.5, places=12)
        self.assertIsNone(explorer.chance("e1-d1"))
        self.assertFalse(explorer.apply("a1-a8", outcome="m0").measurement_passed)
        explorer.undo()
        self.assertTrue(explorer.apply("a1-a8", outcome="m1").measurement_passed)
        explorer.undo()
        self.assertEqual(self.code(lambda: explorer.apply("e1-d1", outcome="m1")), "no_measurement")
        self.assertEqual(self.code(lambda: explorer.apply("a1-h8")), "illegal_move")
        self.assertEqual(self.code(lambda: explorer.chance("a1-h8")), "illegal_move")
        self.assertEqual(self.code(lambda: explorer.apply("a1-a8.m1")), "bad_request")
        self.assertEqual(self.code(lambda: explorer.apply("a1-a8.m1", outcome="m1")), "bad_request")
        self.assertEqual(self.code(lambda: explorer.chance("a1-a8.m1")), "bad_request")
        self.assertEqual(self.code(lambda: explorer.apply("zz")), "bad_request")
        self.assertEqual(explorer.state().ply, 0)
        pairs = explorer.pairs()
        self.assertEqual(len(pairs), 1)
        self.assertAlmostEqual(pairs[0]["p11"], 0.0, places=12)
        explorer.apply("e1-d1")
        # A fork has its parent's state and can't undo past where it was made.
        copy = explorer.fork()
        self.assertEqual(copy.state(), explorer.state())
        copy.apply("e8-d8")
        self.assertEqual(explorer.state().ply, 1)
        self.assertEqual(copy.state().ply, 2)
        self.assertTrue(copy.undo())
        self.assertFalse(copy.undo())
        self.assertEqual(copy.state().position, explorer.state().position)
        copy.close()
        explorer.close()
        explorer.close()  # a second close does nothing
        self.assertEqual(self.code(lambda: explorer.state()), "bad_request")

    def test_certain_capture_and_the_ply_limit(self) -> None:
        explorer = self.sdk.explorer(start="position fen 4k3/8/8/8/8/8/p7/R3K3 w - - 0 1", max_ply=2)
        self.assertEqual(explorer.chance("a1-a2"), 1.0)
        self.assertEqual(self.code(lambda: explorer.apply("a1-a2", outcome="m0")), "impossible_outcome")
        r = explorer.apply("a1-a2")
        self.assertEqual((r.move, r.was_measurement, r.measurement_passed, r.ending, r.truncated), ("a1-a2.m1", True, True, None, False))
        # A fork keeps its parent's ply limit, 2: one move from here.
        copy = explorer.fork()
        self.assertTrue(copy.apply("e8-e7").truncated)
        self.assertEqual(self.code(lambda: copy.apply("a2-a3")), "game_over")
        copy.close()
        r = explorer.apply("e8-e7")
        self.assertEqual((r.ending, r.truncated), (None, True))
        state = explorer.state()
        self.assertEqual((state.ply, state.ending, state.truncated), (2, None, True))
        self.assertEqual(explorer.legal_actions(), [])
        self.assertEqual(self.code(lambda: explorer.apply("a2-a3")), "game_over")
        self.assertEqual(self.code(lambda: explorer.chance("a2-a3")), "game_over")
        self.assertIn('[Result "*"]', explorer.record())
        # Undo takes the explorer back under the limit.
        self.assertTrue(explorer.undo())
        self.assertFalse(explorer.state().truncated)
        explorer.close()

    def test_a_decided_ending(self) -> None:
        explorer = self.sdk.explorer(start="position fen 4k3/8/8/8/8/8/8/K3R3 w - - 0 1")
        r = explorer.apply("e1-e8")
        self.assertEqual(r.ending, Ending("king_capture", Odds(1.0, 0.0, 0.0), "white_win"))
        self.assertIs(type(r.ending.odds.black_win), float)
        self.assertIsNone(r.ending_measurement)
        self.assertEqual(explorer.state().ending, r.ending)
        self.assertEqual(self.code(lambda: explorer.apply("e8-e7")), "game_over")
        explorer.close()

    # Repetition measures the half king left on f3; the outcome 0 loses it.
    REPETITION = "position fen 4k3/8/8/8/8/r7/4K3/7N w - - 0 1 moves e2^d3f3 a3-d3.m1 h1-g3 e8-d8 g3-h1 d8-e8 h1-g3 e8-d8 g3-h1"
    F3 = 21

    def test_an_ending_by_measurement_left_undrawn(self) -> None:
        # Without `ending_measurement`, the move ends the game with its odds and no result.
        explorer = self.sdk.explorer(start=self.REPETITION)
        r = explorer.apply("d8-e8")
        self.assertIsNotNone(r.ending)
        assert r.ending is not None
        self.assertEqual((r.ending.reason, r.ending.result, r.ending_measurement), ("repetition", None, None))
        odds = r.ending.odds
        self.assertEqual(odds.white_win, 0.0)
        self.assertAlmostEqual(odds.black_win + odds.draw, 1.0, places=12)
        self.assertTrue(0.0 < odds.black_win < 1.0)
        self.assertEqual(explorer.state().ending, r.ending)
        self.assertEqual(explorer.legal_actions(), [])
        self.assertEqual(self.code(lambda: explorer.apply("e2-e3")), "game_over")
        # The format requires the ending's outcomes, so there is no record until it is drawn.
        self.assertEqual(self.code(explorer.record), "no_measurement")
        self.assertTrue(explorer.undo())
        self.assertIsNone(explorer.state().ending)
        explorer.close()
        # A start whose moves reach the ending stands at it, undrawn.
        with self.sdk.explorer(start=self.REPETITION + " d8-e8") as standing:
            self.assertEqual(standing.state().ending, r.ending)
            self.assertEqual(standing.legal_actions(), [])

    def test_an_ending_drawn_by_the_engine(self) -> None:
        explorer = self.sdk.explorer(start=self.REPETITION)
        r = explorer.apply("d8-e8", ending_measurement="random")
        assert r.ending is not None and r.ending_measurement is not None
        self.assertEqual(r.ending.reason, "repetition")
        self.assertEqual([m["square"] for m in r.ending_measurement], [self.F3])
        lost = r.ending_measurement[0]["outcome"] == 0
        self.assertEqual(r.ending.result, "black_win" if lost else "draw")
        # Undo takes back the move and the ending's measurement.
        self.assertTrue(explorer.undo())
        self.assertIsNone(explorer.state().ending)
        self.assertEqual(explorer.state().position, self.REPETITION)
        # "random" on a move that reaches no ending by measurement does nothing.
        self.assertIsNone(explorer.apply("d8-d7", ending_measurement="random").ending)
        explorer.close()

    # A knight split over a3 and c3, and the fifty-move counter ten plies from 100.
    NEAR_FIFTY = "position fen 4k3/8/8/8/8/8/8/1N2KN2 w - - 90 80 moves b1^a3c3"

    def seeded_episode(self, seed: int):
        """The paper's seeded example, from NEAR_FIFTY: every outcome and the ending drawn from one generator."""
        rng = random.Random(seed)
        played = []
        with self.sdk.explorer(start=self.NEAR_FIFTY) as explorer:
            state = explorer.state()
            while state.ending is None and not state.truncated:
                action = rng.choice(explorer.legal_actions())
                p = explorer.chance(action)
                outcome = None if p is None else "m1" if rng.random() < p else "m0"
                ending = {"numbers": [rng.random() for _ in range(64)]}
                try:
                    played.append(explorer.apply(action, outcome=outcome, ending_measurement=ending))
                except BridgeError as refusal:
                    if refusal.code != "size_limit":
                        raise
                state = explorer.state()
            record = "\n".join(line for line in explorer.record(white="a", black="b").splitlines() if not line.startswith("[Date "))
        return state, played, record

    def test_a_seeded_episode_repeats_its_ending(self) -> None:
        first = self.seeded_episode(1)
        self.assertEqual(self.seeded_episode(1), first)
        state, played, record = first
        assert state.ending is not None
        self.assertEqual(state.ending.reason, "fifty_move")
        measured = played[-1].ending_measurement
        assert measured is not None
        self.assertGreater(len(measured), 1)
        self.assertIn('[QCEnding "', record)
        # On the move that ends the game, too few numbers, or one outside
        # [0, 1), is a bad_request and plays nothing.
        with self.sdk.explorer(start="position fen 4k3/8/8/8/8/8/8/1N2KN2 w - - 98 80 moves b1^a3c3") as explorer:
            before = explorer.state()
            for numbers in ([0.5], [1.0, 0.5], []):
                self.assertEqual(self.code(lambda: explorer.apply("e8-d8", ending_measurement={"numbers": numbers})), "bad_request")
                self.assertEqual(explorer.state(), before)
            self.assertEqual(explorer.apply("e8-d8", ending_measurement={"numbers": [0.5, 0.5]}).ending.reason, "fifty_move")
        # On a move that ends nothing they do nothing.
        with self.sdk.explorer(start=self.NEAR_FIFTY) as explorer:
            self.assertIsNone(explorer.apply("e8-d8", ending_measurement={"numbers": [1.0]}).ending)

    def test_ending_given_and_record_read(self) -> None:
        f3 = self.F3
        explorer = self.sdk.explorer(start=self.REPETITION)
        self.assertEqual(self.code(lambda: explorer.apply("d8-e8", ending_measurement=[{"square": 20, "outcome": 0}])), "impossible_outcome")
        self.assertEqual(self.code(lambda: explorer.apply("d8-d7", ending_measurement=[])), "no_measurement")
        self.assertEqual(explorer.state().ply, 9)
        r = explorer.apply("d8-e8", ending_measurement=[{"square": f3, "outcome": 0}])
        assert r.ending is not None
        self.assertEqual((r.ending.reason, r.ending.result, r.ending_measurement), ("repetition", "black_win", [{"square": f3, "outcome": 0}]))
        record = self.sdk.read_record(explorer.record())
        self.assertEqual((record.start, record.ruleset), ("position fen 4k3/8/8/8/8/r7/4K3/7N w - - 0 1", "split merge"))
        self.assertEqual(record.moves[1].move, "a3-d3")
        self.assertEqual(record.moves[1].outcome, "m1")
        self.assertEqual(record.ending_measurement, [{"square": f3, "outcome": 0}])
        explorer.close()
        # Played back from what read_record gives, the record ends as it says.
        replay = self.sdk.explorer(start=record.start, ruleset=record.ruleset)
        for i, m in enumerate(record.moves):
            last = i == len(record.moves) - 1
            r = replay.apply(m.action if m.action is not None else m.move, outcome=m.outcome, ending_measurement=record.ending_measurement if last else None)
        assert r.ending is not None
        self.assertEqual(r.ending.result, "black_win")
        replay.close()
        self.assertEqual(self.code(lambda: self.sdk.read_record("garbage")), "bad_start")

    def test_bad_ruleset_and_unknown_explorer_are_bad_requests(self) -> None:
        self.assertEqual(self.code(lambda: self.sdk.explorer(ruleset="merge split")), "bad_request")
        self.assertEqual(self.code(lambda: self.sdk.explorer(start="position fen nonsense")), "bad_start")
        self.assertEqual(self.code(lambda: self.sdk.explorer(max_ply=0)), "bad_request")
        self.assertEqual(self.code(lambda: self.sdk.call("explorer.state", explorer=999)), "bad_request")
        self.assertEqual(self.code(lambda: self.sdk.call("explorer.close", explorer=999)), "bad_request")
        self.assertEqual(self.code(lambda: self.sdk.call("env.reset", explorer=1)), "bad_request")
        self.assertEqual(self.code(lambda: self.sdk.call("nope")), "bad_request")
        self.assertEqual(self.code(lambda: self.sdk.call("explorer.state")), "bad_request")
        self.assertEqual(self.code(lambda: self.sdk.read_record("garbage")), "bad_start")

    def test_explorer_with_and_garbage_collection(self) -> None:
        with self.sdk.explorer() as explorer:
            handle = explorer._id
            self.assertEqual(explorer.state().ply, 0)
            with explorer.fork() as copy:
                self.assertNotEqual(copy._id, handle)
            self.assertEqual(self.code(lambda: copy.state()), "bad_request")
        self.assertEqual(self.code(lambda: explorer.state()), "bad_request")
        # An Explorer (a fork too) dropped without close() is closed by the next call.
        lost = self.sdk.explorer()
        lost_fork = lost.fork()
        ids = (lost._id, lost_fork._id)
        del lost, lost_fork
        gc.collect()
        for i in ids:
            self.assertEqual(self.code(lambda: self.sdk.call("explorer.state", explorer=i)), "bad_request")

    def test_actions_with_index(self) -> None:
        class Index:
            def __init__(self, n: int) -> None:
                self.n = n

            def __index__(self) -> int:
                return self.n

        explorer = self.sdk.explorer(start="position fen 4k3/8/8/8/8/8/p7/R3K3 w - - 0 1")
        action = explorer.legal_actions()[0]
        self.assertEqual(explorer.chance(Index(action)), explorer.chance(action))
        by_index = explorer.apply(Index(action))
        explorer.undo()
        self.assertEqual(explorer.apply(action), by_index)
        self.assertEqual(self.sdk.decode(Index(3314)), self.sdk.decode(3314))
        with self.assertRaises(TypeError):
            explorer.apply(1.5)  # type: ignore[arg-type]
        explorer.close()

    def test_decode_and_labels(self) -> None:
        sdk = self.sdk
        self.assertEqual(sdk.decode(3314), {"type": "standard", "from": 51, "to": 50})
        self.assertEqual(self.code(lambda: sdk.decode(sdk.action_count)), "bad_request")
        # encode mirrors decode: the index of e2-e4 decodes to e2-e4 and is one of the legal actions.
        explorer = sdk.explorer()
        e4 = sdk.encode("e2-e4")
        self.assertEqual(sdk.decode(e4), {"type": "standard", "from": 12, "to": 28})
        self.assertIn(e4, explorer.legal_actions())
        self.assertEqual(sdk.encode(e4), e4)
        self.assertEqual(sdk.encode(explorer.legal_actions()[-1]), explorer.legal_actions()[-1])
        self.assertEqual(sdk.decode(sdk.encode("g1^f3h3")), {"type": "split", "from": 6, "targetA": 21, "targetB": 23})
        self.assertEqual(self.code(lambda: sdk.encode("nonsense")), "bad_request")
        self.assertEqual(self.code(lambda: sdk.encode("e2-e4.m1")), "bad_request")
        self.assertEqual("".join(sdk.observation_labels), "PNBRQKpnbrqk")
        self.assertEqual(sdk.observation_size, sdk.observation_planes * 64)
        explorer.close()

    def test_apply_numbers_are_floats(self) -> None:
        explorer = self.sdk.explorer(start="position fen 4k3/8/8/8/8/8/p7/R3K3 w - - 0 1")
        self.assertIs(type(explorer.chance("a1-a2")), float)
        r = explorer.apply("a1-a2")
        self.assertIs(type(r.measurement_pass_probability), float)
        explorer.close()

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
