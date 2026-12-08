/**
 * What an order does to the one position a wallet holds per market. Mirrors the
 * program: a trade adds `delta` to the signed size, so an opposite-side order
 * larger than the position closes it and opens the remainder the other way.
 */
export type PositionChangeKind = "open" | "increase" | "reduce" | "close" | "flip";

export interface PositionChange {
  kind: PositionChangeKind;
  before: bigint;
  after: bigint;
  /** Base units of the existing position closed by this order. */
  closed: bigint;
  /** Base units opened on the new side (flip) or added (open / increase). */
  opened: bigint;
}

const abs = (v: bigint) => (v < 0n ? -v : v);

export function positionChange(before: bigint, delta: bigint): PositionChange {
  const after = before + delta;
  if (before === 0n) return { kind: "open", before, after, closed: 0n, opened: abs(after) };
  if (after === 0n) return { kind: "close", before, after, closed: abs(before), opened: 0n };
  if (before > 0n !== after > 0n) return { kind: "flip", before, after, closed: abs(before), opened: abs(after) };
  if (abs(after) > abs(before)) return { kind: "increase", before, after, closed: 0n, opened: abs(after) - abs(before) };
  return { kind: "reduce", before, after, closed: abs(before) - abs(after), opened: 0n };
}
