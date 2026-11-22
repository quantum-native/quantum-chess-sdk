#!/bin/bash
# Re-vendor the SDK source from the quantum-chess monorepo.
#
# The published package bundles its own copies of qc-core and qc-quantum
# under src/core and src/quantum, with package imports rewritten to
# relative paths. This script reproduces that vendoring deterministically
# so the SDK can be kept in sync with the engine instead of hand-copied.
#
# Usage:
#   MONO=/path/to/quantum-chess/web-native bash scripts/sync-from-monorepo.sh
#
# Everything under packages/qc-sdk/src is vendored as is. The Node-only
# code (the aqaqaq adapters, the parallel runner, the reference bot, the
# rating and the bridge) sits behind the "./node" entry, src/node.ts; the
# "." entry must stay free of node: builtins, which test/package.test.ts
# checks on the built bundle.
#
# Also copied:
#   - the rules paper's reference games, into reference/, which the package
#     ships and the conformance test replays;
#   - the SDK specification's test vectors and the note on their layout, into
#     reference/ as well, which checkTestVectors runs;
#   - the reference bot's pinned aqaqaq build, into ai/;
#   - the scripts and the strength run behind the specification's measurements,
#     into research/, which the repository carries and the package doesn't;
#   - the Python package, into python/.
#
# Last, THIRD-PARTY-NOTICES.md is rewritten from the list the app ships its
# own notices from, so an engine never arrives here without the notices it owes.
set -euo pipefail

SDK="$(cd "$(dirname "$0")/.." && pwd)"
# The monorepo is expected beside this repository unless MONO names it.
MONO="${MONO:-$(dirname "$SDK")/quantum-chess/web-native}"
PKGS="$MONO/packages"
DST="$SDK/src"

[ -d "$PKGS/qc-sdk/src" ] || { echo "monorepo not found at $PKGS"; exit 1; }

echo "Vendoring from $PKGS -> $DST"

# --- core: copy verbatim (internal imports already relative) ---
rm -rf "$DST/core"; mkdir -p "$DST/core"
cp "$PKGS/qc-core/src/"*.ts "$DST/core/"

# --- quantum: copy + wasm payload; rewrite core import to ../core ---
rm -rf "$DST/quantum"; mkdir -p "$DST/quantum/wasm"
cp "$PKGS/qc-quantum/src/"*.ts "$DST/quantum/"
cp "$PKGS/qc-quantum/src/wasm/qc-game.js" "$PKGS/qc-quantum/src/wasm/qc-game.wasm" "$DST/quantum/wasm/"
sed -i '' 's#@quantum-native/quantum-chess-core#../core#g' "$DST/quantum/"*.ts

# --- sdk top level ---
# Clear every vendored top-level file first, so a file the monorepo deleted
# or renamed does not linger here (src/explorer.ts did, for two releases).
find "$DST" -maxdepth 1 -name '*.ts' -delete
cp "$PKGS/qc-sdk/src/"*.ts "$DST/"
sed -i '' 's#@quantum-native/quantum-chess-core#./core#g; s#@quantum-native/quantum-chess-quantum#./quantum#g' "$DST/"*.ts

# --- sdk subfolders: each one the monorepo has (adapters, research) ---
# The list comes from the monorepo, so a folder it deletes (tournament did,
# before 1.0.0) is dropped here and doesn't stop the sync.
for dir in "$DST/"*/; do
  d="$(basename "$dir")"
  case "$d" in core|quantum) continue ;; esac
  [ -d "$PKGS/qc-sdk/src/$d" ] || rm -rf "$DST/$d"
done
for dir in "$PKGS/qc-sdk/src/"*/; do
  d="$(basename "$dir")"
  rm -rf "$DST/$d"; mkdir -p "$DST/$d"
  cp "$PKGS/qc-sdk/src/$d/"*.ts "$DST/$d/"
  sed -i '' 's#@quantum-native/quantum-chess-core#../core#g; s#@quantum-native/quantum-chess-quantum#../quantum#g' "$DST/$d/"*.ts
done
if find "$PKGS/qc-sdk/src" -mindepth 2 -type d | grep -q .; then
  echo "packages/qc-sdk/src has a folder this script does not vendor:"; find "$PKGS/qc-sdk/src" -mindepth 2 -type d; exit 1
fi
known="adapters research tournament"
for d in "$PKGS/qc-sdk/src/"*/; do
  n="$(basename "$d")"
  case " $known " in *" $n "*) ;; *) echo "packages/qc-sdk/src/$n is not vendored; add it here"; exit 1 ;; esac
done

# --- reference games: the rules paper's published file ---
REF="$(cd "$MONO/.." && pwd)/docs/papers/qc-rules/reference"
rm -rf "$SDK/reference"; mkdir -p "$SDK/reference"
cp "$REF/"qc-rules-*-reference-games.json "$SDK/reference/"

# --- test vectors: the SDK specification's published file ---
VEC="$(cd "$MONO/.." && pwd)/docs/papers/qc-sdk/reference"
cp "$VEC/"qc-sdk-*-test-vectors.json "$SDK/reference/"
cp "$VEC/README.md" "$SDK/reference/qc-sdk-test-vectors.md"

# --- the reference bot's openings, shipped so a rating can read them from the installed package ---
# In the monorepo, reference/reference-bot-openings.json is a symlink to
# research/reference-bot/openings.json; src/rating.ts reads it at that path.
# cp -L copies the file it points to, so the package ships a real file.
cp -L "$PKGS/qc-sdk/reference/reference-bot-openings.json" "$SDK/reference/reference-bot-openings.json"
[ -f "$SDK/reference/reference-bot-openings.json" ] && [ ! -L "$SDK/reference/reference-bot-openings.json" ] \
  || { echo "reference/reference-bot-openings.json is not a regular file"; exit 1; }
cmp -s "$SDK/reference/reference-bot-openings.json" "$PKGS/qc-sdk/research/reference-bot/openings.json" \
  || { echo "reference/reference-bot-openings.json differs from research/reference-bot/openings.json"; exit 1; }

# --- the reference bot's engine build ---
rm -rf "$SDK/ai"; mkdir -p "$SDK/ai"
cp "$PKGS/qc-sdk/ai/"aqaqaq-*.js "$PKGS/qc-sdk/ai/"aqaqaq-*.wasm "$SDK/ai/"

# --- the Python package ---
rm -rf "$SDK/python"
mkdir -p "$SDK/python"
(cd "$PKGS/qc-sdk/python" && find . -type f ! -path '*/__pycache__/*' ! -name '*.pyc' ! -path '*.egg-info/*' ! -path './build/*' ! -path './dist/*' \
  -exec sh -c 'mkdir -p "$1/$(dirname "$2")" && cp "$2" "$1/$2"' _ "$SDK/python" {} \;)

# --- the engines must be the builds the monorepo names ---
want="$(sed -n 's/.*QC_GAME_WASM_SHA256 = "\([0-9a-f]*\)".*/\1/p' "$DST/quantum/engineBuild.ts")"
have="$(shasum -a 256 "$DST/quantum/wasm/qc-game.wasm" | cut -d' ' -f1)"
[ "$want" = "$have" ] || { echo "qc-game.wasm is $have but engineBuild.ts names $want"; exit 1; }

build="$(sed -n 's/^ *build: "\([0-9a-f]*\)".*/\1/p' "$DST/reference-bot.ts" | head -1)"
botWant="$(sed -n 's/^ *wasmSha256: "\([0-9a-f]*\)".*/\1/p' "$DST/reference-bot.ts" | head -1)"
[ -f "$SDK/ai/aqaqaq-$build.wasm" ] || { echo "reference-bot.ts names build $build but ai/ has no aqaqaq-$build.wasm"; exit 1; }
botHave="$(shasum -a 256 "$SDK/ai/aqaqaq-$build.wasm" | cut -d' ' -f1)"
[ "$botWant" = "$botHave" ] || { echo "ai/aqaqaq-$build.wasm is $botHave but reference-bot.ts names $botWant"; exit 1; }
[ "$(ls "$SDK/ai/"*.wasm | wc -l | tr -d ' ')" = 1 ] || { echo "ai/ holds more than the one pinned build"; exit 1; }

# --- the measurements the SDK specification quotes (its section "Measurements") ---
# research/ holds the scripts, the explorer's cost run and the strength run the specification
# names, with README.md, which this repository owns. The monorepo's research
# folder holds much more; only what the specification points to comes here.
RS="$PKGS/qc-sdk/research"
RD="$SDK/research"
rm -rf "$RD/state-size" "$RD/reference-bot" "$RD/explorer-costs"; rm -f "$RD/"*.ts
mkdir -p "$RD/state-size" "$RD/reference-bot/runs/$build" "$RD/explorer-costs/results"
cp "$RS/state-size.ts" "$RS/explorer-costs.ts" "$RD/"
cp "$RS/explorer-costs/long-game.json" "$RD/explorer-costs/"
# The cost results the SDK paper's figures were generated from, named in its costs-macros.tex.
costs="$(sed -n 's/^\\newcommand{\\costsRevision}{\([0-9a-f]*\)}.*/\1/p' "$(cd "$MONO/.." && pwd)/docs/papers/qc-sdk/costs-macros.tex")"
[ -n "$costs" ] && [ -f "$RS/explorer-costs/results/final-$costs.json" ] \
  || { echo "docs/papers/qc-sdk/costs-macros.tex names no results file in research/explorer-costs/results"; exit 1; }
cp "$RS/explorer-costs/results/final-$costs.txt" "$RS/explorer-costs/results/final-$costs.json" "$RD/explorer-costs/results/"
cp "$RS/state-size/results.json" "$RD/state-size/"
cp "$RS/reference-bot/measure.ts" "$RS/reference-bot/openings.ts" "$RS/reference-bot/players.ts" "$RS/reference-bot/table.ts" "$RS/reference-bot/verify.ts" "$RS/reference-bot/openings.json" "$RD/reference-bot/"
for f in games.json games.pgn guard.json strength.json; do
  cp "$RS/reference-bot/runs/$build/$f" "$RD/reference-bot/runs/$build/"
done
sed -i '' 's#@quantum-native/quantum-chess-core#../src/core#g; s#@quantum-native/quantum-chess-quantum#../src/quantum#g; s#packages/qc-sdk/research/#research/#g' "$RD/"*.ts
sed -i '' 's#@quantum-native/quantum-chess-core#../../src/core#g; s#@quantum-native/quantum-chess-quantum#../../src/quantum#g; s#packages/qc-sdk/research/#research/#g' "$RD/reference-bot/"*.ts
if grep -l '@quantum-native/quantum-chess-\(core\|quantum\)' "$RD/"*.ts "$RD/reference-bot/"*.ts; then
  echo "a research script still imports a monorepo package"; exit 1
fi
[ -f "$RD/README.md" ] || { echo "research/README.md is missing"; exit 1; }

# --- the open-source notices the engines owe ---
(cd "$SDK" && npx tsx scripts/third-party-notices.ts "$MONO")

echo "Done. Engine $have, reference bot aqaqaq-$build."
