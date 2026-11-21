"""Talk to the Quantum Chess SDK through its line protocol.

The SDK runs under Node; this module starts ``node`` on the SDK's bridge
script and exchanges one JSON line per request. The engine stays inside the
npm package, under its own license: this package contains no engine and
downloads nothing on its own. Install the SDK with npm, or run
``python -m quantum_chess_sdk install``, which runs npm for you.

Where the bridge is looked for, first match wins:

1. ``command=`` given to :class:`Bridge`, or the ``QC_SDK_BRIDGE``
   environment variable: the command line to run (``node /path/bridge-main.js``).
2. ``sdk_dir=``, or ``QC_SDK_DIR``: a folder that holds
   ``node_modules/@quantum-native/quantum-chess-sdk``.
3. The current folder and its parents, then the install folder
   ``python -m quantum_chess_sdk install`` uses. In each, the package's
   bridge script, else its ``node_modules/.bin/quantum-chess-sdk-bridge``.
4. ``quantum-chess-sdk-bridge`` on ``PATH`` (a global npm install).
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import signal
import subprocess
import operator
import threading
from collections import deque
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING, Any, Deque, Dict, Iterator, List, Optional, Sequence, Union

if TYPE_CHECKING:
    from .explorer import Explorer, Record

# A move string, or an action index: an int, or anything with __index__ (a numpy integer).
Move = Union[int, str]


def _move_arg(move: Any) -> Any:
    """A move string as it is; anything else as an int, through ``__index__``, so a numpy integer works."""
    return move if isinstance(move, str) else operator.index(move)


PROTOCOL = 1
PACKAGE = "@quantum-native/quantum-chess-sdk"
# The SDK releases this package drives. `install` asks npm for one of them,
# so it never brings in a release from before the bridge or a later major one.
SDK_MAJOR = 1
INSTALL_SPEC = f"{PACKAGE}@^{SDK_MAJOR}.0.0"
BRIDGE_SCRIPT = Path("dist") / "bridge-main.js"
BRIDGE_COMMAND = "quantum-chess-sdk-bridge"


def default_install_dir() -> Path:
    """Where ``python -m quantum_chess_sdk install`` puts the npm package."""
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "quantum-chess-sdk"


@contextmanager
def _sigint_held() -> Iterator[None]:
    """Hold one SIGINT for the block, then deliver it to the handler that was there.

    A second SIGINT during the block goes to that handler at once, so a send
    stuck on a bridge that stopped reading can still be stopped. Only the
    main thread runs Python's signal handlers, so elsewhere, or when the
    handler is SIG_IGN or wasn't set from Python, the block runs as it is.
    """
    old = signal.getsignal(signal.SIGINT)
    if threading.current_thread() is not threading.main_thread() or old is None or old == signal.SIG_IGN:
        yield
        return
    held: List[int] = []

    def hold(signum: int, frame: Any) -> None:
        if not held:
            held.append(signum)
            return
        held.clear()
        signal.signal(signal.SIGINT, old)
        if callable(old):
            old(signum, frame)
        else:
            signal.raise_signal(signal.SIGINT)

    signal.signal(signal.SIGINT, hold)
    try:
        yield
    finally:
        signal.signal(signal.SIGINT, old)
        if held:
            signal.raise_signal(signal.SIGINT)


class BridgeError(RuntimeError):
    """The SDK refused a request, or the bridge could not be started.

    ``code`` is the error code the bridge sent with a refused request:
    ``bad_request`` (the request is wrong: its message says how),
    ``bad_start``, ``game_over``, ``illegal_move``, ``no_measurement``,
    ``impossible_outcome``, ``size_limit`` or ``internal``. It is ``None`` when the failure is this client's own: the
    bridge could not be started, has exited, or sent a reply out of order.
    """

    def __init__(self, message: str, code: Optional[str] = None):
        super().__init__(message)
        self.code = code


def _split(command: str) -> List[str]:
    if os.name != "nt":
        return shlex.split(command)
    # POSIX splitting reads a backslash as an escape, which eats Windows paths.
    # Non-POSIX splitting keeps a token's surrounding quotes, and Popen would
    # quote them again, so they come off here.
    return [_unquote(t) for t in shlex.split(command, posix=False)]


def _unquote(token: str) -> str:
    if len(token) >= 2 and token[0] == token[-1] and token[0] in "\"'":
        return token[1:-1]
    return token


def _find_command(command: Optional[Union[str, Sequence[str]]], sdk_dir: Optional[str]) -> List[str]:
    if command:
        return _split(command) if isinstance(command, str) else list(command)
    env_command = os.environ.get("QC_SDK_BRIDGE")
    if env_command:
        return _split(env_command)
    dirs: List[Path] = []
    chosen = sdk_dir or os.environ.get("QC_SDK_DIR")
    if chosen:
        dirs.append(Path(chosen))
    else:
        here = Path.cwd().resolve()
        dirs.extend([here, *here.parents, default_install_dir()])
    shim_name = BRIDGE_COMMAND + (".cmd" if os.name == "nt" else "")
    for d in dirs:
        script = d / "node_modules" / PACKAGE / BRIDGE_SCRIPT
        if script.is_file():
            return ["node", str(script)]
        shim = d / "node_modules" / ".bin" / shim_name
        if shim.is_file():
            return [str(shim)]
    install = f"npm install {PACKAGE}@^{SDK_MAJOR}"
    if chosen:
        raise BridgeError(
            f"no {PACKAGE} in {Path(chosen)} (QC_SDK_DIR or sdk_dir): "
            f"expected {Path(chosen) / 'node_modules' / PACKAGE}; run `{install}` there"
        )
    on_path = shutil.which(BRIDGE_COMMAND)
    if on_path:
        return [on_path]
    raise BridgeError(
        f"could not find {PACKAGE}: run `{install}` in your project, "
        "or `python -m quantum_chess_sdk install`, or set QC_SDK_DIR or QC_SDK_BRIDGE"
    )


class Bridge:
    """One Node process running the SDK. Use as a context manager, or call :meth:`close`.

    Requests are answered in order; one Bridge may be shared by threads, but
    each request waits for the one before it. For parallel self-play, give
    each worker process its own Bridge.

    ``command`` is the command line to run: a list, or a string that is split
    as a shell would.
    """

    def __init__(self, command: Optional[Union[str, Sequence[str]]] = None, sdk_dir: Optional[str] = None):
        argv = _find_command(command, sdk_dir)
        # The bridge runs outside the terminal's process group, so a Ctrl-C
        # reaches only this process, which handles it; in the group, it would
        # kill the bridge too. The bridge stops when its input closes: at
        # close(), or when this process exits whichever way.
        detach: Dict[str, Any] = (
            {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
        )
        try:
            self._proc = subprocess.Popen(
                argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=None,  # the SDK's diagnostics go straight to ours
                text=True,
                encoding="utf-8",
                bufsize=1,
                **detach,
            )
        except FileNotFoundError as e:
            raise BridgeError(f"could not start {argv[0]}: is Node installed?") from e
        self._lock = threading.Lock()
        self._next_id = 1
        # The id of a request whose reply was not read (the call was
        # interrupted): the reply is still in the pipe, and the next call skips it.
        self._unread: Optional[int] = None
        # Set when a request may have been sent in part: the bridge's input is no longer a clean sequence of lines.
        self._broken: Optional[str] = None
        # Handles of Explorers that were garbage-collected; closed by the next call.
        self._abandoned: Deque[int] = deque()
        # A failed start leaves no Bridge for the caller to close, so the
        # process is ended here whatever went wrong.
        try:
            self.hello: Dict[str, Any] = self.call("hello")
            if self.hello.get("protocol") != PROTOCOL:
                raise BridgeError(f"the SDK speaks bridge protocol {self.hello.get('protocol')}, this package speaks {PROTOCOL}")
        except BaseException:
            self.close()
            raise
        observation = self.hello["observation"]
        #: The length of an observation: planes x 64.
        self.observation_size: int = observation["size"]
        #: How many planes an observation has.
        self.observation_planes: int = observation["planes"]
        #: The labels of observation planes 0 to 11, ``P N B R Q K p n b r q k``; the SDK paper's table of planes gives the rest.
        self.observation_labels: List[str] = list(observation["labels"])
        #: How many action indices there are, 0 to action_count - 1.
        self.action_count: int = self.hello["action"]["count"]

    @property
    def spec(self) -> Dict[str, Any]:
        """What the SDK implements: cite these.

        Keys ``sdkRelease``, ``rulesVersion``, ``pgnFormatVersion`` and
        ``engineSha256`` (strings), and ``observationVersion``,
        ``actionVersion``, ``bridgeProtocol`` and ``botProtocol`` (integers).
        """
        return dict(self.hello["spec"])

    def call(self, op: str, **args: Any) -> Any:
        """Send one request and return its result; raise BridgeError if the SDK refused it."""
        with self._lock:
            while self._abandoned:
                try:
                    self._request("explorer.close", {"explorer": self._abandoned.popleft()})
                except BridgeError:
                    pass  # already closed, or the bridge is gone: the request below says so
            return self._request(op, args)

    def _release(self, explorer_id: int) -> None:
        """Queue a handle for closing. A garbage collector can run anywhere, even inside a call, so it only queues."""
        self._abandoned.append(explorer_id)

    def _request(self, op: str, args: Dict[str, Any]) -> Any:
        if self._broken is not None:
            raise BridgeError(f"this Bridge is broken ({self._broken}): close it and start a new one")
        if self._proc.poll() is not None:
            raise BridgeError(f"the bridge has exited (code {self._proc.returncode})")
        rid = self._next_id
        self._next_id += 1
        assert self._proc.stdin is not None and self._proc.stdout is not None
        message = json.dumps({"id": rid, "op": op, "args": args}) + "\n"
        # A reply left over from an interrupted call is skipped, and so is the
        # tail of a line the interrupt cut short.
        skipping = self._unread is not None
        # A Ctrl-C waits until the line has gone out whole and the call is
        # marked in flight, so its reply is skipped later; it is raised then.
        # A second Ctrl-C stops the send at once and breaks the bridge.
        with _sigint_held():
            try:
                self._proc.stdin.write(message)
                self._proc.stdin.flush()
            except OSError as e:
                self._broken = "a request could not be sent"
                raise BridgeError(f"could not send to the bridge (exit code {self._proc.poll()})") from e
            except BaseException:
                # Interrupted by something else while writing: the line may have gone out in part.
                self._broken = "a request was interrupted while it was being sent"
                raise
            self._unread = rid
        while True:
            line = self._proc.stdout.readline()  # an interrupt here leaves self._unread set
            if not line:
                raise BridgeError(f"the bridge closed its output (exit code {self._proc.poll()})")
            try:
                reply = json.loads(line)
            except ValueError as e:
                if skipping:
                    continue
                raise BridgeError(f"the bridge sent a line that isn't JSON: {line.strip()[:200]!r}") from e
            if not isinstance(reply, dict):
                if skipping:
                    continue
                raise BridgeError(f"the bridge sent a reply that isn't an object: {line.strip()[:200]!r}")
            reply_id = reply.get("id")
            if skipping and isinstance(reply_id, int) and reply_id < rid:
                continue
            if reply_id != rid:
                raise BridgeError(f"reply {reply_id} answers no request in flight (expected {rid})")
            self._unread = None
            break
        if not reply.get("ok"):
            error = reply.get("error") or {}
            raise BridgeError(error.get("message", "unknown error"), error.get("code"))
        return reply.get("result")

    def explorer(self, ruleset: Optional[str] = None, start: Optional[str] = None, max_ply: Optional[int] = None) -> "Explorer":
        """A new explorer at ``start``, the standard starting position when not given. See :class:`quantum_chess_sdk.Explorer`.

        ``start`` is a position string (a FEN alone is one); ``ruleset`` is
        named as a record's QCRuleset tag names it. ``max_ply`` is a ply from
        the starting FEN: once the position's ply reaches it the explorer is
        truncated, at once for a start at or past it.
        """
        from .explorer import Explorer

        args: Dict[str, Any] = {}
        if ruleset is not None:
            args["ruleset"] = ruleset
        if start is not None:
            args["start"] = start
        if max_ply is not None:
            args["maxPly"] = max_ply
        return Explorer(self, self.call("explorer.new", **args)["explorer"])

    def decode(self, action: int) -> Dict[str, Any]:
        """The move an action index names, as the SDK's move object: a dict with ``type`` and squares (0 to 63, a1 = 0), e.g. ``{"type": "standard", "from": 51, "to": 50}``.

        An index that names no move is a ``bad_request``.
        """
        return dict(self.call("action.decode", action=operator.index(action))["move"])

    def encode(self, move: Move) -> int:
        """The action index of a move string, e.g. ``"e2-e4"``. An index is its own index.

        A string that doesn't read as a move, or that ends in an outcome, is a ``bad_request``.
        """
        return int(self.call("action.encode", move=_move_arg(move))["action"])

    def read_record(self, pgn: str) -> "Record":
        """A valid PGN record's start, ruleset, moves and ending measurement. A record that isn't valid raises ``bad_start``."""
        from .explorer import Record, RecordMove

        r = self.call("record.read", pgn=pgn)
        moves = [RecordMove(m["move"], m["action"], m["outcome"]) for m in r["moves"]]
        return Record(r["start"], r["ruleset"], moves, r["endingMeasurement"])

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
