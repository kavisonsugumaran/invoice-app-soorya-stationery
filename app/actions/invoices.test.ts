import { beforeEach, describe, expect, it, vi } from "vitest";
import { updateTag } from "next/cache";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { resetDb } from "@/tests/reset-db";
import { getCurrentUser } from "@/lib/dal";
import {
  createInvoice,
  createSmallBill,
  updateInvoice,
  updateInvoiceNumber,
  updateInvoiceStatus,
  revertInvoiceToUnpaid,
  cancelInvoice,
} from "./invoices";
import { SMALL_BILL_ITEMS_PER_PAGE } from "@/lib/small-bill";

vi.mock("@/lib/dal", () => ({
  getCurrentUser: vi.fn(),
}));

const mockedGetCurrentUser = vi.mocked(getCurrentUser);

const baseInvoiceInput = {
  taxEnabled: false,
  taxPercent: 0,
  billTo: { name: "Test Customer", phone: "", address: "", taxId: "" },
  dateOfDelivery: "",
  placeOfSupply: "",
  modeOfPayment: "",
  additionalInfo: "",
  items: [{ reference: "", name: "Test Item", price: 100, quantity: 2 }],
};

async function createTestUser(role: "ADMIN" | "USER" = "USER") {
  return prisma.user.create({
    data: {
      username: `test-${role.toLowerCase()}-${Date.now()}-${Math.random()}`,
      name: `Test ${role}`,
      role,
      passwordHash: "not-a-real-hash",
    },
  });
}

async function createTestUserWithPassword(password: string, role: "ADMIN" | "USER" = "USER") {
  return prisma.user.create({
    data: {
      username: `test-${role.toLowerCase()}-${Date.now()}-${Math.random()}`,
      name: `Test ${role}`,
      role,
      passwordHash: await bcrypt.hash(password, 10),
    },
  });
}

beforeEach(async () => {
  await resetDb();
  vi.clearAllMocks();
});

describe("createInvoice", () => {
  it("creates an invoice for an authenticated user and stamps createdByUserId", async () => {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });

    const result = await createInvoice(baseInvoiceInput);

    expect(result.success).toBe(true);
    if (!result.success) throw new Error("expected success");

    const invoice = await prisma.invoice.findUnique({ where: { id: result.id } });
    expect(invoice?.createdByUserId).toBe(user.id);
    expect(invoice?.subtotal).toBe(200);
    expect(invoice?.total).toBe(200);
  });

  it("rejects when there is no authenticated user", async () => {
    mockedGetCurrentUser.mockResolvedValue(null);

    const result = await createInvoice(baseInvoiceInput);

    expect(result).toEqual({ success: false, error: "Please sign in." });
  });

  // Gazette Extraordinary No. 2481/22: YYMMM_QQQQ_XXXX, <=40 chars, no spaces.
  // Serial is 4 digits now (was 5 pre-2026-09); \d{4,} also allows a >9999
  // month rolling to a wider serial.
  const GAZETTE_2481_22_FORMAT = /^\d{2}[A-Z]{3}_[A-Z0-9]+_\d{4,}$/;

  it("generates an invoice number matching the Gazette 2481/22 format, falling back to the default unit code when no BusinessSettings row exists", async () => {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });

    // resetDb() (beforeEach) wipes BusinessSettings, so this exercises the
    // no-row fallback path.
    const result = await createInvoice(baseInvoiceInput);
    if (!result.success) throw new Error("expected success");

    expect(result.invoiceNo).toMatch(GAZETTE_2481_22_FORMAT);
    expect(result.invoiceNo.length).toBeLessThanOrEqual(40);
    expect(result.invoiceNo).not.toContain(" ");
    expect(result.invoiceNo).toContain("_SST_");
  });

  it("uses the configured BusinessSettings.invoiceUnitCode when set", async () => {
    await prisma.businessSettings.create({
      data: { id: "default", businessName: "Test Shop", invoiceUnitCode: "TST" },
    });
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });

    const result = await createInvoice(baseInvoiceInput);
    if (!result.success) throw new Error("expected success");

    expect(result.invoiceNo).toMatch(GAZETTE_2481_22_FORMAT);
    expect(result.invoiceNo).toContain("_TST_");
  });

  it("assigns sequential serials within the same month prefix", async () => {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });

    const first = await createInvoice(baseInvoiceInput);
    const second = await createInvoice(baseInvoiceInput);
    if (!first.success || !second.success) throw new Error("expected success");

    const prefix = first.invoiceNo.slice(0, first.invoiceNo.lastIndexOf("_") + 1);
    expect(second.invoiceNo).toBe(`${prefix}0002`);
    expect(first.invoiceNo).toBe(`${prefix}0001`);
  });

  it("sets the invoice date from input.date, defaulting to now when omitted", async () => {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });

    const withDate = await createInvoice({ ...baseInvoiceInput, date: "2026-03-15" });
    if (!withDate.success) throw new Error("expected success");
    const invoice = await prisma.invoice.findUnique({ where: { id: withDate.id } });
    expect(invoice?.date.toISOString().slice(0, 10)).toBe("2026-03-15");

    const withoutDate = await createInvoice(baseInvoiceInput);
    if (!withoutDate.success) throw new Error("expected success");
    const invoice2 = await prisma.invoice.findUnique({ where: { id: withoutDate.id } });
    const today = new Date().toISOString().slice(0, 10);
    expect(invoice2?.date.toISOString().slice(0, 10)).toBe(today);
  });
});

describe("invoice numbering and cached directories", () => {
  async function login() {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });
  }

  it("continues from the highest serial, across gaps and mixed serial widths", async () => {
    await login();
    const first = await createInvoice(baseInvoiceInput);
    if (!first.success) throw new Error("expected success");
    const prefix = first.invoiceNo.slice(0, -4);
    await prisma.invoice.createMany({
      data: [`${prefix}00150`, `${prefix}0099`, `${prefix}VOID`].map((invoiceNo) => ({
        invoiceNo,
        subtotal: 0,
        taxAmount: 0,
        total: 0,
      })),
    });

    const next = await createInvoice(baseInvoiceInput);

    expect(next).toMatchObject({ success: true, invoiceNo: `${prefix}0151` });
  });

  it("expires cached directories only when a customer or product actually changes", async () => {
    await login();
    const customer = await prisma.customer.create({ data: { name: "Repeat Customer" } });
    const input = {
      ...baseInvoiceInput,
      billTo: { ...baseInvoiceInput.billTo, name: "Repeat Customer", customerId: customer.id },
    };

    await createInvoice(input);
    expect(vi.mocked(updateTag).mock.calls).toEqual([["product-directory"]]);

    vi.mocked(updateTag).mockClear();
    await createInvoice(input);
    expect(updateTag).not.toHaveBeenCalled();

    await createInvoice({ ...input, billTo: { ...input.billTo, address: "New address" } });
    expect(vi.mocked(updateTag).mock.calls).toEqual([["customer-directory"]]);
  });
});

describe("upsertCustomer (via createInvoice)", () => {
  it("creates separate customer records for different companies that share a phone number", async () => {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });
    const sharedPhone = "0771234567";

    const first = await createInvoice({
      ...baseInvoiceInput,
      billTo: { name: "Company A", phone: sharedPhone, address: "1 First St", taxId: "" },
    });
    if (!first.success) throw new Error("expected success");

    const second = await createInvoice({
      ...baseInvoiceInput,
      billTo: { name: "Company B", phone: sharedPhone, address: "2 Second St", taxId: "" },
    });
    if (!second.success) throw new Error("expected success");

    const invoiceA = await prisma.invoice.findUnique({
      where: { id: first.id },
      include: { customer: true },
    });
    const invoiceB = await prisma.invoice.findUnique({
      where: { id: second.id },
      include: { customer: true },
    });

    expect(invoiceA?.customer?.id).not.toBe(invoiceB?.customer?.id);
    expect(invoiceA?.customer?.name).toBe("Company A");
    expect(invoiceA?.customer?.address).toBe("1 First St");
    expect(invoiceB?.customer?.name).toBe("Company B");
    expect(invoiceB?.customer?.address).toBe("2 Second St");
    expect(await prisma.customer.count()).toBe(2);
  });

  it("still reuses the same customer record for a repeat invoice from the same customer (same phone, same name)", async () => {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });
    const phone = "0771234567";

    const first = await createInvoice({
      ...baseInvoiceInput,
      billTo: { name: "Company A", phone, address: "Old Address", taxId: "" },
    });
    if (!first.success) throw new Error("expected success");

    const second = await createInvoice({
      ...baseInvoiceInput,
      billTo: { name: "Company A", phone, address: "New Address", taxId: "" },
    });
    if (!second.success) throw new Error("expected success");

    const invoiceA = await prisma.invoice.findUnique({
      where: { id: first.id },
      include: { customer: true },
    });
    const invoiceB = await prisma.invoice.findUnique({
      where: { id: second.id },
      include: { customer: true },
    });

    expect(invoiceA?.customer?.id).toBe(invoiceB?.customer?.id);
    // The same underlying record was updated in place, so both invoices'
    // live-joined customer now shows the latest address.
    expect(invoiceB?.customer?.address).toBe("New Address");
    expect(await prisma.customer.count()).toBe(1);
  });
});

const baseSmallBillInput = {
  billToName: "Small Bill Customer",
  phone: "",
  address: "",
  taxId: "",
  items: [{ name: "Test Item", price: 100, quantity: 2 }],
};

async function loginAsUser() {
  const user = await createTestUser("USER");
  mockedGetCurrentUser.mockResolvedValue({
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
  });
}

describe("createSmallBill — numbering", () => {
  it("assigns sequential E-prefixed serials, zero-padded to 3 digits", async () => {
    await loginAsUser();

    const first = await createSmallBill(baseSmallBillInput);
    const second = await createSmallBill(baseSmallBillInput);
    if (!first.success || !second.success) throw new Error("expected success");

    expect(first.invoiceNo).toBe("E001");
    expect(second.invoiceNo).toBe("E002");
  });

  it("scopes numbering to billType SMALL, ignoring commercial invoiceNo values", async () => {
    await loginAsUser();

    await createInvoice(baseInvoiceInput); // billType defaults COMMERCIAL, Gazette-format number
    const smallBill = await createSmallBill(baseSmallBillInput);
    if (!smallBill.success) throw new Error("expected success");

    expect(smallBill.invoiceNo).toBe("E001");
  });

  it("overflows past 999 without truncating or colliding", async () => {
    await prisma.invoice.createMany({
      data: Array.from({ length: 999 }, (_, i) => ({
        invoiceNo: `E${String(i + 1).padStart(3, "0")}`,
        billType: "SMALL",
        subtotal: 0,
        taxAmount: 0,
        total: 0,
      })),
    });
    await loginAsUser();

    const result = await createSmallBill(baseSmallBillInput);
    if (!result.success) throw new Error("expected success");
    expect(result.invoiceNo).toBe("E1000");
  });

  it("retries on a unique-constraint conflict (concurrent creation)", async () => {
    await prisma.invoice.create({
      data: { invoiceNo: "E001", billType: "SMALL", subtotal: 0, taxAmount: 0, total: 0 },
    });
    await loginAsUser();

    const result = await createSmallBill(baseSmallBillInput);
    if (!result.success) throw new Error("expected success");
    expect(result.invoiceNo).toBe("E002");
  });
});

describe("createSmallBill — status", () => {
  it("defaults to UNPAID (Credit) when status is omitted", async () => {
    await loginAsUser();

    const result = await createSmallBill(baseSmallBillInput);
    if (!result.success) throw new Error("expected success");

    const invoice = await prisma.invoice.findUnique({ where: { id: result.id } });
    expect(invoice?.status).toBe("UNPAID");
  });

  it("creates as PAID (Cash) when status: 'PAID' is passed", async () => {
    await loginAsUser();

    const result = await createSmallBill({ ...baseSmallBillInput, status: "PAID" });
    if (!result.success) throw new Error("expected success");

    const invoice = await prisma.invoice.findUnique({ where: { id: result.id } });
    expect(invoice?.status).toBe("PAID");
  });
});

describe("createSmallBill — data shape", () => {
  it("always sets billType SMALL, taxEnabled false, and taxPercent 0", async () => {
    await loginAsUser();

    const result = await createSmallBill(baseSmallBillInput);
    if (!result.success) throw new Error("expected success");

    const invoice = await prisma.invoice.findUnique({ where: { id: result.id } });
    expect(invoice?.billType).toBe("SMALL");
    expect(invoice?.taxEnabled).toBe(false);
    expect(invoice?.taxPercent).toBe(0);
    expect(invoice?.subtotal).toBe(200);
    expect(invoice?.total).toBe(200);
  });

  it("rejects when there is no authenticated user", async () => {
    mockedGetCurrentUser.mockResolvedValue(null);

    const result = await createSmallBill(baseSmallBillInput);

    expect(result).toEqual({ success: false, error: "Please sign in." });
  });

  it("rejects an empty items list", async () => {
    await loginAsUser();

    const result = await createSmallBill({ ...baseSmallBillInput, items: [] });

    expect(result).toEqual({ success: false, error: "At least one item is required." });
  });
});

describe("createSmallBill — page splitting (SMALL_BILL_ITEMS_PER_PAGE overflow)", () => {
  it("splits items past the per-page limit into a second, independent bill for the same customer", async () => {
    await loginAsUser();

    const items = Array.from({ length: SMALL_BILL_ITEMS_PER_PAGE + 5 }, (_, i) => ({
      name: `Item ${i + 1}`,
      price: 10,
      quantity: 1,
    }));

    const result = await createSmallBill({ ...baseSmallBillInput, items });
    if (!result.success) throw new Error("expected success");

    expect(result.invoiceNo).toBe("E001");
    expect(result.additionalInvoiceNos).toEqual(["E002"]);

    const first = await prisma.invoice.findUnique({
      where: { id: result.id },
      include: { items: true },
    });
    const second = await prisma.invoice.findUnique({
      where: { invoiceNo: "E002" },
      include: { items: true },
    });

    expect(first?.items).toHaveLength(SMALL_BILL_ITEMS_PER_PAGE);
    expect(second?.items).toHaveLength(5);
    // Each page's total is its own items' total, not a running/cumulative
    // total carried from the first bill.
    expect(first?.total).toBe(SMALL_BILL_ITEMS_PER_PAGE * 10);
    expect(second?.total).toBe(5 * 10);

    // Same customer on both, and only one Customer row created — not a
    // second, duplicate customer for the second bill.
    expect(second?.customerId).toBe(first?.customerId);
    expect(await prisma.customer.count()).toBe(1);
  });

  it("does not split when the item count is exactly the per-page limit", async () => {
    await loginAsUser();

    const items = Array.from({ length: SMALL_BILL_ITEMS_PER_PAGE }, (_, i) => ({
      name: `Item ${i + 1}`,
      price: 10,
      quantity: 1,
    }));

    const result = await createSmallBill({ ...baseSmallBillInput, items });
    if (!result.success) throw new Error("expected success");

    expect(result.additionalInvoiceNos).toBeUndefined();
    expect(await prisma.invoice.count()).toBe(1);
  });

  it("continues the same sequential numbering across three or more split bills", async () => {
    await loginAsUser();

    const items = Array.from({ length: SMALL_BILL_ITEMS_PER_PAGE * 2 + 1 }, (_, i) => ({
      name: `Item ${i + 1}`,
      price: 1,
      quantity: 1,
    }));

    const result = await createSmallBill({ ...baseSmallBillInput, items });
    if (!result.success) throw new Error("expected success");

    expect(result.invoiceNo).toBe("E001");
    expect(result.additionalInvoiceNos).toEqual(["E002", "E003"]);

    // A bill created afterwards continues from the highest serial actually
    // used, not from where the un-split single-bill counter would be.
    const next = await createSmallBill(baseSmallBillInput);
    if (!next.success) throw new Error("expected success");
    expect(next.invoiceNo).toBe("E004");
  });
});

describe("updateInvoiceNumber", () => {
  async function createTestInvoice(invoiceNo: string) {
    return prisma.invoice.create({
      data: { invoiceNo, subtotal: 0, taxAmount: 0, total: 0 },
    });
  }

  it("rejects when there is no authenticated user", async () => {
    mockedGetCurrentUser.mockResolvedValue(null);
    const invoice = await createTestInvoice("26JUL_SST_00014");

    const result = await updateInvoiceNumber(invoice.id, "26JUL_SST_00099", "whatever");

    expect(result).toEqual({ success: false, error: "Please sign in." });
  });

  it("lets a staff member authorize the correction with a valid admin's password", async () => {
    await createTestUserWithPassword("admin-password", "ADMIN");
    const staff = await createTestUserWithPassword("staff-password", "USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: staff.id,
      username: staff.username,
      name: staff.name,
      role: staff.role,
    });
    const invoice = await createTestInvoice("26JUL_SST_00011");

    const result = await updateInvoiceNumber(invoice.id, "26JUL_SST_00042", "admin-password");

    expect(result).toEqual({ success: true });
    const updated = await prisma.invoice.findUnique({ where: { id: invoice.id } });
    expect(updated?.invoiceNo).toBe("26JUL_SST_00042");
  });

  it("rejects a staff member's own password — it isn't an admin's", async () => {
    const staff = await createTestUserWithPassword("staff-password", "USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: staff.id,
      username: staff.username,
      name: staff.name,
      role: staff.role,
    });
    const invoice = await createTestInvoice("26JUL_SST_00015");

    const result = await updateInvoiceNumber(invoice.id, "26JUL_SST_00099", "staff-password");

    expect(result).toEqual({ success: false, error: "Incorrect password." });
    const unchanged = await prisma.invoice.findUnique({ where: { id: invoice.id } });
    expect(unchanged?.invoiceNo).toBe("26JUL_SST_00015");
  });

  it("rejects an incorrect admin password", async () => {
    await createTestUserWithPassword("correct-password", "ADMIN");
    const staff = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: staff.id,
      username: staff.username,
      name: staff.name,
      role: staff.role,
    });
    const invoice = await createTestInvoice("26JUL_SST_00016");

    const result = await updateInvoiceNumber(invoice.id, "26JUL_SST_00099", "wrong-password");

    expect(result).toEqual({ success: false, error: "Incorrect password." });
  });

  it("rejects a blank invoice number", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const invoice = await createTestInvoice("26JUL_SST_00012");

    const result = await updateInvoiceNumber(invoice.id, "   ", "correct-password");

    expect(result.success).toBe(false);
  });

  it("returns a friendly error on a duplicate invoice number instead of throwing", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    await createTestInvoice("26JUL_SST_00013");
    const invoice = await createTestInvoice("26JUL_SST_00017");

    const result = await updateInvoiceNumber(invoice.id, "26JUL_SST_00013", "correct-password");

    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected failure");
    expect(result.error).toMatch(/already in use/i);
  });
});

describe("resolveInvoiceItems (via createInvoice)", () => {
  async function loginAsStaff() {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });
  }

  it("reuses a linked product when the invoice price matches its catalog price", async () => {
    await loginAsStaff();
    const product = await prisma.product.create({
      data: { reference: "P-0001", name: "Ruler", price: 50 },
    });

    const result = await createInvoice({
      ...baseInvoiceInput,
      items: [{ reference: product.reference, name: "Ruler", price: 50, quantity: 1, productId: product.id }],
    });
    if (!result.success) throw new Error("expected success");

    const items = await prisma.invoiceItem.findMany({ where: { invoiceId: result.id } });
    expect(items).toHaveLength(1);
    expect(items[0].productId).toBe(product.id);
    expect(items[0].reference).toBe("P-0001");
    expect(await prisma.product.count()).toBe(1);
  });

  it("creates a new product instead of overwriting the catalog price when a linked row's price is edited", async () => {
    await loginAsStaff();
    const product = await prisma.product.create({
      data: { reference: "P-0001", name: "Ruler", price: 50 },
    });

    const result = await createInvoice({
      ...baseInvoiceInput,
      items: [{ reference: product.reference, name: "Ruler", price: 75, quantity: 1, productId: product.id }],
    });
    if (!result.success) throw new Error("expected success");

    // The original catalog product must be untouched.
    const original = await prisma.product.findUnique({ where: { id: product.id } });
    expect(original?.price).toBe(50);

    // The invoice item links to a different, newly created product.
    const items = await prisma.invoiceItem.findMany({ where: { invoiceId: result.id } });
    expect(items[0].productId).not.toBe(product.id);
    expect(await prisma.product.count()).toBe(2);

    const newProduct = await prisma.product.findUnique({ where: { id: items[0].productId! } });
    expect(newProduct).toMatchObject({ name: "Ruler", price: 75 });
  });

  it("reuses a product found by exact name match (no productId) when the price matches", async () => {
    await loginAsStaff();
    const product = await prisma.product.create({
      data: { reference: "P-0001", name: "Ruler", price: 50 },
    });

    const result = await createInvoice({
      ...baseInvoiceInput,
      items: [{ reference: "", name: "Ruler", price: 50, quantity: 1 }],
    });
    if (!result.success) throw new Error("expected success");

    const items = await prisma.invoiceItem.findMany({ where: { invoiceId: result.id } });
    expect(items[0].productId).toBe(product.id);
    expect(await prisma.product.count()).toBe(1);
  });

  it("creates a new product when a typed name matches an existing product but the price differs", async () => {
    await loginAsStaff();
    const product = await prisma.product.create({
      data: { reference: "P-0001", name: "Ruler", price: 50 },
    });

    const result = await createInvoice({
      ...baseInvoiceInput,
      items: [{ reference: "", name: "Ruler", price: 65, quantity: 1 }],
    });
    if (!result.success) throw new Error("expected success");

    const original = await prisma.product.findUnique({ where: { id: product.id } });
    expect(original?.price).toBe(50);

    const items = await prisma.invoiceItem.findMany({ where: { invoiceId: result.id } });
    expect(items[0].productId).not.toBe(product.id);
    expect(await prisma.product.count()).toBe(2);
  });
});

describe("updateInvoice", () => {
  it("rejects a non-admin user — normal staff can't edit existing invoices", async () => {
    const staff = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: staff.id,
      username: staff.username,
      name: staff.name,
      role: staff.role,
    });

    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");

    const result = await updateInvoice(created.id, baseInvoiceInput);

    expect(result).toEqual({ success: false, error: "Admins only." });
  });

  it("updates the invoice date when one is provided", async () => {
    const admin = await createTestUser("ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const created = await createInvoice({ ...baseInvoiceInput, date: "2026-03-15" });
    if (!created.success) throw new Error("setup failed");

    const result = await updateInvoice(created.id, { ...baseInvoiceInput, date: "2026-04-20" });

    expect(result).toEqual({ success: true });
    const invoice = await prisma.invoice.findUnique({ where: { id: created.id } });
    expect(invoice?.date.toISOString().slice(0, 10)).toBe("2026-04-20");
  });

  it("leaves the invoice date unchanged when none is provided", async () => {
    const admin = await createTestUser("ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const created = await createInvoice({ ...baseInvoiceInput, date: "2026-03-15" });
    if (!created.success) throw new Error("setup failed");

    const result = await updateInvoice(created.id, baseInvoiceInput);

    expect(result).toEqual({ success: true });
    const invoice = await prisma.invoice.findUnique({ where: { id: created.id } });
    expect(invoice?.date.toISOString().slice(0, 10)).toBe("2026-03-15");
  });
});

describe("updateInvoiceStatus", () => {
  it("never allows a PAID invoice to be reverted to UNPAID", async () => {
    const user = await createTestUser("USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
    });

    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");

    const markPaid = await updateInvoiceStatus(created.id, "PAID");
    expect(markPaid.success).toBe(true);

    const revert = await updateInvoiceStatus(created.id, "UNPAID");
    expect(revert).toEqual({
      success: false,
      error: "A paid invoice cannot be marked as unpaid.",
    });

    const invoice = await prisma.invoice.findUnique({ where: { id: created.id } });
    expect(invoice?.status).toBe("PAID");
  });
});

describe("revertInvoiceToUnpaid", () => {
  async function createPaidInvoice() {
    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");
    await updateInvoiceStatus(created.id, "PAID");
    return created.id;
  }

  it("rejects when there is no authenticated user", async () => {
    mockedGetCurrentUser.mockResolvedValue(null);

    const result = await revertInvoiceToUnpaid("does-not-matter", "whatever");

    expect(result).toEqual({ success: false, error: "Please sign in." });
  });

  it("lets a staff member authorize the action with a valid admin's password", async () => {
    await createTestUserWithPassword("admin-password", "ADMIN");
    const staff = await createTestUserWithPassword("staff-password", "USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: staff.id,
      username: staff.username,
      name: staff.name,
      role: staff.role,
    });
    const invoiceId = await createPaidInvoice();

    const result = await revertInvoiceToUnpaid(invoiceId, "admin-password");

    expect(result).toEqual({ success: true });
    const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    expect(invoice?.status).toBe("UNPAID");
  });

  it("rejects a staff member's own password — it isn't an admin's", async () => {
    const staff = await createTestUserWithPassword("staff-password", "USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: staff.id,
      username: staff.username,
      name: staff.name,
      role: staff.role,
    });
    const invoiceId = await createPaidInvoice();

    const result = await revertInvoiceToUnpaid(invoiceId, "staff-password");

    expect(result).toEqual({ success: false, error: "Incorrect password." });
    const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    expect(invoice?.status).toBe("PAID");
  });

  it("ignores a deactivated admin's password", async () => {
    const deactivatedAdmin = await createTestUserWithPassword("old-admin-password", "ADMIN");
    await prisma.user.update({ where: { id: deactivatedAdmin.id }, data: { isActive: false } });
    mockedGetCurrentUser.mockResolvedValue({
      id: deactivatedAdmin.id,
      username: deactivatedAdmin.username,
      name: deactivatedAdmin.name,
      role: deactivatedAdmin.role,
    });
    const invoiceId = await createPaidInvoice();

    const result = await revertInvoiceToUnpaid(invoiceId, "old-admin-password");

    expect(result).toEqual({ success: false, error: "Incorrect password." });
  });

  it("rejects an incorrect admin password and leaves the invoice PAID", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const invoiceId = await createPaidInvoice();

    const result = await revertInvoiceToUnpaid(invoiceId, "wrong-password");

    expect(result).toEqual({ success: false, error: "Incorrect password." });
    const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    expect(invoice?.status).toBe("PAID");
  });

  it("rejects reverting an invoice that isn't currently PAID", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");

    const result = await revertInvoiceToUnpaid(created.id, "correct-password");

    expect(result).toEqual({
      success: false,
      error: "Only a paid invoice can be marked as unpaid.",
    });
  });

  it("reverts a PAID invoice to UNPAID when a valid admin password is provided", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const invoiceId = await createPaidInvoice();

    const result = await revertInvoiceToUnpaid(invoiceId, "correct-password");

    expect(result).toEqual({ success: true });
    const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    expect(invoice?.status).toBe("UNPAID");
  });
});

describe("cancelInvoice", () => {
  it("rejects when there is no authenticated user", async () => {
    mockedGetCurrentUser.mockResolvedValue(null);

    const result = await cancelInvoice("does-not-matter", "whatever");

    expect(result).toEqual({ success: false, error: "Please sign in." });
  });

  it("lets a staff member authorize the action with a valid admin's password", async () => {
    await createTestUserWithPassword("admin-password", "ADMIN");
    const staff = await createTestUserWithPassword("staff-password", "USER");
    mockedGetCurrentUser.mockResolvedValue({
      id: staff.id,
      username: staff.username,
      name: staff.name,
      role: staff.role,
    });
    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");

    const result = await cancelInvoice(created.id, "admin-password");

    expect(result).toEqual({ success: true });
    const invoice = await prisma.invoice.findUnique({ where: { id: created.id } });
    expect(invoice?.status).toBe("CANCELLED");
  });

  it("rejects an incorrect admin password and leaves the invoice UNPAID", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");

    const result = await cancelInvoice(created.id, "wrong-password");

    expect(result).toEqual({ success: false, error: "Incorrect password." });
    const invoice = await prisma.invoice.findUnique({ where: { id: created.id } });
    expect(invoice?.status).toBe("UNPAID");
  });

  it("cancels an UNPAID invoice when a valid admin password is provided", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");

    const result = await cancelInvoice(created.id, "correct-password");

    expect(result).toEqual({ success: true });
    const invoice = await prisma.invoice.findUnique({ where: { id: created.id } });
    expect(invoice?.status).toBe("CANCELLED");
  });

  it("cancels a PAID invoice directly, without needing to revert to unpaid first", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");
    await updateInvoiceStatus(created.id, "PAID");

    const result = await cancelInvoice(created.id, "correct-password");

    expect(result).toEqual({ success: true });
    const invoice = await prisma.invoice.findUnique({ where: { id: created.id } });
    expect(invoice?.status).toBe("CANCELLED");
  });

  it("refuses to cancel an already-cancelled invoice", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");
    await cancelInvoice(created.id, "correct-password");

    const result = await cancelInvoice(created.id, "correct-password");

    expect(result).toEqual({ success: false, error: "This invoice is already cancelled." });
  });

  it("cancelled invoices can never be changed again via updateInvoiceStatus", async () => {
    const admin = await createTestUserWithPassword("correct-password", "ADMIN");
    mockedGetCurrentUser.mockResolvedValue({
      id: admin.id,
      username: admin.username,
      name: admin.name,
      role: admin.role,
    });
    const created = await createInvoice(baseInvoiceInput);
    if (!created.success) throw new Error("setup failed");
    await cancelInvoice(created.id, "correct-password");

    const result = await updateInvoiceStatus(created.id, "PAID");

    expect(result).toEqual({ success: false, error: "A cancelled invoice cannot be changed." });
    const invoice = await prisma.invoice.findUnique({ where: { id: created.id } });
    expect(invoice?.status).toBe("CANCELLED");
  });
});
