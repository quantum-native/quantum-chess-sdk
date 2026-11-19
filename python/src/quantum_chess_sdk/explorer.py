"""A Quantum Chess position to play moves on and take them back, for search and reinforcement learning.

Each :class:`Explorer` is a QCExplorer in the SDK on the other end of a
:class:`~quantum_chess_sdk.Bridge`. Moves are action indices (the SDK's
fixed action space) or move strings in the rules' notation.

Measurements are chance events. :meth:`Explorer.chance` gives a move's odds
before it is played, and :meth:`Explorer.apply` lets the engine draw the
outcome, as in a real game. An experiment may fix an outcome
(``outcome="m1"`` or ``"m0"``), and the outcomes of an ending by measurement
(``ending_measurement=``), to explore a branch or replay a record: a simulator facility,
which a game played on quantum hardware does not have.
"""

from __future__ import annotations

import base64
import operator
import sys
import weakref
from array import array
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Dict, List, Literal, Optional, Tuple, Union

if TYPE_CHECKING:
    import numpy as np
    from numpy.typing import NDArray

    from .bridge import Bridge

# A move string, or an action index: an int, or anything with __index__ (a numpy integer).
Move = Union[int, str]
# The labels of observation planes 0 to 11, as the spec's table of planes gives them.
# The bridge sends them in its hello, and an Explorer uses what it sends.
OBSERVATION_LABELS: Tuple[str, ...] = ("P", "N", "B", "R", "Q", "K", "p", "n", "b", "r", "q", "k")
# The outcomes of an ending by measurement: {"square": 0 to 63, "outcome": 0 or 1}, one per square it measures, a1 to h8.
EndingMeasurement = List[Dict[str, int]]
# Numbers that draw an ending by measurement: {"numbers": [...]}, each in [0, 1), one per square it measures.
EndingNumbers = Dict[str, List[float]]


@dataclass(frozen=True)
class Odds:
    """The chances of each result. A decided ending has 1 for its result."""

    white_win: float
    black_win: float
    draw: float


@dataclass(frozen=True)
class Ending:
    """The end of a game.

    ``reason`` is ``king_capture``, ``measurement``, ``annihilation``,
    ``no_legal_move``, ``fifty_move`` or ``repetition``. The last two end the
    game by measuring the board: ``odds`` are the exact chances of each
    result, and ``result`` is ``None`` until that measurement is drawn
    (``apply``'s ``ending_measurement``). With nothing in superposition
    there is nothing to draw, and ``result`` is set at once. Every other ending is decided, and ``result``
    is ``white_win``, ``black_win`` or ``draw``.
    """

    reason: str
    odds: Odds
    result: Optional[str]


@dataclass(frozen=True)
class ApplyResult:
    """What a move did.

    ``move`` is its string with its outcome mark. ``ending`` is set when the
    move ended the game. ``truncated`` is true when the move reached the ply
    limit without an ending. ``ending_measurement`` is the outcomes of the
    ending's measurement when it was drawn, in the form ``apply`` takes it.
    """

    move: str
    was_measurement: bool
    measurement_passed: Optional[bool]
    measurement_pass_probability: Optional[float]
    ending: Optional[Ending]
    truncated: bool
    ending_measurement: Optional[EndingMeasurement]


@dataclass(frozen=True)
class RecordMove:
    """One move of a record: its string without the outcome mark, its action index (None for a move with a rider) and its outcome."""

    move: str
    action: Optional[int]
    outcome: Optional[str]


@dataclass(frozen=True)
class Record:
    """A PGN record as :meth:`Bridge.read_record` reads it.

    ``start`` is the position string of its start (FEN and setup moves) and
    ``ruleset`` its ruleset, the arguments :meth:`Bridge.explorer` takes.
    Applying each move with its outcome, and the last with
    ``ending_measurement``, plays the recorded game.
    """

    start: str
    ruleset: str
    moves: List[RecordMove]
    ending_measurement: Optional[EndingMeasurement]


@dataclass(frozen=True)
class State:
    """Where the explorer stands.

    ``ply`` is the position's ply from the starting FEN, the ply its next
    move gets (White's move in fullmove n has ply 2(n-1), Black's one more);
    the ply limit is a ply too. ``ending`` is ``None`` while the game goes
    on. ``truncated`` is true when the ply limit cut the game off with no
    ending. ``position`` is the position string, which alone determines the
    quantum state.
    """

    ply: int
    side_to_move: str
    ending: Optional[Ending]
    truncated: bool
    position: str


def _move_arg(move: Any) -> Any:
    """A move string as it is; anything else as an int, through ``__index__``, so a numpy integer works."""
    return move if isinstance(move, str) else operator.index(move)


def _float(x: Optional[float]) -> Optional[float]:
    return None if x is None else float(x)


def _ending(r: Optional[Dict[str, Any]]) -> Optional[Ending]:
    if r is None:
        return None
    odds = r["odds"]
    return Ending(r["reason"], Odds(float(odds["white_win"]), float(odds["black_win"]), float(odds["draw"])), r["result"])


class Explorer:
    """One position to play moves on. Close it with :meth:`close` or use it in ``with``.

    An Explorer that is garbage-collected without being closed is closed for
    you, but a fork you are done with should be closed, as it holds memory in
    the SDK until then. A new episode is a new Explorer.

    ``observation_labels`` are the labels of observation planes 0 to 11 (the
    remaining planes are in the SDK paper's table of planes).
    """

    def __init__(self, bridge: "Bridge", explorer_id: int):
        self._bridge = bridge
        self._id = explorer_id
        self._closed = False
        # Runs when the Explorer is collected without close(); close() detaches it.
        self._finalizer = weakref.finalize(self, bridge._release, explorer_id)
        self._finalizer.atexit = False
        self.observation_size: int = bridge.hello["observation"]["size"]
        self.observation_planes: int = bridge.hello["observation"]["planes"]
        self.observation_labels: List[str] = list(bridge.hello["observation"].get("labels", OBSERVATION_LABELS))
        self.action_count: int = bridge.hello["action"]["count"]

    def __enter__(self) -> "Explorer":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _call(self, op: str, **args: Any) -> Any:
        return self._bridge.call(op, explorer=self._id, **args)

    def state(self) -> State:
        r = self._call("explorer.state")
        return State(r["ply"], r["sideToMove"], _ending(r["ending"]), r["truncated"], r["position"])

    def legal_actions(self) -> List[int]:
        """The legal moves as action indices, ascending. Empty once the game is over or truncated."""
        return list(self._call("explorer.legal")["actions"])

    def observe(self) -> "array[float]":
        """The position as planes of 64 squares, float32, plane by plane (a1 = 0, h8 = 63).

        It is what a player sees: labels and each square's own probability.
        The correlations are in :meth:`pairs`; only the position string
        determines the quantum state.
        """
        planes = array("f")
        if planes.itemsize != 4:
            raise RuntimeError("this Python's array('f') is not float32")
        planes.frombytes(base64.b64decode(self._call("explorer.observe")["planes"]))
        if sys.byteorder == "big":
            planes.byteswap()  # the bridge sends little-endian float32
        return planes

    def observe_numpy(self) -> "NDArray[np.float32]":
        """:meth:`observe` as a numpy array of shape (planes, 8, 8), rank-major. Needs numpy."""
        try:
            import numpy as np  # optional dependency
        except ModuleNotFoundError as e:
            raise ModuleNotFoundError("observe_numpy needs numpy: pip install 'quantum-chess-sdk[numpy]'", name="numpy") from e

        raw = base64.b64decode(self._call("explorer.observe")["planes"])
        return np.frombuffer(raw, dtype="<f4").reshape(self.observation_planes, 8, 8).copy()

    def chance(self, move: Move) -> Optional[float]:
        """The chance the move's measurement passes, read from the state now; None if it doesn't measure.

        Refused, as :meth:`apply` is, once the game is over or truncated
        (``game_over``) and for a move that isn't legal (``illegal_move``).
        """
        return _float(self._call("explorer.chance", move=_move_arg(move))["measurementPassProbability"])

    def apply(self, move: Move, outcome: Optional[str] = None, ending_measurement: Union[Literal["random"], EndingNumbers, EndingMeasurement, None] = None) -> ApplyResult:
        """Play a move. ``outcome`` fixes its measurement ("m1" passes, "m0" fails).

        ``ending_measurement`` measures the board for an ending by measurement
        (``fifty_move``, ``repetition``) the move reaches. ``"random"`` lets the
        engine draw the outcomes, as a game does, and does nothing on a move that
        reaches no such ending, so an episode can pass it on every move.

        ``{"numbers": [...]}`` draws them from the caller's numbers, so a run
        seeded with its own generator repeats exactly, its ending included:
        one number in [0, 1) for each square the ending measures, in the order
        a1 to h8. A square is found occupied when its number is below its
        probability of being occupied given the squares measured before it,
        and empty otherwise. Numbers past the last square are not used, so 64
        always suffice. Fewer numbers than squares, or a number outside
        [0, 1), is a ``bad_request`` and the move isn't played. Like
        ``"random"``, the numbers do nothing on a move that reaches no such
        ending, so an episode can pass fresh ones on every move::

            explorer.apply(action, ending_measurement={"numbers": [rng.random() for _ in range(64)]})

        A list fixes them, in the form the result returns them: ``{"square": s, "outcome": 0 or 1}``, one per
        square the ending measures, in the order a1 to h8. A list is refused
        with ``no_measurement`` when the move doesn't end the game by
        measurement, and with ``impossible_outcome`` when it names other
        squares or an outcome that can't happen. Without it such a
        move ends the game with the ending's odds and no result, which is
        what a search wants, unless nothing is in superposition: the
        ending then measures no square and has its result all the same.

        A move string that ends in an outcome mark (``.m1``, ``.m0``) is a
        ``bad_move``, here and in every call that takes a move: the outcome
        is this argument alone.

        A refused move raises :class:`BridgeError` and changes nothing. Its
        ``code`` is ``game_over`` (the game is over, or the ply limit is
        reached), ``illegal_move``, ``no_measurement`` (an outcome for a move
        that doesn't measure), ``impossible_outcome`` (an outcome that can't
        happen) or ``size_limit``.
        """
        args: Dict[str, Any] = {"move": _move_arg(move)}
        if outcome is not None:
            args["outcome"] = outcome
        if ending_measurement is not None:
            args["endingMeasurement"] = ending_measurement
        r = self._call("explorer.apply", **args)
        return ApplyResult(
            move=r["move"],
            was_measurement=r["wasMeasurement"],
            measurement_passed=r["measurementPassed"],
            measurement_pass_probability=_float(r["measurementPassProbability"]),
            ending=_ending(r["ending"]),
            truncated=r["truncated"],
            ending_measurement=r["endingMeasurement"],
        )

    def decode(self, action: int) -> Dict[str, Any]:
        """The move an action index names, as the SDK's move object: a dict with ``type`` and squares (0 to 63, a1 = 0), e.g. ``{"type": "standard", "from": 51, "to": 50}``.

        An index that names no move is a ``bad_move``.
        """
        return dict(self._bridge.call("action.decode", action=operator.index(action))["move"])

    def encode(self, move: Move) -> int:
        """The action index of a move string, e.g. ``"e2-e4"``. An index is its own index.

        A string that doesn't read as a move, or that ends in an outcome, is a ``bad_move``.
        """
        return int(self._bridge.call("action.encode", move=_move_arg(move))["action"])

    def undo(self) -> bool:
        """Take back the last move, its measurement and any measured ending. False at the position the explorer was made at."""
        return bool(self._call("explorer.undo")["undone"])

    def fork(self) -> "Explorer":
        """An independent explorer at this position.

        It can't undo past where it was made, and it has this one's ply
        limit.
        """
        return Explorer(self._bridge, self._call("explorer.fork")["explorer"])

    def pairs(self) -> List[Dict[str, Any]]:
        """Joint occupancy and relative phase of every pair of superposed squares (keys a, b, p00, p01, p10, p11, phase)."""
        return list(self._call("explorer.pairs")["pairs"])

    def record(self, white: Optional[str] = None, black: Optional[str] = None, event: Optional[str] = None) -> str:
        """The game so far as a Quantum Chess PGN 1.0 record. ``event`` names its Event tag, "?" when not given.

        A game not over, or truncated, is recorded with the result ``*``. A
        game that ended by a measurement that wasn't drawn has no record: it
        raises a BridgeError with code ``no_measurement``, so apply its last
        move with ``ending_measurement`` first.
        """
        args = {k: v for k, v in (("white", white), ("black", black), ("event", event)) if v is not None}
        return str(self._call("explorer.record", **args)["pgn"])

    def close(self) -> None:
        """Close the explorer. Closing it a second time does nothing."""
        if self._closed:
            return
        self._closed = True
        self._finalizer.detach()
        self._bridge.call("explorer.close", explorer=self._id)
