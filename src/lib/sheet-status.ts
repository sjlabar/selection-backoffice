// Sheet values for the orders importer.
// mapSheetOrderStatus and mapSheetPaymentStatus stay in lockstep with
// map_sheet_order_status() and map_sheet_payment_status(). The status map was
// last replaced in db/migrations/025_orders_import_blockers.sql. A database
// test compares them.
// The importer itself asks Postgres, so a drift fails that test rather than
// writing a status the database would not choose.

export type SheetOrderStatus = "placed" | "confirmed" | "dispatched" | "delivered" | "returned" | "cancelled";

export type SheetPaymentStatus = "pending" | "paid" | "remitted";

export type OrderChannel = "shopify" | "whatsapp" | "instagram" | "facebook" | "reseller" | "manual";

export type SheetStatusFlag = "cancel_pending" | "courier_returned";

export function mapSheetOrderStatus(raw: string): SheetOrderStatus | null {
  switch (raw.trim().toLowerCase()) {
    case "placed":
      return "placed";
    case "confirmed":
    case "booked":
    case "pending":
      return "confirmed";
    case "dispatched":
    case "fulfilled":
    case "in transit":
      return "dispatched";
    case "delivered":
      return "delivered";
    case "returned":
    case "returned (rto)":
    case "rto":
      return "returned";
    case "cancelled":
    case "canceled":
    case "cancelled (formal cancelledat)":
    case "cancelled (merged)":
    case "canceled (merged)":
      return "cancelled";
    case "remitted":
      return "delivered";
    default:
      return null;
  }
}

export function mapSheetPaymentStatus(raw: string): SheetPaymentStatus | null {
  switch (raw.trim().toLowerCase()) {
    case "pending":
      return "pending";
    case "paid":
      return "paid";
    case "remitted":
      return "remitted";
    default:
      return null;
  }
}

// Cancel Pending and Returned (courier) are flags. The SQL functions return
// NULL for both. Returned (RTO) is a real status and is not a flag.
export function sheetStatusFlag(raw: string): SheetStatusFlag | null {
  switch (raw.trim().toLowerCase()) {
    case "cancel pending":
    case "cancel pending (tag)":
      return "cancel_pending";
    case "returned (courier)":
    case "returned by courier":
    case "courier returned":
      return "courier_returned";
    default:
      return null;
  }
}

function sheetKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

export function mapOrderChannel(raw: string): OrderChannel | null {
  switch (sheetKey(raw)) {
    case "shopify":
      return "shopify";
    case "whatsapp":
    case "whats app":
    case "whatsapp retail":
    case "whats app retail":
      return "whatsapp";
    case "instagram":
    case "insta":
      return "instagram";
    case "facebook":
    case "fb":
      return "facebook";
    case "reseller":
    case "whatsapp reseller":
    case "whats app reseller":
      return "reseller";
    case "manual":
      return "manual";
    default:
      return null;
  }
}

export function mapPaymentMode(
  raw: string,
): { mode: "cod" | "bank_prepaid"; blank: boolean; replacement: boolean } | null {
  const text = sheetKey(raw);
  if (text === "") return { mode: "cod", blank: true, replacement: false };
  if (text === "cod" || text === "c.o.d" || text === "c.o.d." || text === "cash on delivery") {
    return { mode: "cod", blank: false, replacement: false };
  }
  if (
    text === "bank prepaid" ||
    text === "prepaid" ||
    text === "bank" ||
    text === "bank deposit" ||
    text === "non cod" ||
    text === "noncod"
  ) {
    return { mode: "bank_prepaid", blank: false, replacement: false };
  }
  if (text === "replacement") {
    return { mode: "bank_prepaid", blank: false, replacement: true };
  }
  return null;
}

export function isMergedCancelStage(raw: string): boolean {
  const text = sheetKey(raw);
  return text === "cancelled (merged)" || text === "canceled (merged)";
}

// The sheet column decides this. The order date does not: a row dated before
// 19 Aug 2026 stays current business unless the column says otherwise.
export function parseOldBusiness(raw: string | null): boolean {
  if (raw === null) return false;
  const text = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (text === "" || text === "no" || text === "false" || text === "0" || text === "n") return false;
  if (
    text === "yes" ||
    text === "true" ||
    text === "y" ||
    text === "1" ||
    text === "old business" ||
    text === "pre-19 aug" ||
    text === "pre-19 aug (old business)" ||
    text === "archive"
  ) {
    return true;
  }
  return text.includes("pre-19") || text.includes("old business");
}

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function validDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1990 || year > 2100) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// ISO, day-month-year, "2 Aug 2026", and an Excel date serial (xlsx stores dates as numbers).
export function parseSheetDate(raw: string): string | null {
  const text = raw.trim();
  if (text === "") return null;

  let year: number | null = null;
  let month: number | null = null;
  let day: number | null = null;

  const isoDateTime = /^(\d{4})-(\d{2})-(\d{2})[T ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  const iso = isoDateTime ?? /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
  const named = /^(\d{1,2})[ -]([A-Za-z]{3,9})[ -](\d{4})$/.exec(text);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else if (dmy) {
    day = Number(dmy[1]);
    month = Number(dmy[2]);
    year = Number(dmy[3]);
  } else if (named) {
    day = Number(named[1]);
    month = MONTHS[named[2]?.toLowerCase() ?? ""] ?? null;
    year = Number(named[3]);
  } else if (/^\d+(\.0+)?$/.test(text)) {
    const serial = Math.round(Number(text));
    // Dates after the fake 1900 leap day. 20000 is 1954, 80000 is 2119.
    if (serial < 20000 || serial > 80000) return null;
    const utc = new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000);
    year = utc.getUTCFullYear();
    month = utc.getUTCMonth() + 1;
    day = utc.getUTCDate();
  } else {
    return null;
  }

  if (year === null || month === null || day === null || !validDate(year, month, day)) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

export function splitSheetNotes(raw: string): { notes: string; externalRef: string | null; address: string | null } {
  const trimmed = raw.trim();
  const pieces = trimmed
    .split("|")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  let externalRef: string | null = null;
  let address: string | null = null;
  const rest: string[] = [];
  for (const part of pieces) {
    const msg = /^msg:\s*(.+)$/i.exec(part);
    if (msg?.[1] && externalRef === null) {
      const ref = msg[1].trim();
      if (ref !== "") externalRef = ref;
      continue;
    }
    const addr = /^address:\s*(.+)$/i.exec(part);
    if (addr?.[1] && address === null) {
      const value = addr[1].trim();
      if (value !== "") address = value;
      continue;
    }
    rest.push(part);
  }
  return { notes: rest.join(" | "), externalRef, address };
}

export function formatManualOrderNo(serial: number): string {
  return `M-${String(serial).padStart(6, "0")}`;
}

export function manualOrderSerial(orderNo: string): number | null {
  const match = /^M-(\d+)$/.exec(orderNo.trim());
  if (!match?.[1]) return null;
  const serial = Number(match[1]);
  if (!Number.isSafeInteger(serial) || serial < 1) return null;
  return serial;
}
