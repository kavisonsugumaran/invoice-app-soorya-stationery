import { describe, expect, it } from "vitest";
import { smallBillPadding } from "./small-bill";

describe("smallBillPadding", () => {
  it("uses the base margins when uncalibrated", () => {
    expect(smallBillPadding(0, 0)).toBe("4mm 6mm 4mm 6mm");
  });

  it("shifts right/down without changing the content size", () => {
    expect(smallBillPadding(2, 1.5)).toBe("5.5mm 4mm 2.5mm 8mm");
  });

  it("shifts left/up for negative offsets", () => {
    expect(smallBillPadding(-2, -1)).toBe("3mm 8mm 5mm 4mm");
  });

  it("caps offsets at the available margin", () => {
    expect(smallBillPadding(50, -50)).toBe("0mm 0mm 8mm 12mm");
  });
});
