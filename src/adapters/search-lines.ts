/**
 * Root lines from an aqaqaq xboard search, and the paired eval read off
 * them. Browser-safe: both the Node and the web xboard adapters use it.
 *
 * A paired search (`option MultiPV=2` + `option Pair classes=true`) scores
 * the best move and the best move of the other class (quantum = split or
 * merge, classical = everything else) in one search at one depth. The eval
 * bars and puzzle discovery both read their two numbers from it.
 */

/** One root line from a search's thinking output, white-perspective. */
export interface SearchLine {
  depth: number;
  cp: number;
  /** Engine SAN tokens, first move first ("Nc3", "Bc1^e3g5"). */
  pv: string[];
}

/**
 * Fold one thinking line into the current iteration's group, best first.
 * A new depth starts a new group. Lines arrive worst first, so each goes
 * to the front. A line whose first move is already in the group replaces
 * it: the engine posts the final iteration a second time when the search
 * ends.
 */
export function groupSearchLine(group: SearchLine[], line: SearchLine): SearchLine[] {
  const same = group.length > 0 && group[0].depth === line.depth ? group : [];
  const first = line.pv[0];
  return [line, ...same.filter((l) => first === undefined || l.pv[0] !== first)];
}

/**
 * The move tokens of a thinking line's PV field, first move first. A move
 * names a square ("Nf3", "Bc1^e3g5", "Na3c3^b5"), except castling ("O-O",
 * "O-O-O"), which names none and is kept by its own pattern.
 */
export function pvMoveTokens(field: string): string[] {
  return field
    .trim()
    .split(/\s+/)
    .filter((tok) => /[a-h][1-8]/.test(tok) || /^O-O(-O)?[+#]?$/.test(tok));
}

/** Splits and merges both carry "^" in engine SAN ("Bc1^e3g5", "Na3c3^b5"). */
export function isQuantumSan(san: string): boolean {
  return san.includes("^");
}

/**
 * The two eval-bar numbers from a paired search's lines (best first).
 * `quantumCp` is the best move of any kind. `classicalCp` is the best
 * classical move in the same quantum game, so when line 1 is classical the
 * two are equal, and a gap means a split or merge beats every plain move.
 * Null halves mean the search finished no iteration, or found no legal
 * classical move.
 */
export function pairedEvalFromLines(
  lines: SearchLine[],
): { classicalCp: number | null; quantumCp: number | null } {
  const best = lines[0];
  if (!best) return { classicalCp: null, quantumCp: null };
  if (!isQuantumSan(best.pv[0] ?? "")) return { classicalCp: best.cp, quantumCp: best.cp };
  const classical = lines.slice(1).find((l) => !isQuantumSan(l.pv[0] ?? ""));
  return { classicalCp: classical?.cp ?? null, quantumCp: best.cp };
}
