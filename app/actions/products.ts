"use server";

import { updateTag } from "next/cache";
import { prisma } from "@/lib/prisma";
import { PRODUCT_DIRECTORY_TAG } from "@/lib/cache-tags";
import { Prisma } from "@prisma/client";
import { findProductByExactName } from "@/lib/products";
import { requireUser, requireAdmin } from "@/lib/auth-guard";

export type ProductCreateInput = {
  name: string;
  price: number;
};

export type ProductUpdateInput = {
  name: string;
  price: number;
};

export type CreateProductResult =
  | { success: true; id: string; reference: string }
  | { success: false; error: string };
export type UpdateProductResult = { success: true } | { success: false; error: string };
export type DeleteProductResult = { success: true } | { success: false; error: string };

function validatePrice(price: number): string | null {
  if (!Number.isFinite(price) || price <= 0) {
    return "Price must be a positive number.";
  }
  if (price > 1_000_000) {
    return "Price must be 1,000,000 or less.";
  }
  return null;
}

/**
 * Highest numeric serial already in use among P-XXXX references (0 if
 * none). Deliberately not a row count — a count only matches the highest
 * serial when there are no gaps, which doesn't hold once anything (like
 * deleted products, or references reused across environments) leaves one.
 * The exact bug this fixes already bit invoice numbering once this session
 * (see highestExistingSerial in app/actions/invoices.ts) — a live count/max
 * gap in production here meant every attempt to create a genuinely new
 * product was colliding on all 5 retry attempts and throwing outright.
 */
async function highestExistingProductSerial(): Promise<number> {
  // Computed in the database so only one number is sent back, not every reference.
  const [row] = await prisma.$queryRaw<{ max: number | null }[]>`
    SELECT MAX(substring("reference" from '^P-([0-9]+)')::numeric)::float8 AS max
    FROM "Product"
  `;
  return row?.max ?? 0;
}

/**
 * Product reference numbers are always system-generated (P-0001, P-0002, ...),
 * never typed by hand — shop staff won't know them up front. Mirrors the
 * highestExistingSerial + retry-on-unique-conflict shape used for invoiceNo
 * generation in app/actions/invoices.ts, so it's exported for reuse from there too.
 */
export async function createProductWithReference(data: {
  name: string;
  price: number;
}): Promise<{ id: string; reference: string }> {
  const baseSequence = await highestExistingProductSerial();

  const MAX_ATTEMPTS = 5;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const sequence = baseSequence + 1 + attempt;
    const reference = `P-${String(sequence).padStart(4, "0")}`;

    try {
      const product = await prisma.product.create({
        data: { reference, name: data.name, price: data.price },
      });
      updateTag(PRODUCT_DIRECTORY_TAG);
      return { id: product.id, reference: product.reference };
    } catch (error) {
      const isUniqueConflict =
        error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
      if (!isUniqueConflict) {
        throw error;
      }
      // Another product grabbed this reference concurrently; retry with the next sequence.
    }
  }

  throw new Error("Could not generate a unique product reference.");
}

export async function createProduct(input: ProductCreateInput): Promise<CreateProductResult> {
  const auth = await requireUser();
  if (!auth.ok) return { success: false, error: auth.error };

  const name = input.name.trim();
  if (!name) {
    return { success: false, error: "Product name is required." };
  }
  if (name.length > 80) {
    return { success: false, error: "Product name must be 80 characters or fewer." };
  }

  const priceError = validatePrice(input.price);
  if (priceError) {
    return { success: false, error: priceError };
  }

  const existing = await findProductByExactName(name);
  if (existing) {
    return {
      success: false,
      error: `A product with this name already exists: ${existing.name} (${existing.reference}).`,
    };
  }

  const product = await createProductWithReference({ name, price: input.price });
  return { success: true, id: product.id, reference: product.reference };
}

// Reference is a product's permanent identity and can never be edited here
// (enforced server-side, not just UI-disabled — same defense-in-depth style
// as the PAID-is-terminal check in updateInvoiceStatus). Name and price CAN
// be edited, and this renames/reprices the one catalog product in place —
// unlike editing a line item's name/price on an invoice, which detaches and
// resolves to a different product instead (see resolveInvoiceItems() in
// app/actions/invoices.ts). Past invoices are unaffected either way: each
// InvoiceItem already stores its own snapshot of name/price/reference taken
// at save time, never a live read of the Product row.
export async function updateProduct(
  id: string,
  input: ProductUpdateInput
): Promise<UpdateProductResult> {
  const auth = await requireUser();
  if (!auth.ok) return { success: false, error: auth.error };

  const name = input.name.trim();
  if (!name) {
    return { success: false, error: "Product name is required." };
  }
  if (name.length > 80) {
    return { success: false, error: "Product name must be 80 characters or fewer." };
  }

  const priceError = validatePrice(input.price);
  if (priceError) {
    return { success: false, error: priceError };
  }

  const existing = await findProductByExactName(name, id);
  if (existing) {
    return {
      success: false,
      error: `A product with this name already exists: ${existing.name} (${existing.reference}).`,
    };
  }

  try {
    await prisma.product.update({ where: { id }, data: { name, price: input.price } });
    updateTag(PRODUCT_DIRECTORY_TAG);
    return { success: true };
  } catch {
    return { success: false, error: "Could not update product." };
  }
}

export async function deleteProduct(id: string): Promise<DeleteProductResult> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  try {
    await prisma.product.delete({ where: { id } });
    updateTag(PRODUCT_DIRECTORY_TAG);
    return { success: true };
  } catch {
    return { success: false, error: "Could not delete product." };
  }
}
