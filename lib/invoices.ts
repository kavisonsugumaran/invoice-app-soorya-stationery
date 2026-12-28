import { Prisma, type BillType, type InvoiceStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * `date` range filter shared by getAllInvoices/getAllSmallBills — `dateTo`
 * is inclusive of the whole day. Both bounds are built with an explicit "Z"
 * so they parse as UTC, matching how a plain "YYYY-MM-DD" string already
 * parses as UTC midnight per the date-string spec — without the "Z" on the
 * end-of-day bound, it would parse in the server's local timezone instead,
 * silently shifting the boundary by that offset.
 */
export function dateRangeFilter(
  dateFrom?: string,
  dateTo?: string
): Prisma.DateTimeFilter | undefined {
  const filter: Prisma.DateTimeFilter = {};
  if (dateFrom) filter.gte = new Date(dateFrom);
  if (dateTo) filter.lte = new Date(`${dateTo}T23:59:59.999Z`);
  return Object.keys(filter).length > 0 ? filter : undefined;
}

const invoiceListSelect = {
  id: true,
  invoiceNo: true,
  date: true,
  status: true,
  total: true,
  customer: { select: { name: true } },
} as const;

/**
 * Sortable numeric key derived from an invoiceNo itself (year/month/serial,
 * and day where the format encodes one), not the invoice's `date` field or
 * `createdAt` — this list needs to read as August invoices, then July, then
 * June, ... with higher serials on top within a month, which is what the
 * invoice number represents. `date` isn't reliable for this: the Aug 2026
 * backfill feature lets a July-numbered invoice get entered today with
 * today's date still sitting in the Date of Invoice field, and `createdAt`
 * would rank a backfilled invoice by when it was typed in, not what it
 * represents. Sorting the invoiceNo string directly doesn't work either —
 * month abbreviations don't sort alphabetically in calendar order (e.g.
 * "SEP" < "AUG" alphabetically, backwards from calendar order), so the
 * month has to be converted to a number first (its position in the
 * JANFEBMAR... string).
 *
 * Handles both the current Gazette 2481/22 format (YYMMM_QQQQ_XXXX, e.g.
 * 26AUG_SST_0150) and the pre-switch ad-hoc format (INV-YYYYMMDD-NN) —
 * see the invoiceNo generation comments in app/actions/invoices.ts. Yields
 * -1 (sorts last) for anything that matches neither, e.g. test invoice
 * numbers, rather than erroring or accidentally sorting them first.
 *
 * Written in SQL, not JS, so the database can sort and return one page:
 * sorting in JS meant downloading every invoice on each list view.
 */
const COMMERCIAL_SORT_KEY = Prisma.sql`
  CASE
    WHEN i."invoiceNo" ~ '^[0-9]{2}(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)_[A-Z0-9]+_[0-9]+$' THEN
      substr(i."invoiceNo", 1, 2)::numeric * 10000000000
      + ((strpos('JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC', substr(i."invoiceNo", 3, 3)) + 2) / 3)::numeric * 100000000
      + substring(i."invoiceNo" from '[0-9]+$')::numeric
    WHEN i."invoiceNo" ~ '^INV-[0-9]{8}-[0-9]+$' THEN
      substr(i."invoiceNo", 7, 2)::numeric * 10000000000
      + substr(i."invoiceNo", 9, 2)::numeric * 100000000
      + substr(i."invoiceNo", 11, 2)::numeric * 1000000
      + substring(i."invoiceNo" from '[0-9]+$')::numeric
    ELSE -1
  END`;

/** Small bills sort by their plain numeric suffix (E001, E002, ...); anything unparseable goes last. */
const SMALL_BILL_SORT_KEY = Prisma.sql`COALESCE(substring(i."invoiceNo" from '^.([0-9]+)')::numeric, -1)`;

type InvoiceListFilters = {
  billType: BillType;
  query?: string;
  taxEnabled?: boolean;
  status?: InvoiceStatus;
  dateFrom?: string;
  dateTo?: string;
};

function invoiceListWhere(filters: InvoiceListFilters): Prisma.Sql {
  const conditions = [Prisma.sql`i."billType"::text = ${filters.billType}`];

  const query = filters.query?.trim();
  if (query) {
    // strpos rather than ILIKE so "_" and "%" in a search match literally.
    conditions.push(
      Prisma.sql`(strpos(lower(i."invoiceNo"), lower(${query})) > 0 OR strpos(lower(c."name"), lower(${query})) > 0)`
    );
  }
  if (filters.taxEnabled !== undefined) {
    conditions.push(Prisma.sql`i."taxEnabled" = ${filters.taxEnabled}`);
  }
  if (filters.status) {
    conditions.push(Prisma.sql`i."status"::text = ${filters.status}`);
  }

  // Bounds go in as UTC text cast to a zone-less timestamp. Passing a Date
  // would compare as timestamptz, shifting the range by the DB session's
  // timezone (see the passwordChangedAt note in schema.prisma).
  const range = dateRangeFilter(filters.dateFrom, filters.dateTo);
  const asTimestamp = (bound: Date) =>
    Prisma.sql`CAST(${bound.toISOString().replace("Z", "")}::text AS timestamp)`;
  if (range?.gte) conditions.push(Prisma.sql`i."date" >= ${asTimestamp(range.gte as Date)}`);
  if (range?.lte) conditions.push(Prisma.sql`i."date" <= ${asTimestamp(range.lte as Date)}`);

  return Prisma.join(conditions, " AND ");
}

/** Fetches just one page of a list: ids sorted/paged by the database, then those rows. */
async function getInvoicePage(page: number, filters: InvoiceListFilters, sortKey: Prisma.Sql) {
  const currentPage = Math.max(1, Math.floor(page));
  const from = Prisma.sql`FROM "Invoice" i LEFT JOIN "Customer" c ON c."id" = i."customerId" WHERE ${invoiceListWhere(filters)}`;

  const [pageIds, countRows] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>`
      SELECT i."id" ${from}
      ORDER BY ${sortKey} DESC, i."createdAt" DESC, i."id" DESC
      LIMIT ${PAGE_SIZE} OFFSET ${(currentPage - 1) * PAGE_SIZE}`,
    prisma.$queryRaw<{ count: number }[]>`SELECT COUNT(*)::int AS count ${from}`,
  ]);

  const ids = pageIds.map((row) => row.id);
  const rows = await prisma.invoice.findMany({
    where: { id: { in: ids } },
    select: invoiceListSelect,
  });
  // `IN` doesn't preserve order — put the rows back in the sorted id order.
  const position = new Map(ids.map((id, index) => [id, index]));
  const invoices = rows.sort((a, b) => position.get(a.id)! - position.get(b.id)!);

  const totalCount = countRows[0].count;
  return {
    invoices,
    totalCount,
    pageCount: Math.max(1, Math.ceil(totalCount / PAGE_SIZE)),
    currentPage,
  };
}

export function getRecentInvoices(limit = 8) {
  return prisma.invoice.findMany({
    orderBy: { createdAt: "desc" },
    take: limit,
    select: invoiceListSelect,
  });
}

export function getInvoicesByCustomer(customerId: string) {
  return prisma.invoice.findMany({
    where: { customerId },
    orderBy: { createdAt: "desc" },
    select: invoiceListSelect,
  });
}

export function getInvoicesByProduct(productId: string) {
  return prisma.invoice.findMany({
    where: { items: { some: { productId } } },
    orderBy: { createdAt: "desc" },
    select: invoiceListSelect,
  });
}

export function getInvoiceById(id: string) {
  return prisma.invoice.findUnique({
    where: { id },
    include: {
      customer: true,
      items: { orderBy: { id: "asc" } },
      createdBy: { select: { name: true } },
    },
  });
}

const PAGE_SIZE = 20;

export type InvoiceTaxFolder = "all" | "vat" | "no-vat";

export async function getAllInvoices(
  page = 1,
  query?: string,
  taxFolder: InvoiceTaxFolder = "all",
  status?: InvoiceStatus,
  dateFrom?: string,
  dateTo?: string
) {
  return getInvoicePage(
    page,
    {
      // Small bills (billType: "SMALL") live on the same Invoice model but
      // have their own list page (getAllSmallBills below) — excluded here
      // unconditionally so this page and its VAT/no-VAT folders are never
      // affected by small bills existing.
      billType: "COMMERCIAL",
      query,
      taxEnabled: taxFolder === "all" ? undefined : taxFolder === "vat",
      status,
      dateFrom,
      dateTo,
    },
    COMMERCIAL_SORT_KEY
  );
}

/**
 * Small bills (billType: "SMALL") — no tax-folder param since they're never
 * VAT. Sorted by the invoiceNo's own numeric suffix (E001, E002, ...); no
 * year/month decoding needed like COMMERCIAL_SORT_KEY, since this format has
 * no embedded date component to get wrong.
 */
export async function getAllSmallBills(
  page = 1,
  query?: string,
  status?: InvoiceStatus,
  dateFrom?: string,
  dateTo?: string
) {
  return getInvoicePage(
    page,
    { billType: "SMALL", query, status, dateFrom, dateTo },
    SMALL_BILL_SORT_KEY
  );
}
