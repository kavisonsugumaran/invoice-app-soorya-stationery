import { describe, expect, it } from "vitest";
import { smallBillPadding } from "./small-bill";

describe("smallBillPadding", () => {
  it("uses the base margins when uncalibrated", () => {
    expect(smallBillPadding(0, 0)).toBe("8mm 17mm 8mm 17mm");
  });

  it("shifts right/down without changing the content size", () => {
    expect(smallBillPadding(2, 1.5)).toBe("9.5mm 15mm 6.5mm 19mm");
  });

  it("shifts left/up for negative offsets", () => {
    expect(smallBillPadding(-2, -1)).toBe("7mm 19mm 9mm 15mm");
  });

  it("caps offsets at the allowed maximum", () => {
    expect(smallBillPadding(50, -50)).toBe("0mm 7mm 16mm 27mm");
  });
});
