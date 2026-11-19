/**
 * Validate that an object has the required QCPlayer shape.
 * Returns an error message if invalid, null if valid.
 */
export function validatePlayerShape(player: unknown): string | null {
  if (!player || typeof player !== "object") {
    return "Player must be a non-null object.";
  }
  const p = player as Record<string, unknown>;

  if (typeof p.name !== "string" || p.name.length === 0) {
    return "Player must have a non-empty 'name' string property.";
  }

  if (typeof p.chooseMove !== "function") {
    return "Player must have a 'chooseMove' method.";
  }

  return null;
}
