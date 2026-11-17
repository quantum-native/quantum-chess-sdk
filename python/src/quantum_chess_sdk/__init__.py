"""Quantum Chess from Python, through the Node SDK.

    from quantum_chess_sdk import Bridge

    with Bridge() as sdk:
        env = sdk.env(ruleset="split merge", max_ply=300)
        while not env.state().done:
            env.step(env.legal_actions()[0])
        print(env.record(white="first", black="first"))

The rules are Quantum Chess Rules 1.0 and records are PGN 1.0; ``sdk.spec``
names both and the engine binary's SHA-256.
"""

from .bridge import Bridge, BridgeError, default_install_dir
from .env import Env, Record, RecordMove, State, StepResult

__all__ = ["Bridge", "BridgeError", "Env", "Record", "RecordMove", "State", "StepResult", "default_install_dir"]
__version__ = "1.0.0"
