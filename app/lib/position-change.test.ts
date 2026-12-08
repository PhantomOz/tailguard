import { describe, expect, it } from "vitest";
import { positionChange } from "./position-change";

describe("positionChange", () => {
  it("classifies every case", () => {
    expect(positionChange(0n, 5n)).toMatchObject({ kind: "open", closed: 0n, opened: 5n });
    expect(positionChange(5n, 3n)).toMatchObject({ kind: "increase", opened: 3n, after: 8n });
    expect(positionChange(5n, -2n)).toMatchObject({ kind: "reduce", closed: 2n, after: 3n });
    expect(positionChange(5n, -5n)).toMatchObject({ kind: "close", closed: 5n, after: 0n });
    expect(positionChange(1000n, -1500n)).toMatchObject({ kind: "flip", closed: 1000n, opened: 500n, after: -500n });
    expect(positionChange(-4n, 10n)).toMatchObject({ kind: "flip", closed: 4n, opened: 6n, after: 6n });
  });
});
