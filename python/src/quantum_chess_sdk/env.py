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
import sys
from array import array
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Union

if TYPE_CHECKING:
    from .bridge import Bridge

Move = Union[int, str]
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


class Env:
    """One game. Close it with :meth:`close`, or let its Bridge close."""

    def __init__(self, bridge: "Bridge", env_id: int):
        self._bridge = bridge
        self._id = env_id
        self._closed = False
        self.observation_size: int = bridge.hello["observation"]["size"]
        self.observation_planes: int = bridge.hello["observation"]["planes"]
        self.action_count: int = bridge.hello["action"]["count"]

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

    def observe_numpy(self):  # type: ignore[no-untyped-def]
        """:meth:`observe` as a numpy array of shape (planes, 8, 8), rank-major. Needs numpy."""
        import numpy as np  # optional dependency

        raw = base64.b64decode(self._call("env.observe")["planes"])
        return np.frombuffer(raw, dtype="<f4").reshape(self.observation_planes, 8, 8).copy()

    def chance(self, move: Move) -> Optional[float]:
        """The chance the move's measurement passes, read from the state now; None if it doesn't measure.

        Refused, as a step is, once the game is over (``game_over``) and for a
        move that isn't legal (``illegal_move``).
        """
        r = self._call("env.chance", move=move)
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
        args: Dict[str, Any] = {"move": move}
        if outcome is not None:
            args["outcome"] = outcome
        if ending is not None:
            args["ending"] = ending
        r = self._call("env.step", **args)
        return StepResult(
            move=r["move"],
            was_measurement=r["wasMeasurement"],
            measurement_passed=r["measurementPassed"],
            measurement_pass_probability=r["measurementPassProbability"],
            terminated=r["terminated"],
            truncated=r["truncated"],
            result=r["result"],
            reason=r["reason"],
            reward=r["reward"],
            ending_measurement=r["endingMeasurement"],
        )

    def bot_move(self, depth: int, seed: Optional[int] = None) -> str:
        """The reference bot's move here, at search depth ``depth`` (1 to 20) and search seed ``seed`` (default 1).

        The move string is written as a step writes it, without an outcome
        mark. The environment keeps a bot for each side, depth and seed, so
        calling this on each of the bot's turns from the start plays the
        reference bot's match moves; ``reset``, ``undo`` and ``close`` drop
        the bots. The environment doesn't change. Refused with ``game_over`` once
        the game is over, and with ``bad_request`` for a depth or seed out of
        range.
        """
        args: Dict[str, Any] = {"depth": depth}
        if seed is not None:
            args["seed"] = seed
        return str(self._call("bot.move", **args)["move"])

    def undo(self) -> bool:
        """Take back the last move, its measurement and any measured ending. False at the start."""
        return bool(self._call("env.undo")["undone"])

    def clone(self) -> "Env":
        """An independent copy at this position. It can't undo past where it was made."""
        return Env(self._bridge, self._call("env.clone")["env"])

    def pairs(self) -> List[Dict[str, Any]]:
        """Joint occupancy and relative phase of every pair of superposed squares (keys a, b, p00, p01, p10, p11, phase)."""
        return list(self._call("env.pairs")["pairs"])

    def record(self, white: Optional[str] = None, black: Optional[str] = None) -> str:
        """The game so far as a Quantum Chess PGN 1.0 record."""
        args = {k: v for k, v in (("white", white), ("black", black)) if v is not None}
        return str(self._call("env.record", **args)["pgn"])

    def close(self) -> None:
        """Close the environment. Closing it a second time does nothing."""
        if self._closed:
            return
        self._closed = True
        self._bridge.call("env.close", env=self._id)

    @staticmethod
    def _state(r: Dict[str, Any]) -> State:
        return State(r["pliesPlayed"], r["sideToMove"], r["done"], r["result"], r["reason"], r["position"])
