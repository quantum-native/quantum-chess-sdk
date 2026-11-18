"""A step-at-a-time Quantum Chess environment, for reinforcement learning and search.

Each :class:`Env` is a QCEnv in the SDK on the other end of a
:class:`~quantum_chess_sdk.Bridge`. Moves are action indices (the SDK's
fixed action space) or move strings in the rules' notation.

Measurements are chance events. :meth:`Env.chance` gives a move's odds
before it is played, and :meth:`Env.step` lets the engine draw the outcome,
as in a real game. An experiment may fix an outcome (``outcome="m1"`` or
``"m0"``), and the outcomes of an ending by measurement (``ending=``), to
explore a branch or replay a record: a simulator facility, which a game
played on quantum hardware does not have.
"""

from __future__ import annotations

import base64
import operator
import sys
import weakref
from array import array
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple, Union

if TYPE_CHECKING:
    import numpy as np
    from numpy.typing import NDArray

    from .bridge import Bridge

# A move string, or an action index: an int, or anything with __index__ (a numpy integer).
Move = Union[int, str]
# The labels of observation planes 0 to 11, as the spec's table of planes gives them.
# The bridge sends them in its hello, and an Env uses what it sends.
OBSERVATION_LABELS: Tuple[str, ...] = ("P", "N", "B", "R", "Q", "K", "p", "n", "b", "r", "q", "k")
Ending = List[Dict[str, int]]


@dataclass(frozen=True)
class StepResult:
    """What a step did. ``reward`` is from the mover's side: 1 won, -1 lost, 0 otherwise."""

    move: str
    was_measurement: bool
    measurement_passed: Optional[bool]
    measurement_pass_probability: Optional[float]
    terminated: bool
    truncated: bool
    result: Optional[str]
    reason: Optional[str]
    reward: float
    ending_measurement: Optional[Ending]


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
    ``ruleset`` its ruleset, the arguments :meth:`Bridge.env` takes.
    Stepping each move with its outcome, and the last with ``ending``, plays
    the recorded game.
    """

    start: str
    ruleset: str
    moves: List[RecordMove]
    ending: Optional[Ending]


@dataclass(frozen=True)
class State:
    plies_played: int
    side_to_move: str
    done: bool
    result: Optional[str]
    reason: Optional[str]
    position: str


def _move_arg(move: Any) -> Any:
    """A move string as it is; anything else as an int, through ``__index__``, so a numpy integer works."""
    return move if isinstance(move, str) else operator.index(move)


class Env:
    """One game. Close it with :meth:`close` or use it in ``with``.

    An Env that is garbage-collected without being closed is closed for you,
    but a clone you are done with should be closed, as it holds memory in the
    SDK until then.

    ``observation_labels`` are the labels of observation planes 0 to 11 (the
    remaining planes are in the SDK paper's table of planes).
    """

    def __init__(self, bridge: "Bridge", env_id: int):
        self._bridge = bridge
        self._id = env_id
        self._closed = False
        # Runs when the Env is collected without close(); close() detaches it.
        self._finalizer = weakref.finalize(self, bridge._release, env_id)
        self._finalizer.atexit = False
        self.observation_size: int = bridge.hello["observation"]["size"]
        self.observation_planes: int = bridge.hello["observation"]["planes"]
        self.observation_labels: List[str] = list(bridge.hello["observation"].get("labels", OBSERVATION_LABELS))
        self.action_count: int = bridge.hello["action"]["count"]

    def __enter__(self) -> "Env":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _call(self, op: str, **args: Any) -> Any:
        return self._bridge.call(op, env=self._id, **args)

    def reset(self, start: Optional[str] = None) -> State:
        """Start over, from the env's start or from ``start`` (a position string; a FEN alone is one)."""
        return self._state(self._call("env.reset", **({} if start is None else {"start": start})))

    def state(self) -> State:
        return self._state(self._call("env.state"))

    def legal_actions(self) -> List[int]:
        """The legal moves as action indices, ascending."""
        return list(self._call("env.legal")["actions"])

    def observe(self) -> "array[float]":
        """The position as planes of 64 squares, float32, plane by plane (a1 = 0, h8 = 63).

        It is what a player sees: labels and each square's own probability.
        The correlations are in :meth:`pairs`; only the position string
        determines the quantum state.
        """
        planes = array("f")
        if planes.itemsize != 4:
            raise RuntimeError("this Python's array('f') is not float32")
        planes.frombytes(base64.b64decode(self._call("env.observe")["planes"]))
        if sys.byteorder == "big":
            planes.byteswap()  # the bridge sends little-endian float32
        return planes

    def observe_numpy(self) -> "NDArray[np.float32]":
        """:meth:`observe` as a numpy array of shape (planes, 8, 8), rank-major. Needs numpy."""
        try:
            import numpy as np  # optional dependency
        except ModuleNotFoundError as e:
            raise ModuleNotFoundError("observe_numpy needs numpy: pip install 'quantum-chess-sdk[numpy]'", name="numpy") from e

        raw = base64.b64decode(self._call("env.observe")["planes"])
        return np.frombuffer(raw, dtype="<f4").reshape(self.observation_planes, 8, 8).copy()

    def chance(self, move: Move) -> Optional[float]:
        """The chance the move's measurement passes, read from the state now; None if it doesn't measure.

        Refused, as a step is, once the game is over (``game_over``) and for a
        move that isn't legal (``illegal_move``).
        """
        r = self._call("env.chance", move=_move_arg(move))
        return None if r is None else float(r["pass"])

    def step(self, move: Move, outcome: Optional[str] = None, ending: Optional[Ending] = None) -> StepResult:
        """Play a move. ``outcome`` fixes its measurement ("m1" passes, "m0" fails).

        ``ending`` fixes the outcomes of the ending by measurement the step
        reaches, in the form the step returns as ``ending_measurement``: a
        list of ``{"square": s, "outcome": 0 or 1}``, one per square the
        ending measures, in the order a1 to h8. The step refuses it with
        ``no_measurement`` when it doesn't end the game by measurement, and
        with ``impossible_outcome`` when the list names other squares or an
        outcome that can't happen.

        A move string that ends in an outcome mark (``.m1``, ``.m0``) is a
        ``bad_move``, here and in every call that takes a move: the outcome
        is this argument alone.

        A refused step raises :class:`BridgeError` and changes nothing. Its
        ``code`` is ``game_over``, ``illegal_move``, ``no_measurement`` (an
        outcome for a move that doesn't measure), ``impossible_outcome`` (an
        outcome that can't happen) or ``size_limit``.
        """
        args: Dict[str, Any] = {"move": _move_arg(move)}
        if outcome is not None:
            args["outcome"] = outcome
        if ending is not None:
            args["ending"] = ending
        r = self._call("env.step", **args)
        return StepResult(
            move=r["move"],
            was_measurement=r["wasMeasurement"],
            measurement_passed=r["measurementPassed"],
            measurement_pass_probability=None if r["measurementPassProbability"] is None else float(r["measurementPassProbability"]),
            terminated=r["terminated"],
            truncated=r["truncated"],
            result=r["result"],
            reason=r["reason"],
            reward=float(r["reward"]),
            ending_measurement=r["endingMeasurement"],
        )

    def decode(self, action: int) -> Dict[str, Any]:
        """The move an action index names, as the SDK's move object: a dict with ``type`` and squares (0 to 63, a1 = 0), e.g. ``{"type": "standard", "from": 51, "to": 50}``.

        An index that names no move is a ``bad_move``.
        """
        return dict(self._bridge.call("action.decode", action=operator.index(action))["move"])

    def undo(self) -> bool:
        """Take back the last move, its measurement and any measured ending. False at the start."""
        return bool(self._call("env.undo")["undone"])

    def clone(self) -> "Env":
        """An independent copy at this position. It can't undo past where it was made."""
        return Env(self._bridge, self._call("env.clone")["env"])

    def pairs(self) -> List[Dict[str, Any]]:
        """Joint occupancy and relative phase of every pair of superposed squares (keys a, b, p00, p01, p10, p11, phase)."""
        return list(self._call("env.pairs")["pairs"])

    def record(self, white: Optional[str] = None, black: Optional[str] = None, event: Optional[str] = None) -> str:
        """The game so far as a Quantum Chess PGN 1.0 record. ``event`` names its Event tag, "?" when not given."""
        args = {k: v for k, v in (("white", white), ("black", black), ("event", event)) if v is not None}
        return str(self._call("env.record", **args)["pgn"])

    def close(self) -> None:
        """Close the environment. Closing it a second time does nothing."""
        if self._closed:
            return
        self._closed = True
        self._finalizer.detach()
        self._bridge.call("env.close", env=self._id)

    @staticmethod
    def _state(r: Dict[str, Any]) -> State:
        return State(r["pliesPlayed"], r["sideToMove"], r["done"], r["result"], r["reason"], r["position"])
