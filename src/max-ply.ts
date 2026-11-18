/**
 * Check a maxPly option: undefined means no limit, anything else must be a
 * whole number of 1 or more. Throws a RangeError otherwise, naming the
 * calling function.
 */
export function checkMaxPly(maxPly: number | undefined, who: string): void {
  if (maxPly === undefined) return;
  if (typeof maxPly !== "number" || !Number.isInteger(maxPly)) throw new RangeError(`${who}: maxPly must be an integer`);
  if (maxPly < 1) throw new RangeError(`${who}: maxPly must be 1 or more`);
}
