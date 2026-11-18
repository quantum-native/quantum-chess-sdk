"""``python -m quantum_chess_sdk install [dir]``: install the npm SDK where Bridge looks for it.

``python -m quantum_chess_sdk spec`` prints what the found SDK implements.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import List

from .bridge import INSTALL_SPEC, PACKAGE, Bridge, default_install_dir


def main(argv: List[str]) -> int:
    if not argv or argv[0] not in ("install", "spec"):
        print(__doc__.strip())
        return 2
    if argv[0] == "spec":
        with Bridge() as sdk:
            print(json.dumps(sdk.hello, indent=2))
        return 0
    target = Path(argv[1]) if len(argv) > 1 else default_install_dir()
    npm = shutil.which("npm")
    if npm is None:
        print("npm not found: install Node.js (which includes npm) first", file=sys.stderr)
        return 1
    target.mkdir(parents=True, exist_ok=True)
    if not (target / "package.json").exists():
        (target / "package.json").write_text('{"private": true}\n')
    print(f"installing {PACKAGE} into {target}; the engine it carries is under its own licence (see its LICENSE.md)", flush=True)
    return subprocess.call([npm, "install", "--no-fund", "--no-audit", INSTALL_SPEC], cwd=target)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
