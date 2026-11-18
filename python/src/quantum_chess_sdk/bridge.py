"""Talk to the Quantum Chess SDK through its line protocol.

The SDK runs under Node; this module starts ``node`` on the SDK's bridge
script and exchanges one JSON line per request. The engine stays inside the
npm package, under its own licence: this package contains no engine and
downloads nothing on its own. Install the SDK with npm, or run
``python -m quantum_chess_sdk install``, which runs npm for you.

Where the bridge is looked for, first match wins:

1. ``command=`` given to :class:`Bridge`, or the ``QC_SDK_BRIDGE``
   environment variable: the command line to run (``node /path/bridge-main.js``).
2. ``sdk_dir=``, or ``QC_SDK_DIR``: a folder that holds
   ``node_modules/@quantum-native/quantum-chess-sdk``.
3. The current folder and its parents, then the install folder
   ``python -m quantum_chess_sdk install`` uses.
"""

from __future__ import annotations

import json
import os
import shlex
import subprocess
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

PROTOCOL = 1
PACKAGE = "@quantum-native/quantum-chess-sdk"
# The SDK releases this package drives. `install` asks npm for one of them,
# so it never brings in a release from before the bridge or a later major one.
SDK_MAJOR = 1
INSTALL_SPEC = f"{PACKAGE}@^{SDK_MAJOR}.0.0"
BRIDGE_SCRIPT = Path("dist") / "bridge-main.js"


def default_install_dir() -> Path:
    """Where ``python -m quantum_chess_sdk install`` puts the npm package."""
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "quantum-chess-sdk"


class BridgeError(RuntimeError):
    """The SDK refused a request, or the bridge could not be started.

    ``code`` is the error code the bridge sent with a refused request:
    ``bad_request``, ``unknown_op``, ``unknown_env``, ``bad_ruleset``,
    ``bad_start``, ``bad_move``, ``game_over``, ``illegal_move``,
    ``no_measurement``, ``impossible_outcome``, ``size_limit`` or
    ``internal``. It is ``None`` when the failure is this client's own: the
    bridge could not be started, has exited, or sent a reply out of order.
    """

    def __init__(self, message: str, code: Optional[str] = None):
        super().__init__(message)
        self.code = code


def _find_command(command: Optional[Sequence[str]], sdk_dir: Optional[str]) -> List[str]:
    if command:
        return list(command)
    env_command = os.environ.get("QC_SDK_BRIDGE")
    if env_command:
        return shlex.split(env_command)
    dirs: List[Path] = []
    chosen = sdk_dir or os.environ.get("QC_SDK_DIR")
    if chosen:
        dirs.append(Path(chosen))
    else:
        here = Path.cwd().resolve()
        dirs.extend([here, *here.parents, default_install_dir()])
    for d in dirs:
        script = d / "node_modules" / PACKAGE / BRIDGE_SCRIPT
        if script.is_file():
            return ["node", str(script)]
    raise BridgeError(
        f"could not find {PACKAGE}: run `npm install {PACKAGE}` in your project, "
        "or `python -m quantum_chess_sdk install`, or set QC_SDK_DIR or QC_SDK_BRIDGE"
    )


class Bridge:
    """One Node process running the SDK. Use as a context manager, or call :meth:`close`.

    Requests are answered in order; one Bridge may be shared by threads, but
    each request waits for the one before it. For parallel self-play, give
    each worker process its own Bridge.
    """

    def __init__(self, command: Optional[Sequence[str]] = None, sdk_dir: Optional[str] = None):
        argv = _find_command(command, sdk_dir)
        try:
            self._proc = subprocess.Popen(
                argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=None,  # the SDK's diagnostics go straight to ours
                text=True,
                encoding="utf-8",
                bufsize=1,
            )
        except FileNotFoundError as e:
            raise BridgeError(f"could not start {argv[0]}: is Node installed?") from e
        self._lock = threading.Lock()
        self._next_id = 1
        # A failed start leaves no Bridge for the caller to close, so the
        # process is ended here whatever went wrong.
        try:
            self.hello: Dict[str, Any] = self.call("hello")
            if self.hello.get("protocol") != PROTOCOL:
                raise BridgeError(f"the SDK speaks bridge protocol {self.hello.get('protocol')}, this package speaks {PROTOCOL}")
        except BaseException:
            self.close()
            raise

    @property
    def spec(self) -> Dict[str, Any]:
        """What the SDK implements: cite these.

        Keys ``sdkRelease``, ``rulesVersion``, ``pgnFormatVersion`` and
        ``engineSha256`` (strings), and ``observationVersion``,
        ``actionVersion`` and ``bridgeProtocol`` (integers).
        """
        return dict(self.hello["spec"])

    def call(self, op: str, **args: Any) -> Any:
        """Send one request and return its result; raise BridgeError if the SDK refused it."""
        with self._lock:
            if self._proc.poll() is not None:
                raise BridgeError(f"the bridge has exited (code {self._proc.returncode})")
            rid = self._next_id
            self._next_id += 1
            assert self._proc.stdin is not None and self._proc.stdout is not None
            self._proc.stdin.write(json.dumps({"id": rid, "op": op, "args": args}) + "\n")
            self._proc.stdin.flush()
            line = self._proc.stdout.readline()
        if not line:
            raise BridgeError(f"the bridge closed its output (exit code {self._proc.poll()})")
        try:
            reply = json.loads(line)
        except ValueError as e:
            raise BridgeError(f"the bridge sent a line that isn't JSON: {line.strip()[:200]!r}") from e
        if not isinstance(reply, dict):
            raise BridgeError(f"the bridge sent a reply that isn't an object: {line.strip()[:200]!r}")
        if reply.get("id") != rid:
            raise BridgeError(f"reply {reply.get('id')} answers no request in flight (expected {rid})")
        if not reply.get("ok"):
            error = reply.get("error") or {}
            raise BridgeError(error.get("message", "unknown error"), error.get("code"))
        return reply.get("result")

    def env(self, ruleset: Optional[str] = None, start: Optional[str] = None, max_ply: Optional[int] = None) -> "Env":
        """A new environment. See :class:`quantum_chess_sdk.Env`."""
        from .env import Env

        args: Dict[str, Any] = {}
        if ruleset is not None:
            args["ruleset"] = ruleset
        if start is not None:
            args["start"] = start
        if max_ply is not None:
            args["maxPly"] = max_ply
        return Env(self, self.call("env.new", **args)["env"])

    def check_record(self, pgn: str) -> Optional[str]:
        """None if the PGN record has the format's tags and replays under its rules; else why not."""
        try:
            self.read_record(pgn)
        except BridgeError as e:
            if e.code != "bad_start":
                raise
            return str(e)
        return None

    def read_record(self, pgn: str) -> "Record":
        """A valid PGN record's start, ruleset, moves and ending. A record that isn't valid raises ``bad_start``."""
        from .env import Record, RecordMove

        r = self.call("record.read", pgn=pgn)
        moves = [RecordMove(m["move"], m["action"], m["outcome"]) for m in r["moves"]]
        return Record(r["start"], r["ruleset"], moves, r["ending"])

    def close(self) -> None:
        if self._proc.poll() is None:
            try:
                assert self._proc.stdin is not None
                self._proc.stdin.close()
                self._proc.wait(timeout=10)
            except Exception:
                self._proc.kill()
                self._proc.wait()
        # The pipes outlive the process until they are closed.
        for pipe in (self._proc.stdin, self._proc.stdout):
            if pipe is not None and not pipe.closed:
                try:
                    pipe.close()
                except OSError:
                    pass

    def __enter__(self) -> "Bridge":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
