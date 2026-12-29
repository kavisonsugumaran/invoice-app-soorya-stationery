/**
 * Max item rows that fit one physical 5.5in x 5.5in small-bill sheet (the
 * Jollimark blank stock) — see SmallBillPrint.tsx's fixed ruled grid, which
 * is sized against this same number. Shared with
 * app/actions/invoices.ts's createSmallBill(), which uses it to decide when
 * a bill needs to become more than one: past this many items, the excess is
 * created as a genuinely separate Invoice row with its own sequential bill
 * number (E0XX), not a second print page of the same bill — a physical
 * sheet can't literally grow taller than one page, and per product
 * decision a bill that spills onto a second sheet is a new bill for the
 * same customer, not a continuation.
 */
export const SMALL_BILL_ITEMS_PER_PAGE = 12;

/** Blank space around a small bill's content on its 5.5in sheet, before calibration. */
export const SMALL_BILL_MARGIN_Y_MM = 4;
export const SMALL_BILL_MARGIN_X_MM = 6;

/**
 * Page padding that shifts the bill by the calibration offsets without
 * resizing it: whatever is added to one side comes off the opposite one.
 * Offsets are capped at the margin itself — past that, content would run off
 * the sheet (or push a blank second page out of the printer).
 */
export function smallBillPadding(offsetXMm: number, offsetYMm: number): string {
  const cap = (value: number, limit: number) => Math.min(limit, Math.max(-limit, value));
  const x = cap(offsetXMm, SMALL_BILL_MARGIN_X_MM);
  const y = cap(offsetYMm, SMALL_BILL_MARGIN_Y_MM);
  const top = SMALL_BILL_MARGIN_Y_MM + y;
  const right = SMALL_BILL_MARGIN_X_MM - x;
  const bottom = SMALL_BILL_MARGIN_Y_MM - y;
  const left = SMALL_BILL_MARGIN_X_MM + x;
  return `${top}mm ${right}mm ${bottom}mm ${left}mm`;
}
