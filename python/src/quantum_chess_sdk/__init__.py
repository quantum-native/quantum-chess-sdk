"""Quantum Chess from Python, through the Node SDK.

    from quantum_chess_sdk import Bridge

    with Bridge() as sdk:
        explorer = sdk.explorer(ruleset="split merge", max_ply=300)
        while explorer.legal_actions():
            explorer.apply(explorer.legal_actions()[0], ending_measurement="random")
        print(explorer.record(white="first", black="first"))

The rules are Quantum Chess Rules 1.0 and records are PGN 1.0; ``sdk.spec``
names both and the engine binary's SHA-256.
"""

from .bridge import Bridge, BridgeError, default_install_dir
from .explorer import ApplyResult, Ending, Explorer, Odds, Record, RecordMove, State

__all__ = [
    "ApplyResult",
    "Bridge",
    "BridgeError",
    "Ending",
    "Explorer",
    "Odds",
    "Record",
    "RecordMove",
    "State",
    "default_install_dir",
]
__version__ = "1.0.1"
