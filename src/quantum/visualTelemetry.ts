import { isEmptyProbability, type QChessGameData } from "../core";

/** One square's existence probability, as the simulator holds it. */
export interface SquareVisualTelemetry {
  square: number;
  probability: number;
}

export interface EntanglementVisualLink {
  fromSquare: number;
  toSquare: number;
  strength: number;
  /** Positive = correlated (coexist), negative = anti-correlated (one or the other). */
  correlation?: number;
}

export interface RelativePhaseVisualLink {
  fromSquare: number;
  toSquare: number;
  radians: number;
  confidence: number;
}

/**
 * What the board's quantum overlays draw for one position: the
 * probabilities of the squares that hold a piece or a quantum property,
 * and the entanglement and relative-phase links when they were asked for.
 */
export interface QuantumVisualSnapshot {
  squares: SquareVisualTelemetry[];
  entanglement: EntanglementVisualLink[];
  relativePhase: RelativePhaseVisualLink[];
}

export interface QuantumVisualAdapter {
  getExistenceProbability(square: number): number;
  hasSquareProperty(square: number): boolean;
}

/** The links to compute; a link kind left out comes back empty. */
export interface QuantumVisualLinks {
  entanglement?: () => EntanglementVisualLink[];
  relativePhase?: () => RelativePhaseVisualLink[];
}

export function createQuantumVisualSnapshot(
  gameData: QChessGameData,
  adapter: QuantumVisualAdapter,
  links: QuantumVisualLinks = {}
): QuantumVisualSnapshot {
  const squares: SquareVisualTelemetry[] = [];
  for (let square = 0; square < 64; square += 1) {
    const probability = adapter.getExistenceProbability(square);
    const piece = gameData.board.pieces[square] ?? ".";
    if (piece === "." && isEmptyProbability(probability) && !adapter.hasSquareProperty(square)) continue;
    squares.push({ square, probability });
  }

  return {
    squares,
    entanglement: links.entanglement?.() ?? [],
    relativePhase: links.relativePhase?.() ?? [],
  };
}
