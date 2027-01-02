import path from "node:path";
import { OWNER_ACTOR_EMAIL } from "@/lib/actors";
import { normalizeCn } from "@/lib/cn";
import {
  COURIER_NOTE,
  emptyOrderChecks,
  emptyOrderStatusCounts,
  isOrderImportReport,
  orderStatusKey,
  outcomeLanded,
  type ImportMode,
  type OrderImportChecks,
  type OrderImportKind,
  type OrderImportReport,
  type OrderParcel,
  type OrderReviewRow,
  type OrderStatusKey,
  type RowOutcome,
  type SourceGap,
} from "@/lib/import-report";
import { parseOriginalOrderNo } from "@/lib/exchange-format";
import { linkImportedOriginal } from "@/lib/exchange-write";
import { headerKey, parseMoney } from "@/lib/import-skus";
import {
  IMPORT_LOCK_KEY,
  contentSha256,
  errorText,
  resolveExampleFlag,
  resolveSourceName,
  type SqlClient,
} from "@/lib/import-run";
import { normalizePkPhone } from "@/lib/phone";
import { normalizeSkuText, parseSkuCode } from "@/lib/sku";
import {
  formatManualOrderNo,
  manualOrderSerial,
  isMergedCancelStage,
  mapOrderChannel,
  mapPaymentMode,
  parseOldBusiness,
  parseSheetDate,
  sheetStatusFlag,
  splitSheetNotes,
  type OrderChannel,
  type SheetOrderStatus,
  type SheetPaymentStatus,
} from "@/lib/sheet-status";
import { firstImportHistoryAt } from "@/lib/import-dates";
import {
  APPLY_FAILED,
  applyFailedDetail,
  tryImportSavepoint,
  withImportSavepoint,
} from "@/lib/import-apply";
import {
  applyOrderReimport,
  closeAutoResolvedReviews,
  decideOrderReapply,
  loadOrderSnapshots,
  reportMissingFromSheet,
  updateLinkHashes,
} from "@/lib/import-reapply";
import { ImportFileError, readLocalExport, type SheetRow } from "@/lib/spreadsheet";

const EXAMPLE_NOTE = "EXAMPLE: not real Selection.pk data";

const ISSUE_DETAIL: Record<string, string> = {
  order_no_missing: "Order # is blank. An Orders-sheet row needs an order number, so this row was not imported.",
  duplicate_order_in_file:
    "This order number, Shopify order id, or message id is already on an earlier row of this file. This row was not imported.",
  duplicate_order_row:
    "This CN is already on another order row. One parcel is kept. This row was not imported. Courier and CN are still on the report for the shipments import.",
  order_already_exists:
    "An order with this Shopify order id, channel and external ref, or order number is already stored and has no import link for this source. It was left as it is.",
  phone_not_normalisable:
    "The phone is not a Pakistani mobile. The order is imported with the raw phone, and no customer is matched.",
  status_unmapped: "The order stage does not map to a status. This row was not imported.",
  status_booked_or_pending:
    "Manual Orders status Booked or Pending is stored as Confirmed. A person can confirm that mapping.",
  cancel_pending_kept_open:
    "Order Stage is Cancel Pending and no other stage is on the row. The order is kept open as Confirmed with cancel_pending set.",
  cancelled_merged: "Order Stage is Cancelled (Merged). The order is stored as Cancelled, and the notes keep that it was merged.",
  amount_invalid: "Sale amount or advance is negative, not a PKR figure, or advance is greater than the sale. This row was not imported.",
  amount_unknown:
    "Sale Amount is blank. The order is imported with sale 0.00 and sale_amount_unknown, so P&L leaves it out of sales until the amount is filled.",
  replacement_parcel:
    "Payment Mode is Replacement. The parcel is stored as an exchange with type unknown, bank prepaid, sale 0.00 and COD 0.00. The type is not guessed. A person reviews it.",
  qty_invalid: "Qty is not a whole number for each SKU. This row was not imported.",
  qty_blank_or_zero:
    "Qty is blank or 0. The line is imported with qty 0 and flagged. Pieces are not invented.",
  qty_sku_mismatch:
    "Qty does not split across the SKUs. Each SKU was imported as 1 piece. The sheet qty is on this review row.",
  date_invalid: "Date is blank or not a date. This row was not imported.",
  channel_unknown: "Source is not Shopify, WhatsApp, Instagram, Facebook, reseller, or manual. This row was not imported.",
  payment_mode_unknown: "Payment Mode is not COD, Bank prepaid, Bank Deposit, Non-COD, or Replacement. This row was not imported.",
  payment_status_unmapped: "Payment Received is not Pending, Paid, or Remitted. This row was not imported.",
  shopify_id_invalid: "Shopify Order Id is not a positive whole number. This row was not imported.",
  sku_blank_or_missing:
    "The SKU cell is blank or says SKU missing. The line is imported with no SKU, and the text is on the SKU review queue.",
  sku_bad_format:
    "The SKU text is not a SKU code. The line is imported with no SKU, and the text is on the SKU review queue. No SKU was created.",
  sku_not_in_master:
    "This SKU text is not in the SKU master or an alias. The line is imported with no SKU, and the text is on the SKU review queue. No SKU was created.",
  cod_sheet_differs:
    "The sheet COD amount differs from sale minus advance. The order stores the computed COD.",
  advance_on_cod: "Advance Received is set on a COD order. It is stored, and COD is sale minus that advance.",
  cost_invalid: "Product Cost is not a PKR amount. The line is imported with no cost snapshot.",
  changed_since_last_import:
    "This source key was imported before with different cell values. Safe sheet changes are applied. Anything a person changed in the app, and COD, sale, lines, or payment mode after dispatch or settlement, stays on this review list.",
  human_edited:
    "A person already changed this order in the app. The sheet change was not applied.",
  missing_from_sheet:
    "This source key was imported earlier and is not in this sheet export. The stored row was left as it is. Nothing was deleted.",
};

const SKU_ISSUE: Record<string, string> = {
  blank_or_missing: "sku_blank_or_missing",
  bad_format: "sku_bad_format",
  not_in_sku_master: "sku_not_in_master",
};

const HEADER_ALIASES: Record<string, readonly string[]> = {
  date: ["date", "order date"],
  source: ["source", "channel"],
  orderNo: ["order #", "order no", "order number"],
  name: ["customer name", "name"],
  phone: ["phone", "mobile", "phone number"],
  city: ["city"],
  product: ["product", "product title"],
  sku: ["sku", "sku code"],
  qty: ["qty", "quantity"],
  sale: ["sale amount", "sale"],
  advance: ["advance received", "advance"],
  cod: ["cod amount", "cod"],
  paymentMode: ["payment mode"],
  paymentReceived: ["payment received", "payment status"],
  shopifyStatus: ["shopify status"],
  courier: ["courier"],
  cn: ["cn/tracking #", "cn/tracking", "cn", "tracking #", "tracking no", "tracking"],
  status: ["status"],
  productCost: ["product cost"],
  notes: ["notes", "note"],
  orderStage: ["order stage", "x order stage"],
  stageSource: ["stage source"],
  oldBusiness: ["old business", "pre-19 aug", "pre-19 aug (old business)", "is_old_business", "archive"],
  shopifyOrderId: ["shopify order id", "shopify id"],
};

type HeaderField = keyof typeof HEADER_ALIASES;

export type OrderHeaders = { ok: true; columns: Partial<Record<HeaderField, string>> } | { ok: false; error: string };

export type OrderSheetRow = {
  sheetRow: number;
  cells: Record<string, string>;
  orderNo: string;
  channelRaw: string;
  name: string;
  phoneRaw: string;
  city: string;
  product: string;
  skuRaw: string;
  qtyRaw: string;
  saleRaw: string;
  advanceRaw: string;
  codRaw: string;
  paymentModeRaw: string;
  paymentReceivedRaw: string;
  shopifyStatus: string;
  courier: string;
  cn: string;
  statusRaw: string;
  secondaryStatusRaw: string;
  stageSource: string;
  productCostRaw: string;
  notesRaw: string;
  oldBusinessRaw: string | null;
  shopifyOrderIdRaw: string;
  dateRaw: string;
};

export type PlannedOrderLine = {
  lineNo: number;
  skuId: string | null;
  skuTextRaw: string;
  productTitle: string | null;
  qty: number;
  unitPrice: string;
  unitCost: string | null;
  queueReason: "blank_or_missing" | "bad_format" | "not_in_sku_master" | null;
  queueText: string | null;
};

export type PlannedOrderRow = {
  sheetRow: number;
  sourceKey: string;
  contentSha256: string;
  outcome: RowOutcome;
  issueCodes: string[];
  detail: string | null;
  orderNo: string | null;
  channel: OrderChannel | null;
  shopifyOrderId: string | null;
  externalRef: string | null;
  phoneNorm: string | null;
  phoneRaw: string;
  name: string;
  city: string;
  shipAddress: string | null;
  notes: string;
  orderDate: string | null;
  status: SheetOrderStatus | null;
  cancelPending: boolean;
  courierReturnedAt: string | null;
  saleAmount: string | null;
  saleAmountUnknown: boolean;
  advanceReceived: string;
  paymentMode: "cod" | "bank_prepaid" | null;
  paymentModeBlank: boolean;
  replacement: boolean;
  originalOrderNo: string | null;
  mergedCancel: boolean;
  paymentStatus: SheetPaymentStatus | null;
  shopifyStatus: string;
  stageSource: string;
  isOldBusiness: boolean;
  courier: string;
  cn: string;
  cnNorm: string | null;
  sourcePieces: number | null;
  computedCod: string | null;
  storedOrder: boolean;
  /** Sheet row matched a Shopify-synced order that has no import link yet. */
  adoptShopifyOrder: boolean;
  adoptOrderId: string | null;
  lines: PlannedOrderLine[];
  skuRaw: string;
  saleRaw: string;
  cells: Record<string, string>;
};

export type OrderPlanExisting = {
  kind: OrderImportKind;
  example: boolean;
  links: ReadonlyMap<string, string>;
  linkedOrderNos: ReadonlyMap<string, string>;
  ordersByNo: ReadonlySet<string>;
  ordersByShopifyId: ReadonlySet<string>;
  ordersByExternalRef: ReadonlySet<string>;
  /** channel=shopify orders with no import_row_links row, keyed by order_no. */
  unlinkedShopifyByNo: ReadonlyMap<string, string>;
  /** Same unlinked Shopify orders, keyed by shopify_order_id. */
  unlinkedShopifyById: ReadonlyMap<string, string>;
  skuByCode: ReadonlyMap<string, string>;
  skuByAlias: ReadonlyMap<string, string>;
  heldCns: ReadonlySet<string>;
  ownParcels: ReadonlyMap<string, OrderParcel>;
  nextManualNo: number;
  takenOrderNos: ReadonlySet<string>;
};

export type OrderStatusMaps = {
  orderStatus: ReadonlyMap<string, string | null>;
  paymentStatus: ReadonlyMap<string, string | null>;
};

export type OrderImportResult = {
  runId: string;
  mode: ImportMode;
  status: "finished" | "failed";
  sourceName: string;
  rowsRead: number;
  rowsImported: number;
  rowsUnchanged: number;
  rowsChanged: number;
  rowsToReview: number;
  rowsError: number;
  report: OrderImportReport | null;
  errorSummary: string | null;
};

export type RunOrderImportOptions = {
  filePath: string;
  kind: OrderImportKind;
  mode?: ImportMode;
  sourceName?: string;
  snapshotTakenAt?: Date;
  example?: boolean;
  sheetName?: string;
  reportMissing?: boolean;
  /** CLI commits. Tests pass false and roll the surrounding transaction back. */
  manageTransaction?: boolean;
};

const REQUIRED: HeaderField[] = ["date", "source", "orderNo", "phone", "sku", "qty", "sale"];

const REQUIRED_LABEL: Record<string, string> = {
  date: "Date",
  source: "Source",
  orderNo: "Order #",
  phone: "Phone",
  sku: "SKU",
  qty: "Qty",
  sale: "Sale Amount",
};

export function mapOrderHeaders(headers: string[]): OrderHeaders {
  const columns: Partial<Record<HeaderField, string>> = {};
  for (const header of headers) {
    const key = headerKey(header);
    if (key === "") continue;
      let matched = false;
      for (const field of Object.keys(HEADER_ALIASES) as HeaderField[]) {
        if (!HEADER_ALIASES[field].includes(key)) continue;
        if (matched || columns[field]) return { ok: false, error: `The file has two ${header} columns.` };
        columns[field] = header;
        matched = true;
      }
  }
  for (const field of REQUIRED) {
    if (!columns[field]) return { ok: false, error: `The file needs a ${REQUIRED_LABEL[field]} column.` };
  }
  if (!columns.status && !columns.orderStage) {
    return { ok: false, error: "The file needs an Order Stage column or a Status column." };
  }
  return { ok: true, columns };
}

export function defaultOrderSourceName(kind: OrderImportKind): string {
  return kind === "orders" ? "master sheet / Orders" : "master sheet / Manual Orders";
}

function cell(row: SheetRow, header: string | undefined): string {
  if (!header) return "";
  return row.cells[header] ?? "";
}

function statusCells(kind: OrderImportKind, stage: string, tracking: string): { primary: string; secondary: string } {
  if (kind === "manual") {
    if (tracking.trim() !== "") return { primary: tracking, secondary: stage };
    return { primary: stage, secondary: "" };
  }
  if (stage.trim() !== "") return { primary: stage, secondary: tracking };
  return { primary: tracking, secondary: "" };
}

export function orderRowsFromSheet(rows: SheetRow[], headers: OrderHeaders & { ok: true }, kind: OrderImportKind): OrderSheetRow[] {
  const columns = headers.columns;
  return rows.map((row) => {
    const stage = cell(row, columns.orderStage);
    const tracking = cell(row, columns.status);
    const picked = statusCells(kind, stage, tracking);
    const notesRaw = cell(row, columns.notes);
    return {
      sheetRow: row.sheetRow,
      cells: row.cells,
      orderNo: cell(row, columns.orderNo).trim(),
      channelRaw: cell(row, columns.source),
      name: cell(row, columns.name).trim(),
      phoneRaw: cell(row, columns.phone),
      city: cell(row, columns.city).trim(),
      product: cell(row, columns.product).trim(),
      skuRaw: cell(row, columns.sku),
      qtyRaw: cell(row, columns.qty),
      saleRaw: cell(row, columns.sale),
      advanceRaw: cell(row, columns.advance),
      codRaw: cell(row, columns.cod),
      paymentModeRaw: cell(row, columns.paymentMode),
      paymentReceivedRaw: cell(row, columns.paymentReceived),
      shopifyStatus: cell(row, columns.shopifyStatus).trim(),
      courier: cell(row, columns.courier).trim(),
      cn: cell(row, columns.cn).trim(),
      statusRaw: picked.primary,
      secondaryStatusRaw: picked.secondary,
      stageSource: cell(row, columns.stageSource).trim() || picked.primary.trim(),
      productCostRaw: cell(row, columns.productCost),
      notesRaw,
      oldBusinessRaw: columns.oldBusiness ? cell(row, columns.oldBusiness) : null,
      shopifyOrderIdRaw: cell(row, columns.shopifyOrderId).trim(),
      dateRaw: cell(row, columns.date),
    };
  });
}

function canonicalCells(cells: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(cells)) {
    const header = headerKey(key);
    if (header === "") continue;
    out[header] = value.trim();
  }
  return out;
}

function detailFor(codes: string[]): string | null {
  const lines = codes.map((code) => ISSUE_DETAIL[code]).filter((line): line is string => line !== undefined);
  return lines.length > 0 ? lines.join(" ") : null;
}

function toPaisa(amount: string): number {
  const negative = amount.startsWith("-");
  const [whole, frac = ""] = amount.replace("-", "").split(".");
  return (negative ? -1 : 1) * (Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2)));
}

function fromPaisa(paisa: number): string {
  const negative = paisa < 0;
  const abs = Math.abs(paisa);
  return `${negative ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function divideMoney(total: string, qty: number): string {
  if (qty <= 0) return "0.00";
  return fromPaisa(Math.round(toPaisa(total) / qty));
}

function splitList(raw: string): string[] {
  if (raw.trim() === "") return [""];
  return raw.split(",").map((part) => part.trim());
}

// Thousands commas stay inside one amount. "2,250" is one cost. "1750, 1800" is two.
function splitMoneyList(raw: string): string[] {
  if (raw.trim() === "") return [""];
  let protectedText = raw;
  let previous = "";
  while (protectedText !== previous) {
    previous = protectedText;
    protectedText = protectedText.replace(/(\d),(\d{3})(?!\d)/g, "$1\u0000$2");
  }
  return protectedText.split(",").map((part) => part.trim().replace(/\u0000/g, ","));
}

function parseQty(raw: string): number | null {
  const text = raw.trim();
  if (!/^[1-9]\d{0,5}$/.test(text)) return null;
  const qty = Number(text);
  if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 100_000) return null;
  return qty;
}

function parseQtyOrZero(raw: string): { qty: number; blankOrZero: boolean } | null {
  const text = raw.trim();
  if (text === "" || text === "0") return { qty: 0, blankOrZero: true };
  const qty = parseQty(text);
  if (qty === null) return null;
  return { qty, blankOrZero: false };
}

function sourcePieces(raw: string): number | null {
  if (raw.trim() === "") return 0;
  let total = 0;
  for (const part of splitList(raw)) {
    const parsed = parseQtyOrZero(part);
    if (parsed === null) return null;
    total += parsed.qty;
  }
  return total;
}

function parseShopifyId(raw: string): { id: string | null; invalid: boolean } {
  const text = raw.trim();
  if (text === "") return { id: null, invalid: false };
  if (!/^[1-9]\d{0,17}$/.test(text)) return { id: null, invalid: true };
  return { id: text, invalid: false };
}

function blankToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function queueLabel(raw: string, example: boolean): string {
  const trimmed = raw.trim();
  if (trimmed === "") return example ? "EXAMPLE: (blank)" : "(blank)";
  if (example && !trimmed.startsWith("EXAMPLE:")) return `EXAMPLE: ${trimmed}`;
  return trimmed;
}

function skuProbe(raw: string): string {
  return raw.trim().replace(/^EXAMPLE:\s*/i, "");
}

function pairQty(
  skuParts: string[],
  qtyRaw: string,
): { ok: true; qtys: number[]; mismatch: boolean; blankOrZero: boolean } | { ok: false } {
  const parts = splitList(qtyRaw);
  if (qtyRaw.trim() === "" || (parts.length === 1 && (parts[0] ?? "").trim() === "0")) {
    return { ok: true, qtys: skuParts.map(() => 0), mismatch: false, blankOrZero: true };
  }
  if (parts.length === skuParts.length) {
    const qtys: number[] = [];
    let blankOrZero = false;
    for (const part of parts) {
      const parsed = parseQtyOrZero(part);
      if (parsed === null) return { ok: false };
      qtys.push(parsed.qty);
      if (parsed.blankOrZero) blankOrZero = true;
    }
    return { ok: true, qtys, mismatch: false, blankOrZero };
  }
  if (parts.length === 1 && skuParts.length > 1) {
    const parsed = parseQtyOrZero(parts[0] ?? "");
    if (parsed === null) return { ok: false };
    if (parsed.blankOrZero) return { ok: true, qtys: skuParts.map(() => 0), mismatch: false, blankOrZero: true };
    if (parsed.qty === skuParts.length) return { ok: true, qtys: skuParts.map(() => 1), mismatch: false, blankOrZero: false };
    return { ok: true, qtys: skuParts.map(() => 1), mismatch: true, blankOrZero: false };
  }
  return { ok: false };
}

function unitCosts(costRaw: string, qtys: number[]): { costs: (string | null)[]; invalid: boolean } {
  if (costRaw.trim() === "") return { costs: qtys.map(() => null), invalid: false };
  const parts = splitMoneyList(costRaw);
  if (parts.length === qtys.length) {
    const costs: (string | null)[] = [];
    let invalid = false;
    for (let i = 0; i < parts.length; i += 1) {
      const money = parseMoney(parts[i] ?? "");
      if (!money.ok) {
        invalid = true;
        costs.push(null);
      } else {
        costs.push(divideMoney(money.amount, qtys[i] ?? 1));
      }
    }
    return { costs, invalid };
  }
  if (parts.length === 1) {
    const money = parseMoney(parts[0] ?? "");
    if (!money.ok) return { costs: qtys.map(() => null), invalid: !money.blank };
    const totalQty = qtys.reduce((sum, qty) => sum + qty, 0);
    const unit = divideMoney(money.amount, totalQty);
    return { costs: qtys.map(() => unit), invalid: false };
  }
  return { costs: qtys.map(() => null), invalid: true };
}

function splitSale(sale: string, qtys: number[]): string[] {
  const totalQty = qtys.reduce((sum, qty) => sum + qty, 0);
  const salePaisa = toPaisa(sale);
  if (totalQty <= 0) return qtys.map(() => "0.00");
  let used = 0;
  return qtys.map((qty, index) => {
    const share = index === qtys.length - 1 ? salePaisa - used : Math.round((salePaisa * qty) / totalQty);
    used += share;
    return fromPaisa(Math.round(share / qty));
  });
}

function computedCod(mode: "cod" | "bank_prepaid", sale: string, advance: string): string {
  if (mode !== "cod") return "0.00";
  return fromPaisa(toPaisa(sale) - toPaisa(advance));
}

function lookupStatus(map: ReadonlyMap<string, string | null>, raw: string): string | null {
  if (raw.trim() === "") return null;
  return map.get(raw) ?? null;
}

function asOrderStatus(value: string | null): SheetOrderStatus | null {
  if (
    value === "placed" ||
    value === "confirmed" ||
    value === "dispatched" ||
    value === "delivered" ||
    value === "returned" ||
    value === "cancelled"
  ) {
    return value;
  }
  return null;
}

function asPaymentStatus(value: string | null): SheetPaymentStatus | null {
  if (value === "pending" || value === "paid" || value === "remitted") return value;
  return null;
}

function resolveStatus(
  primary: string,
  secondary: string,
  orderMap: ReadonlyMap<string, string | null>,
): {
  status: SheetOrderStatus | null;
  cancelPending: boolean;
  cancelPendingKeptOpen: boolean;
  courierReturned: boolean;
  remitted: boolean;
} {
  const primaryFlag = sheetStatusFlag(primary);
  const secondaryFlag = sheetStatusFlag(secondary);
  if (primaryFlag === "cancel_pending") {
    const secondaryStatus = asOrderStatus(lookupStatus(orderMap, secondary));
    return {
      status: secondaryStatus ?? "confirmed",
      cancelPending: true,
      cancelPendingKeptOpen: secondaryStatus === null,
      courierReturned: secondaryFlag === "courier_returned",
      remitted: false,
    };
  }
  if (primaryFlag === "courier_returned") {
    return {
      status: "dispatched",
      cancelPending: false,
      cancelPendingKeptOpen: false,
      courierReturned: true,
      remitted: false,
    };
  }
  const mapped = asOrderStatus(lookupStatus(orderMap, primary));
  if (!mapped) {
    return {
      status: null,
      cancelPending: secondaryFlag === "cancel_pending",
      cancelPendingKeptOpen: false,
      courierReturned: false,
      remitted: false,
    };
  }
  return {
    status: mapped,
    cancelPending: secondaryFlag === "cancel_pending",
    cancelPendingKeptOpen: false,
    courierReturned: false,
    remitted: primary.trim().toLowerCase() === "remitted",
  };
}

function buildLines(
  row: OrderSheetRow,
  sale: string,
  existing: OrderPlanExisting,
): { lines: PlannedOrderLine[]; mismatch: boolean; costInvalid: boolean; qtyInvalid: boolean; qtyBlankOrZero: boolean } {
  const skuParts = splitList(row.skuRaw);
  const paired = pairQty(skuParts, row.qtyRaw);
  if (!paired.ok) return { lines: [], mismatch: false, costInvalid: false, qtyInvalid: true, qtyBlankOrZero: false };
  const prices = splitSale(sale, paired.qtys);
  const costs = unitCosts(row.productCostRaw, paired.qtys);
  const title = blankToNull(row.product);
  const lines: PlannedOrderLine[] = skuParts.map((sku, index) => {
    const probe = skuProbe(sku);
    const norm = normalizeSkuText(probe);
    const stored = queueLabel(sku, existing.example);
    let skuId: string | null = null;
    let queueReason: PlannedOrderLine["queueReason"] = null;
    let queueText: string | null = null;
    let skuText = sku.trim();
    if (norm === "" || norm.includes("SKU MISSING")) {
      queueReason = "blank_or_missing";
      queueText = stored;
      skuText = stored;
    } else if (existing.skuByCode.has(norm)) {
      skuId = existing.skuByCode.get(norm) ?? null;
      skuText = sku.trim();
    } else if (existing.skuByAlias.has(norm)) {
      skuId = existing.skuByAlias.get(norm) ?? null;
      skuText = sku.trim();
    } else if (parseSkuCode(probe)) {
      queueReason = "not_in_sku_master";
      queueText = stored;
      skuText = stored;
    } else {
      queueReason = "bad_format";
      queueText = stored;
      skuText = stored;
    }
    return {
      lineNo: index + 1,
      skuId,
      skuTextRaw: skuText === "" ? stored : skuText,
      productTitle: title,
      qty: paired.qtys[index] ?? 1,
      unitPrice: prices[index] ?? "0.00",
      unitCost: costs.costs[index] ?? null,
      queueReason,
      queueText,
    };
  });
  return { lines, mismatch: paired.mismatch, costInvalid: costs.invalid, qtyInvalid: false, qtyBlankOrZero: paired.blankOrZero };
}

export function orderSourceKey(kind: OrderImportKind, sheetRow: number, orderNo: string, seen: Map<string, number>): string {
  const base = kind === "manual" ? `sheet_manual:r${sheetRow}` : orderNo !== "" ? `sheet_orders:${orderNo}` : `sheet_orders:r${sheetRow}`;
  const occurrence = (seen.get(base) ?? 0) + 1;
  seen.set(base, occurrence);
  return occurrence === 1 ? base : `${base}#${occurrence}`;
}

function externalKey(channel: OrderChannel, externalRef: string): string {
  return `${channel}\u0000${externalRef}`;
}

function unlinkedShopifyMatch(
  existing: OrderPlanExisting,
  shopifyOrderId: string | null,
  orderNo: string,
): string | null {
  if (existing.kind !== "orders") return null;
  if (shopifyOrderId) {
    const byId = existing.unlinkedShopifyById.get(shopifyOrderId);
    if (byId) return byId;
  }
  if (orderNo !== "") return existing.unlinkedShopifyByNo.get(orderNo) ?? null;
  return null;
}

export function planOrderSheet(rows: OrderSheetRow[], existing: OrderPlanExisting, maps: OrderStatusMaps): PlannedOrderRow[] {
  const keySeen = new Map<string, number>();
  const seenOrderNos = new Set<string>();
  const seenShopify = new Set<string>();
  const seenExternal = new Set<string>();
  const seenCns = new Set<string>();
  const planned: PlannedOrderRow[] = [];

  for (const row of rows) {
    const notes = splitSheetNotes(row.notesRaw);
    const sale = parseMoney(row.saleRaw);
    const advance = row.advanceRaw.trim() === "" ? { ok: true as const, amount: "0.00" } : parseMoney(row.advanceRaw);
    const channel = mapOrderChannel(row.channelRaw);
    const phoneNorm = normalizePkPhone(row.phoneRaw);
    const orderDate = parseSheetDate(row.dateRaw);
    const shopify = parseShopifyId(row.shopifyOrderIdRaw);
    const paymentMode = mapPaymentMode(row.paymentModeRaw);
    const status = resolveStatus(row.statusRaw, row.secondaryStatusRaw, maps.orderStatus);
    let paymentStatus = asPaymentStatus(
      row.paymentReceivedRaw.trim() === "" ? "pending" : lookupStatus(maps.paymentStatus, row.paymentReceivedRaw),
    );
    if (row.paymentReceivedRaw.trim() === "") paymentStatus = "pending";
    if (status.remitted) paymentStatus = "remitted";
    const isOldBusiness = parseOldBusiness(row.oldBusinessRaw);
    const cnNorm = normalizeCn(row.cn);
    const pieces = sourcePieces(row.qtyRaw);
    const replacement = paymentMode?.replacement ?? false;
    const originalOrderNo = replacement ? parseOriginalOrderNo(notes.notes) : null;
    const saleBlank = !sale.ok && sale.blank;
    const saleAmountUnknown = saleBlank && !replacement;
    const saleAmount = replacement ? "0.00" : sale.ok ? sale.amount : saleAmountUnknown ? "0.00" : null;
    const advanceAmount = replacement ? "0.00" : advance.ok ? advance.amount : "0.00";
    const amountsOk =
      saleAmount !== null &&
      (replacement || advance.ok) &&
      toPaisa(advanceAmount) <= toPaisa(saleAmount);
    const cod = amountsOk && paymentMode && saleAmount ? computedCod(paymentMode.mode, saleAmount, advanceAmount) : null;
    const mergedCancel = isMergedCancelStage(row.statusRaw) || isMergedCancelStage(row.secondaryStatusRaw);

    const plannedRow: PlannedOrderRow = {
      sheetRow: row.sheetRow,
      sourceKey: orderSourceKey(existing.kind, row.sheetRow, row.orderNo, keySeen),
      contentSha256: contentSha256(canonicalCells(row.cells)),
      outcome: "review",
      issueCodes: [],
      detail: null,
      orderNo: row.orderNo === "" ? null : row.orderNo,
      channel,
      shopifyOrderId: shopify.id,
      externalRef: notes.externalRef,
      phoneNorm,
      phoneRaw: row.phoneRaw.trim(),
      name: row.name,
      city: row.city,
      shipAddress: notes.address,
      notes: notes.notes,
      orderDate,
      status: status.status,
      cancelPending: status.cancelPending,
      courierReturnedAt: status.courierReturned && orderDate ? `${orderDate}T00:00:00+05:00` : null,
      saleAmount,
      saleAmountUnknown,
      advanceReceived: advanceAmount,
      paymentMode: paymentMode?.mode ?? null,
      paymentModeBlank: paymentMode?.blank ?? false,
      replacement,
      originalOrderNo,
      mergedCancel,
      paymentStatus,
      shopifyStatus: row.shopifyStatus,
      stageSource: row.stageSource,
      isOldBusiness,
      courier: row.courier,
      cn: row.cn,
      cnNorm,
      sourcePieces: pieces,
      computedCod: cod,
      storedOrder: false,
      adoptShopifyOrder: false,
      adoptOrderId: null,
      lines: [],
      skuRaw: row.skuRaw,
      saleRaw: row.saleRaw,
      cells: row.cells,
    };

    const blocking: string[] = [];
    if (!orderDate) blocking.push("date_invalid");
    if (!channel) blocking.push("channel_unknown");
    if (existing.kind === "orders" && row.orderNo === "") blocking.push("order_no_missing");
    if (!status.status) blocking.push("status_unmapped");
    if (!amountsOk) blocking.push("amount_invalid");
    if (!paymentMode) blocking.push("payment_mode_unknown");
    if (!paymentStatus) blocking.push("payment_status_unmapped");
    if (shopify.invalid) blocking.push("shopify_id_invalid");

    let accept = blocking.length === 0;
    if (!accept) {
      plannedRow.issueCodes = blocking;
    } else if (row.orderNo !== "" && seenOrderNos.has(row.orderNo)) {
      plannedRow.issueCodes = ["duplicate_order_in_file"];
      accept = false;
    } else if (shopify.id && seenShopify.has(shopify.id)) {
      plannedRow.issueCodes = ["duplicate_order_in_file"];
      accept = false;
    } else if (channel && notes.externalRef && seenExternal.has(externalKey(channel, notes.externalRef))) {
      plannedRow.issueCodes = ["duplicate_order_in_file"];
      accept = false;
    } else if (cnNorm && (seenCns.has(cnNorm) || existing.heldCns.has(cnNorm))) {
      plannedRow.issueCodes = ["duplicate_order_row"];
      accept = false;
    } else {
      const adoptId = unlinkedShopifyMatch(existing, shopify.id, row.orderNo);
      if (adoptId) {
        plannedRow.adoptShopifyOrder = true;
        plannedRow.adoptOrderId = adoptId;
      } else if (shopify.id && existing.ordersByShopifyId.has(shopify.id)) {
        plannedRow.issueCodes = ["order_already_exists"];
        accept = false;
      } else if (channel && notes.externalRef && existing.ordersByExternalRef.has(externalKey(channel, notes.externalRef))) {
        plannedRow.issueCodes = ["order_already_exists"];
        accept = false;
      } else if (row.orderNo !== "" && existing.ordersByNo.has(row.orderNo)) {
        plannedRow.issueCodes = ["order_already_exists"];
        accept = false;
      }
    }

    if (accept && saleAmount !== null) {
      const built = buildLines(row, saleAmount, existing);
      if (built.qtyInvalid) {
        plannedRow.issueCodes = ["qty_invalid"];
        accept = false;
      } else {
        plannedRow.lines = built.lines;
        const flags: string[] = [];
        for (const line of built.lines) {
          if (!line.queueReason) continue;
          const code = SKU_ISSUE[line.queueReason];
          if (code && !flags.includes(code)) flags.push(code);
        }
        const primary = row.statusRaw.trim().toLowerCase();
        if (existing.kind === "manual" && (primary === "booked" || primary === "pending")) {
          flags.push("status_booked_or_pending");
        }
        if (!phoneNorm) flags.push("phone_not_normalisable");
        if (saleAmountUnknown) flags.push("amount_unknown");
        if (replacement) flags.push("replacement_parcel");
        if (mergedCancel) flags.push("cancelled_merged");
        if (status.cancelPendingKeptOpen) flags.push("cancel_pending_kept_open");
        if (built.qtyBlankOrZero) flags.push("qty_blank_or_zero");
        if (cod && row.codRaw.trim() !== "") {
          const sheetCod = parseMoney(row.codRaw);
          if (sheetCod.ok && toPaisa(sheetCod.amount) !== toPaisa(cod)) flags.push("cod_sheet_differs");
        }
        if (paymentMode?.mode === "cod" && !replacement && advance.ok && toPaisa(advance.amount) > 0) flags.push("advance_on_cod");
        if (built.mismatch) flags.push("qty_sku_mismatch");
        if (built.costInvalid) flags.push("cost_invalid");
        plannedRow.issueCodes = flags;
        plannedRow.outcome = flags.length > 0 ? "imported_with_flag" : "imported";
        if (row.orderNo !== "") seenOrderNos.add(row.orderNo);
        if (shopify.id) seenShopify.add(shopify.id);
        if (channel && notes.externalRef) seenExternal.add(externalKey(channel, notes.externalRef));
        if (cnNorm) seenCns.add(cnNorm);
      }
    }

    if (plannedRow.outcome === "review") plannedRow.detail = detailFor(plannedRow.issueCodes);

    const previous = existing.links.get(plannedRow.sourceKey);
    if (previous !== undefined) {
      plannedRow.storedOrder = existing.linkedOrderNos.has(plannedRow.sourceKey);
      plannedRow.adoptShopifyOrder = false;
      plannedRow.adoptOrderId = null;
      if (previous === plannedRow.contentSha256) {
        plannedRow.outcome = "unchanged";
        plannedRow.issueCodes = [];
        plannedRow.detail = null;
        plannedRow.lines = [];
      } else {
        plannedRow.outcome = "changed";
        plannedRow.issueCodes = ["changed_since_last_import"];
        plannedRow.detail = detailFor(plannedRow.issueCodes);
        if (plannedRow.saleAmount !== null) {
          plannedRow.lines = buildLines(row, plannedRow.saleAmount, existing).lines;
        }
      }
      plannedRow.orderNo = existing.linkedOrderNos.get(plannedRow.sourceKey) ?? plannedRow.orderNo;
    } else if (plannedRow.adoptShopifyOrder && (plannedRow.outcome === "imported" || plannedRow.outcome === "imported_with_flag")) {
      plannedRow.storedOrder = true;
      plannedRow.outcome = "changed";
      plannedRow.issueCodes = ["changed_since_last_import"];
      plannedRow.detail = detailFor(plannedRow.issueCodes);
    } else if (plannedRow.outcome === "imported_with_flag") {
      plannedRow.detail = detailFor(plannedRow.issueCodes);
    }

    planned.push(plannedRow);
  }

  const taken = new Set(existing.takenOrderNos);
  if (existing.kind === "manual") {
    for (const row of planned) {
      if ((row.outcome === "imported" || row.outcome === "imported_with_flag") && row.orderNo) taken.add(row.orderNo);
    }
    let next = existing.nextManualNo;
    for (const row of planned) {
      if (row.outcome !== "imported" && row.outcome !== "imported_with_flag") continue;
      if (row.orderNo) continue;
      while (taken.has(formatManualOrderNo(next))) next += 1;
      row.orderNo = formatManualOrderNo(next);
      taken.add(row.orderNo);
      next += 1;
    }
  }

  return planned;
}

export function buildOrderReport(rows: PlannedOrderRow[], kind: OrderImportKind, ownParcels: ReadonlyMap<string, OrderParcel>): OrderImportReport {
  const outcomes = { imported: 0, imported_with_flag: 0, unchanged: 0, changed: 0, applied: 0, skipped_for_review: 0, review: 0, error: 0 };
  const checks = emptyOrderChecks();
  let sourceSale = 0;
  let importSale = 0;
  let sourceCod = 0;
  let importCod = 0;
  let expectedSale = 0;
  let expectedCod = 0;
  let piecesSource = 0;
  let piecesImport = 0;
  const reviewRows: OrderReviewRow[] = [];
  const parcels: OrderParcel[] = [];
  const ordersByStatus = emptyOrderStatusCounts();
  const expectedByStatus = emptyOrderStatusCounts();
  const gapKeysByStatus = emptyStatusGaps();
  const saleGap: SourceGap[] = [];
  const codGap: SourceGap[] = [];

  for (const row of rows) {
    outcomes[row.outcome] += 1;
    if (row.outcome === "changed") outcomes.skipped_for_review += 1;
    for (const code of row.issueCodes) {
      if (code in checks) checks[code as keyof OrderImportChecks] += 1;
    }
    if (row.paymentModeBlank && (row.outcome === "imported" || row.outcome === "imported_with_flag")) {
      checks.payment_mode_blank += 1;
    }
    if (
      row.isOldBusiness &&
      (row.outcome === "imported" || row.outcome === "imported_with_flag" || row.outcome === "unchanged")
    ) {
      checks.old_business += 1;
    }
    const landed = outcomeLanded(row.outcome);
    const statusKey = orderStatusKey(row.status);
    ordersByStatus[statusKey] += 1;
    if (landed) expectedByStatus[statusKey] += 1;
    else gapKeysByStatus[statusKey].push(row.sourceKey);
    const sheetSale = parseMoney(row.saleRaw);
    if (sheetSale.ok) {
      sourceSale += toPaisa(sheetSale.amount);
      if (landed && row.saleAmount) expectedSale += toPaisa(row.saleAmount);
      else if (!landed) saleGap.push({ source_key: row.sourceKey, amount_pkr: sheetSale.amount });
    } else if (landed && row.saleAmount) {
      expectedSale += toPaisa(row.saleAmount);
    }
    const codCell = sheetCodAmount(row);
    const sheetCodPaisa = codCell ? toPaisa(codCell) : null;
    if (sheetCodPaisa !== null) sourceCod += sheetCodPaisa;
    if (landed) {
      const computed = row.computedCod ? toPaisa(row.computedCod) : 0;
      expectedCod += computed;
      const delta = (sheetCodPaisa ?? 0) - computed;
      if (delta !== 0) codGap.push({ source_key: row.sourceKey, amount_pkr: fromPaisa(delta) });
    } else if (sheetCodPaisa !== null && sheetCodPaisa !== 0) {
      codGap.push({ source_key: row.sourceKey, amount_pkr: fromPaisa(sheetCodPaisa) });
    }
    if (row.sourcePieces !== null) piecesSource += row.sourcePieces;
    if (row.outcome === "imported" || row.outcome === "imported_with_flag") {
      if (row.saleAmount) importSale += toPaisa(row.saleAmount);
      if (row.computedCod) importCod += toPaisa(row.computedCod);
      for (const line of row.lines) piecesImport += line.qty;
    }
    if (row.outcome === "imported_with_flag" || row.outcome === "changed" || row.outcome === "review" || row.outcome === "error") {
      reviewRows.push({
        sheetRow: row.sheetRow,
        sourceKey: row.sourceKey,
        outcome: row.outcome,
        orderNo: row.orderNo,
        issueCodes: row.issueCodes,
        detail: row.detail,
        phone: row.phoneRaw,
        sku: row.skuRaw,
        sale: row.saleRaw,
        courier: row.courier,
        cn: row.cn,
      });
    }
    if (
      row.cnNorm &&
      (row.outcome === "imported" ||
        row.outcome === "imported_with_flag" ||
        row.outcome === "applied" ||
        (row.outcome === "unchanged" && row.storedOrder))
    ) {
      parcels.push({ sourceKey: row.sourceKey, orderNo: row.orderNo, courier: row.courier, cn: row.cnNorm });
    } else if (row.outcome === "changed" && row.storedOrder) {
      const previous = ownParcels.get(row.sourceKey);
      if (previous) parcels.push(previous);
    }
  }

  return {
    area: "orders",
    kind,
    courierNote: COURIER_NOTE,
    outcomes,
    totals: {
      sale_pkr_source: fromPaisa(sourceSale),
      sale_pkr_would_import: fromPaisa(importSale),
      cod_pkr_source: fromPaisa(sourceCod),
      cod_pkr_would_import: fromPaisa(importCod),
      pieces_source: piecesSource,
      pieces_would_import: piecesImport,
    },
    checks,
    reviewRows,
    parcels,
    source_summary: {
      rows_read: rows.length,
      orders_by_status: ordersByStatus,
      expected_by_status: expectedByStatus,
      gap_keys_by_status: gapKeysByStatus,
      sale_pkr: fromPaisa(sourceSale),
      expected_sale_pkr: fromPaisa(expectedSale),
      cod_pkr: fromPaisa(sourceCod),
      expected_cod_pkr: fromPaisa(expectedCod),
      sale_gap: saleGap,
      cod_gap: codGap,
    },
  };
}

function emptyStatusGaps(): Record<OrderStatusKey, string[]> {
  return {
    placed: [],
    confirmed: [],
    dispatched: [],
    delivered: [],
    returned: [],
    cancelled: [],
    unmapped: [],
  };
}

function sheetCodAmount(row: PlannedOrderRow): string | null {
  const header = Object.keys(row.cells).find((key) => headerKey(key) === "cod amount" || headerKey(key) === "cod");
  if (!header) return null;
  const money = parseMoney(row.cells[header] ?? "");
  return money.ok ? money.amount : null;
}

export async function runOrderImport(client: SqlClient, options: RunOrderImportOptions): Promise<OrderImportResult> {
  const file = await readLocalExport(options.filePath, { sheet: options.sheetName });
  const example = resolveExampleFlag(file.path, options.sourceName, options.example);
  const sourceName = resolveSourceName(options.sourceName?.trim() || defaultOrderSourceName(options.kind), example);
  const snapshot = options.snapshotTakenAt ?? new Date();
  const mode = options.mode ?? "dry_run";
  const own = options.manageTransaction !== false;

  if (own) await client.query("BEGIN");
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [IMPORT_LOCK_KEY]);
    const result = await runInside(client, {
      file,
      example,
      sourceName,
      snapshot,
      mode,
      kind: options.kind,
      reportMissing: options.reportMissing === true,
    });
    if (own) await client.query("COMMIT");
    return result;
  } catch (error) {
    if (!own) throw error;
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original error is the one to report.
    }
    try {
      return await insertFailedRun(client, { file, sourceName, snapshot, mode, error });
    } catch {
      throw error;
    }
  }
}

type LoadedFile = Awaited<ReturnType<typeof readLocalExport>>;

async function runInside(
  client: SqlClient,
  input: {
    file: LoadedFile;
    example: boolean;
    sourceName: string;
    snapshot: Date;
    mode: ImportMode;
    kind: OrderImportKind;
    reportMissing: boolean;
  },
): Promise<OrderImportResult> {
  const startedBy = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status, started_by
     ) VALUES ('orders', $1, $2, $3, $4, $5, 'running', $6)
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.snapshot.toISOString(), input.mode, startedBy],
  );
  const runId = inserted.rows[0]?.id;
  if (!runId) throw new Error("The import run row was not created.");

  const headers = mapOrderHeaders(input.file.headers);
  if (!headers.ok) {
    return finishRun(client, {
      runId,
      mode: input.mode,
      sourceName: input.sourceName,
      status: "failed",
      report: null,
      errorSummary: headers.error,
      rowsRead: 0,
    });
  }

  const stockBefore = await tableCount(client, "stock_movements");
  const shipmentsBefore = await tableCount(client, "shipments");
  const cnReviewBefore = await tableCount(client, "shipment_cn_review");
  const syncBefore = await tableCount(client, "shopify_inventory_sync");
  const sheetRows = orderRowsFromSheet(input.file.rows, headers, input.kind);
  const maps = await loadStatusMaps(client, sheetRows);
  const existing = await loadExisting(client, input.sourceName, input.mode);
  const planned = planOrderSheet(sheetRows, { ...existing, kind: input.kind, example: input.example }, maps);
  const snapshots = planned.some((row) => row.outcome === "changed")
    ? await loadOrderSnapshots(
        client,
        input.sourceName,
        planned
          .filter((row) => row.adoptShopifyOrder && row.adoptOrderId)
          .map((row) => ({ sourceKey: row.sourceKey, orderId: row.adoptOrderId as string })),
      )
    : new Map();
  for (const row of planned) {
    if (row.outcome !== "changed") continue;
    const decision = decideOrderReapply(row, snapshots.get(row.sourceKey));
    if (decision.kind === "apply") {
      row.outcome = "applied";
      row.issueCodes = [];
      row.detail = decision.reasons.join(", ");
    } else if (decision.kind === "review") {
      row.outcome = "changed";
      row.issueCodes = decision.issueCodes;
      row.detail = decision.detail;
    }
  }
  await withImportSavepoint(client, "order_import_writes", async () => {
    for (const row of planned) {
      if (row.outcome === "imported" || row.outcome === "imported_with_flag") {
        const applied = await tryImportSavepoint(client, "order_import_row", async () => {
          await applyOrder(client, {
            runId,
            sourceName: input.sourceName,
            row,
            example: input.example,
            kind: input.kind,
            startedBy,
            snapshot: input.snapshot,
          });
        });
        if (!applied.ok) markOrderApplyFailed(row, applied.error);
      } else if (row.outcome === "applied") {
        const stored = snapshots.get(row.sourceKey);
        if (!stored) {
          row.outcome = "changed";
          if (row.adoptShopifyOrder && row.adoptOrderId) {
            await insertLink(
              client,
              { runId, sourceName: input.sourceName, row },
              row.sourceKey,
              "orders",
              row.adoptOrderId,
            );
          }
          await applyReview(client, { runId, sourceName: input.sourceName, row });
          continue;
        }
        const decision = decideOrderReapply(row, stored);
        if (decision.kind !== "apply") {
          row.outcome = "changed";
          row.issueCodes = decision.kind === "review" ? decision.issueCodes : ["changed_since_last_import"];
          row.detail = decision.kind === "review" ? decision.detail : row.detail;
          if (row.adoptShopifyOrder) {
            await insertLink(client, { runId, sourceName: input.sourceName, row }, row.sourceKey, "orders", stored.orderId);
          }
          await applyReview(client, { runId, sourceName: input.sourceName, row });
          continue;
        }
        const applied = await tryImportSavepoint(client, "order_import_row", async () => {
          if (row.adoptShopifyOrder) {
            await insertLink(client, { runId, sourceName: input.sourceName, row }, row.sourceKey, "orders", stored.orderId);
          }
          const result = await applyOrderReimport(client, {
            runId,
            sourceName: input.sourceName,
            row,
            stored,
            decision,
            snapshot: input.snapshot,
            startedBy,
            example: input.example,
          });
          if (result.fullyApplied) {
            await updateLinkHashes(client, input.sourceName, row.sourceKey, row.contentSha256);
            await closeAutoResolvedReviews(client, {
              area: "orders",
              sourceName: input.sourceName,
              sourceKey: row.sourceKey,
            });
          } else {
            row.issueCodes = ["changed_since_last_import"];
            row.detail = result.reviewDetail;
            await applyReview(client, { runId, sourceName: input.sourceName, row });
          }
        });
        if (!applied.ok) markOrderApplyFailed(row, applied.error);
      } else if (row.outcome === "review" || row.outcome === "changed") {
        if (row.adoptShopifyOrder && row.adoptOrderId) {
          await insertLink(
            client,
            { runId, sourceName: input.sourceName, row },
            row.sourceKey,
            "orders",
            row.adoptOrderId,
          );
        }
        await applyReview(client, { runId, sourceName: input.sourceName, row });
      }
    }
    if (input.reportMissing) {
      await reportMissingFromSheet(client, {
        runId,
        sourceName: input.sourceName,
        area: "orders",
        seen: new Set(planned.map((row) => row.sourceKey)),
      });
    }
    await client.query(`
      UPDATE orders AS replacement
      SET original_order_id = original.id
      FROM orders AS original
      WHERE replacement.exchange_reason IS NOT NULL
        AND replacement.original_order_id IS NULL
        AND replacement.original_order_no_raw IS NOT NULL
        AND original.deleted_at IS NULL
        AND original.order_no = replacement.original_order_no_raw
        AND original.id <> replacement.id
    `);
    await client.query("SET CONSTRAINTS orders_status_matches_history IMMEDIATE");
    await client.query("SET CONSTRAINTS orders_status_matches_history DEFERRED");
    const stockAfter = await tableCount(client, "stock_movements");
    const shipmentsAfter = await tableCount(client, "shipments");
    const cnReviewAfter = await tableCount(client, "shipment_cn_review");
    const syncAfter = await tableCount(client, "shopify_inventory_sync");
    if (stockAfter !== stockBefore) {
      const unexpected = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM stock_movements
         WHERE created_at >= (SELECT started_at FROM import_runs WHERE id = $1::bigint)
           AND movement_type IS DISTINCT FROM 'sale_dispatch'`,
        [runId],
      );
      if ((unexpected.rows[0]?.n ?? 0) > 0 || stockAfter < stockBefore) {
        throw new Error("Order import posted a stock movement. History imports do not move stock.");
      }
    }
    if (shipmentsAfter !== shipmentsBefore || cnReviewAfter !== cnReviewBefore) {
      throw new Error("Order import wrote a shipment. Courier and CN wait for the shipments import.");
    }
    if (syncAfter !== syncBefore) {
      throw new Error("Order import queued a Shopify stock push. The push stays off.");
    }
    if (input.mode === "dry_run") {
      throw new DryRunRollback();
    }
  }).catch((error: unknown) => {
    if (error instanceof DryRunRollback) return;
    throw error;
  });

  if (input.mode === "apply") {
    for (const row of planned) {
      if (row.outcome === "error") {
        await applyReview(client, { runId, sourceName: input.sourceName, row });
      }
    }
  }

  const finishedReport = buildOrderReport(planned, input.kind, existing.ownParcels);
  return finishRun(client, {
    runId,
    mode: input.mode,
    sourceName: input.sourceName,
    status: "finished",
    report: finishedReport,
    errorSummary: null,
    rowsRead: planned.length,
  });
}

async function loadStatusMaps(client: SqlClient, rows: OrderSheetRow[]): Promise<OrderStatusMaps> {
  const orderRaws = unique(rows.flatMap((row) => [row.statusRaw, row.secondaryStatusRaw]));
  const paymentRaws = unique(rows.map((row) => row.paymentReceivedRaw));
  return {
    orderStatus: await sqlMap(client, "map_sheet_order_status", orderRaws),
    paymentStatus: await sqlMap(client, "map_sheet_payment_status", paymentRaws),
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

async function sqlMap(client: SqlClient, fn: "map_sheet_order_status" | "map_sheet_payment_status", raws: string[]): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>();
  if (raws.length === 0) return map;
  const result = await client.query<{ raw: string; status: string | null }>(
    `SELECT raw, ${fn}(raw)::text AS status FROM unnest($1::text[]) AS raw`,
    [raws],
  );
  for (const row of result.rows) map.set(row.raw, row.status);
  return map;
}

async function loadExisting(client: SqlClient, sourceName: string, mode: ImportMode): Promise<Omit<OrderPlanExisting, "kind" | "example">> {
  const orders = await client.query<{
    order_no: string;
    shopify_order_id: string | null;
    channel: string;
    external_ref: string | null;
  }>(
    `SELECT order_no, shopify_order_id::text AS shopify_order_id, channel::text AS channel, external_ref
     FROM orders
     WHERE deleted_at IS NULL`,
  );
  const skus = await client.query<{ id: string; sku_code: string }>("SELECT id::text AS id, sku_code FROM skus");
  const aliases = await client.query<{ sku_id: string; alias_norm: string }>(
    "SELECT sku_id::text AS sku_id, alias_norm FROM sku_aliases",
  );
  const links = await client.query<{ source_key: string; content_sha256: string; order_no: string | null }>(
    `SELECT DISTINCT ON (l.source_key)
       l.source_key,
       l.content_sha256,
       o.order_no
     FROM import_row_links AS l
     LEFT JOIN orders AS o ON o.id = l.target_id AND l.target_table = 'orders'
     WHERE l.source_name = $1
       AND (
         l.target_table = 'orders'
         OR (
           l.target_table = 'import_review_items'
           AND l.source_key NOT LIKE '%:L%'
           AND l.source_key NOT LIKE '%:sku:%'
         )
       )
     ORDER BY l.source_key, (l.target_table = 'orders') DESC, l.id`,
    [sourceName],
  );
  const reports = await client.query<{ source_name: string; dry_run_report: unknown }>(
    `SELECT DISTINCT ON (source_name) source_name, dry_run_report
     FROM import_runs
     WHERE area = 'orders'
       AND status = 'finished'
       AND ($1::text = 'dry_run' OR mode = 'apply')
     ORDER BY source_name, (mode = 'apply') DESC, started_at DESC, id DESC`,
    [mode],
  );

  const heldCns = new Set<string>();
  const ownParcels = new Map<string, OrderParcel>();
  for (const reportRow of reports.rows) {
    if (!isOrderImportReport(reportRow.dry_run_report)) continue;
    for (const parcel of reportRow.dry_run_report.parcels) {
      if (reportRow.source_name === sourceName) ownParcels.set(parcel.sourceKey, parcel);
      else if (parcel.cn) heldCns.add(parcel.cn);
    }
  }

  let nextManualNo = 1;
  const taken = new Set<string>();
  for (const order of orders.rows) {
    taken.add(order.order_no);
    const serial = manualOrderSerial(order.order_no);
    if (serial !== null && serial >= nextManualNo) nextManualNo = serial + 1;
  }

  const ordersByExternalRef = new Set<string>();
  const ordersByShopifyId = new Set<string>();
  const ordersByNo = new Set<string>();
  for (const order of orders.rows) {
    ordersByNo.add(order.order_no);
    if (order.shopify_order_id) ordersByShopifyId.add(order.shopify_order_id);
    if (order.external_ref) ordersByExternalRef.add(externalKey(order.channel as OrderChannel, order.external_ref));
  }

  const unlinked = await client.query<{ id: string; order_no: string; shopify_order_id: string | null }>(
    `SELECT o.id::text AS id, o.order_no, o.shopify_order_id::text AS shopify_order_id
     FROM orders AS o
     WHERE o.deleted_at IS NULL
       AND o.channel = 'shopify'
       AND NOT EXISTS (
         SELECT 1 FROM import_row_links AS l
         WHERE l.target_table = 'orders' AND l.target_id = o.id
       )`,
  );
  const unlinkedShopifyByNo = new Map<string, string>();
  const unlinkedShopifyById = new Map<string, string>();
  for (const order of unlinked.rows) {
    unlinkedShopifyByNo.set(order.order_no, order.id);
    if (order.shopify_order_id) unlinkedShopifyById.set(order.shopify_order_id, order.id);
  }

  return {
    links: new Map(links.rows.map((row) => [row.source_key, row.content_sha256])),
    linkedOrderNos: new Map(
      links.rows.filter((row) => row.order_no).map((row) => [row.source_key, row.order_no as string]),
    ),
    ordersByNo,
    ordersByShopifyId,
    ordersByExternalRef,
    unlinkedShopifyByNo,
    unlinkedShopifyById,
    skuByCode: new Map(skus.rows.map((row) => [row.sku_code, row.id])),
    skuByAlias: new Map(aliases.rows.map((row) => [row.alias_norm, row.sku_id])),
    heldCns,
    ownParcels,
    nextManualNo,
    takenOrderNos: taken,
  };
}

function notesWithImportMarks(row: PlannedOrderRow): string {
  let notes = row.notes;
  if (row.mergedCancel && !/cancelled \(merged\)|canceled \(merged\)/i.test(notes)) {
    notes = notes === "" ? "Cancelled (Merged)" : `${notes} | Cancelled (Merged)`;
  }
  if (row.replacement && !/replacement parcel/i.test(notes)) {
    notes = notes === "" ? "Replacement parcel" : `${notes} | Replacement parcel`;
  }
  return notes;
}

function storedNotes(example: boolean, notes: string): string | null {
  if (!example) return notes === "" ? null : notes;
  if (notes.startsWith("EXAMPLE:")) return notes;
  if (notes === "") return "EXAMPLE: not a real Selection.pk order";
  return `EXAMPLE: ${notes}`;
}

async function applyOrder(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    row: PlannedOrderRow;
    example: boolean;
    kind: OrderImportKind;
    startedBy: string | null;
    snapshot: Date;
  },
): Promise<void> {
  const row = input.row;
  if (!row.orderNo || !row.channel || !row.orderDate || !row.status || row.saleAmount === null || !row.paymentMode || !row.paymentStatus) {
    throw new Error(`Row ${row.sheetRow} is missing a value the order table requires.`);
  }
  const customerId = row.phoneNorm ? await upsertCustomer(client, row, input.example) : null;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO orders (
       order_no, channel, shopify_order_id, external_ref, customer_id,
       ship_name, ship_phone, ship_city, ship_address,
       order_date, status, cancel_pending, courier_returned_at,
       sale_amount, sale_amount_unknown, discount_amount, advance_received,
       payment_mode, payment_status, shopify_status_raw,
       notes, is_old_business, created_by,
       exchange_reason, original_order_no_raw
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       $10, $11, $12, $13,
       $14, $15, 0, $16,
       $17, $18, $19,
       $20, $21, $22,
       $23, $24
     )
     RETURNING id::text AS id`,
    [
      row.orderNo,
      row.channel,
      row.shopifyOrderId,
      row.externalRef,
      customerId,
      blankToNull(row.name),
      blankToNull(row.phoneRaw),
      blankToNull(row.city),
      row.shipAddress,
      row.orderDate,
      row.status,
      row.cancelPending,
      row.courierReturnedAt,
      row.saleAmount,
      row.saleAmountUnknown,
      row.advanceReceived,
      row.paymentMode,
      row.paymentStatus,
      blankToNull(row.shopifyStatus),
      storedNotes(input.example, notesWithImportMarks(row)),
      row.isOldBusiness,
      input.startedBy,
      row.replacement ? "unknown" : null,
      row.originalOrderNo,
    ],
  );
  const orderId = inserted.rows[0]?.id;
  if (!orderId) throw new Error(`Order ${row.orderNo} was not created.`);
  if (row.replacement) await linkImportedOriginal(client, orderId, row.originalOrderNo);
  await insertLink(client, input, row.sourceKey, "orders", orderId);
  if (customerId) await insertLink(client, input, row.sourceKey, "customers", customerId);

  const history = await client.query<{ id: string }>(
    `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at)
     VALUES ($1, NULL, $2, 'import', $3, $4, $5::timestamptz)
     RETURNING id::text AS id`,
    [orderId, row.status, blankToNull(row.stageSource), input.startedBy, firstImportHistoryAt(row.status, row.orderDate ?? "", input.snapshot)],
  );
  const historyId = history.rows[0]?.id;
  if (!historyId) throw new Error(`Order ${row.orderNo} has no status history.`);
  await insertLink(client, input, row.sourceKey, "order_status_history", historyId);

  const queueSource = input.kind === "orders" ? "orders_sheet" : "manual_orders_sheet";
  for (const line of row.lines) {
    const insertedLine = await client.query<{ id: string }>(
      `INSERT INTO order_lines (
         order_id, line_no, sku_id, sku_text_raw, product_title, qty, unit_price, line_discount, unit_cost_snapshot
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)
       RETURNING id::text AS id`,
      [orderId, line.lineNo, line.skuId, line.skuTextRaw, line.productTitle, line.qty, line.unitPrice, line.unitCost],
    );
    const lineId = insertedLine.rows[0]?.id;
    if (!lineId) throw new Error(`Order ${row.orderNo} line ${line.lineNo} was not created.`);
    await insertLink(client, input, `${row.sourceKey}:L${line.lineNo}`, "order_lines", lineId);
    if (line.queueReason && line.queueText) {
      const queueId = await upsertSkuReview(client, line.queueText, queueSource, line.queueReason);
      await insertLink(client, input, `${row.sourceKey}:sku:${line.lineNo}`, "sku_review_queue", queueId);
    }
  }

  for (const issueCode of row.issueCodes) {
    if (issueCode.startsWith("sku_")) continue;
    await insertReviewItem(client, {
      runId: input.runId,
      sourceName: input.sourceName,
      sourceKey: row.sourceKey,
      issueCode,
      detail: ISSUE_DETAIL[issueCode] ?? row.detail,
      raw: reviewRaw(row),
    });
  }
}

async function upsertCustomer(client: SqlClient, row: PlannedOrderRow, example: boolean): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO customers (phone_norm, name, city, address, notes)
     VALUES (normalize_pk_phone($1), $2, $3, $4, $5)
     ON CONFLICT (phone_norm) DO UPDATE
       SET name = COALESCE(customers.name, EXCLUDED.name),
           city = COALESCE(customers.city, EXCLUDED.city),
           address = COALESCE(customers.address, EXCLUDED.address)
     RETURNING id::text AS id`,
    [row.phoneRaw, blankToNull(row.name), blankToNull(row.city), row.shipAddress, example ? EXAMPLE_NOTE : null],
  );
  const id = inserted.rows[0]?.id;
  if (!id) throw new Error(`Customer ${row.phoneRaw} was not created.`);
  return id;
}

async function upsertSkuReview(
  client: SqlClient,
  rawText: string,
  source: "orders_sheet" | "manual_orders_sheet",
  reason: "blank_or_missing" | "bad_format" | "not_in_sku_master",
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO sku_review_queue (raw_text, raw_norm, source, reason)
     VALUES ($1, normalize_sku_text($1), $2, $3)
     ON CONFLICT (raw_norm, source) DO NOTHING
     RETURNING id::text AS id`,
    [rawText, source, reason],
  );
  const created = inserted.rows[0]?.id;
  if (created) return created;
  const existing = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM sku_review_queue WHERE raw_norm = normalize_sku_text($1) AND source = $2`,
    [rawText, source],
  );
  const id = existing.rows[0]?.id;
  if (!id) throw new Error("The SKU review row was not created.");
  return id;
}

async function applyReview(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedOrderRow },
): Promise<void> {
  if (input.row.issueCodes.length === 0) return;
  const existing = await client.query(
    `SELECT 1
     FROM import_row_links
     WHERE source_name = $1
       AND source_key = $2
       AND target_table IN ('orders', 'import_review_items')`,
    [input.sourceName, input.row.sourceKey],
  );
  let linked = (existing.rowCount ?? 0) > 0;
  for (const code of input.row.issueCodes) {
    const reviewId = await insertReviewItem(client, {
      runId: input.runId,
      sourceName: input.sourceName,
      sourceKey: input.row.sourceKey,
      issueCode: code,
      detail: input.row.detail ?? ISSUE_DETAIL[code] ?? null,
      raw: reviewRaw(input.row),
    });
    if (!linked) {
      await insertLink(client, input, input.row.sourceKey, "import_review_items", reviewId);
      linked = true;
    }
  }
}

async function insertReviewItem(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    sourceKey: string;
    issueCode: string;
    detail: string | null;
    raw: Record<string, unknown>;
  },
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_review_items (
       import_run_id, area, issue_code, source_name, source_key, raw_values, detail
     ) VALUES ($1, 'orders', $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (area, issue_code, source_name, source_key) DO UPDATE
       SET raw_values = EXCLUDED.raw_values,
           detail = EXCLUDED.detail,
           import_run_id = EXCLUDED.import_run_id,
           status = 'open',
           resolved_at = NULL,
           resolved_by = NULL,
           resolution_note = NULL
       WHERE import_review_items.status = 'open'
          OR import_review_items.raw_values->>'content_sha256' IS DISTINCT FROM EXCLUDED.raw_values->>'content_sha256'
     RETURNING id::text AS id`,
    [input.runId, input.issueCode, input.sourceName, input.sourceKey, JSON.stringify(input.raw), input.detail],
  );
  const id = inserted.rows[0]?.id;
  if (id) return id;
  const existing = await client.query<{ id: string }>(
    `SELECT id::text AS id
     FROM import_review_items
     WHERE area = 'orders' AND issue_code = $1 AND source_name = $2 AND source_key = $3`,
    [input.issueCode, input.sourceName, input.sourceKey],
  );
  const found = existing.rows[0]?.id;
  if (!found) throw new Error("The import review row was not created.");
  return found;
}

async function insertLink(
  client: SqlClient,
  input: { runId: string; sourceName: string; row: PlannedOrderRow },
  sourceKey: string,
  targetTable: string,
  targetId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO import_row_links (
       import_run_id, source_name, source_key, target_table, target_id, content_sha256
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [input.runId, input.sourceName, sourceKey, targetTable, targetId, input.row.contentSha256],
  );
}

function reviewRaw(row: PlannedOrderRow): Record<string, unknown> {
  return {
    sheet_row: row.sheetRow,
    order_no: row.orderNo,
    phone: row.phoneRaw,
    sku: row.skuRaw,
    sale: row.saleRaw,
    courier: row.courier,
    cn: row.cn,
    content_sha256: row.contentSha256,
    cells: canonicalCells(row.cells),
  };
}

async function finishRun(
  client: SqlClient,
  input: {
    runId: string;
    mode: ImportMode;
    sourceName: string;
    status: "finished" | "failed";
    report: OrderImportReport | null;
    errorSummary: string | null;
    rowsRead: number;
  },
): Promise<OrderImportResult> {
  const report = input.report;
  const rowsImported = (report?.outcomes.imported ?? 0) + (report?.outcomes.imported_with_flag ?? 0) + (report?.outcomes.applied ?? 0);
  const rowsUnchanged = report?.outcomes.unchanged ?? 0;
  const rowsChanged = report?.outcomes.changed ?? 0;
  const rowsToReview =
    (report?.outcomes.imported_with_flag ?? 0) +
    (report?.outcomes.changed ?? 0) +
    (report?.outcomes.review ?? 0) +
    (report?.outcomes.error ?? 0);
  const rowsError = report?.outcomes.error ?? 0;
  await client.query(
    `UPDATE import_runs
     SET status = $2,
         rows_read = $3,
         rows_imported = $4,
         rows_unchanged = $5,
         rows_changed = $6,
         rows_to_review = $7,
         rows_error = $8,
         dry_run_report = $9::jsonb,
         error_summary = $10,
         finished_at = now()
     WHERE id = $1`,
    [
      input.runId,
      input.status,
      input.rowsRead,
      rowsImported,
      rowsUnchanged,
      rowsChanged,
      rowsToReview,
      rowsError,
      report ? JSON.stringify(report) : null,
      input.errorSummary,
    ],
  );
  return {
    runId: input.runId,
    mode: input.mode,
    status: input.status,
    sourceName: input.sourceName,
    rowsRead: input.rowsRead,
    rowsImported,
    rowsUnchanged,
    rowsChanged,
    rowsToReview,
    rowsError,
    report,
    errorSummary: input.errorSummary,
  };
}

async function actorId(client: SqlClient): Promise<string | null> {
  const rows = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE email = $1", [OWNER_ACTOR_EMAIL]);
  return rows.rows[0]?.id ?? null;
}

async function tableCount(client: SqlClient, table: "stock_movements" | "shipments" | "shipment_cn_review" | "shopify_inventory_sync"): Promise<number> {
  const rows = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
  return rows.rows[0]?.count ?? 0;
}

async function insertFailedRun(
  client: SqlClient,
  input: {
    file: LoadedFile;
    sourceName: string;
    snapshot: Date;
    mode: ImportMode;
    error: unknown;
  },
): Promise<OrderImportResult> {
  const startedBy = await actorId(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO import_runs (
       area, source_name, source_file_id, source_sha256, snapshot_taken_at, mode, status,
       error_summary, started_by, finished_at
     ) VALUES ('orders', $1, $2, $3, $4, $5, 'failed', $6, $7, now())
     RETURNING id::text AS id`,
    [input.sourceName, input.file.path, input.file.sha256, input.snapshot.toISOString(), input.mode, errorText(input.error), startedBy],
  );
  return {
    runId: inserted.rows[0]?.id ?? "",
    mode: input.mode,
    status: "failed",
    sourceName: input.sourceName,
    rowsRead: 0,
    rowsImported: 0,
    rowsUnchanged: 0,
    rowsChanged: 0,
    rowsToReview: 0,
    rowsError: 1,
    report: null,
    errorSummary: errorText(input.error),
  };
}

class DryRunRollback extends Error {
  constructor() {
    super("dry-run rollback");
    this.name = "DryRunRollback";
  }
}

function markOrderApplyFailed(row: PlannedOrderRow, error: string): void {
  row.outcome = "error";
  row.issueCodes = [APPLY_FAILED];
  row.detail = applyFailedDetail(row.sheetRow, row.sourceKey, error);
}

export function orderImportUsage(kind: OrderImportKind): string {
  const command = kind === "orders" ? "pnpm import:orders" : "pnpm import:manual-orders";
  const file = kind === "orders" ? "examples/orders.example.csv" : "examples/manual-orders.example.csv";
  const writes =
    kind === "orders"
      ? "Orders are keyed by Order #. A Shopify order id or a channel plus external ref also blocks a second copy."
      : "A blank Order # becomes an M- number. The re-run key is sheet_manual:r<row>.";
  return [
    `Usage: ${command} -- --file <path.csv|xlsx> [--apply] [--snapshot <YYYY-MM-DD>] [--source <name>] [--report-missing]`,
    "Dry run is the default. It applies inside a transaction, writes the report, and rolls the writes back.",
    `--apply writes customers, orders, order lines, and one status history row. ${writes}`,
    "A later run applies safe sheet changes to rows already imported. A Shopify-synced order with no import link is linked and brought forward the same way. Courier and CN wait for the shipments import.",
    "History before opening-stock approval posts no stock. --report-missing lists keys absent from this file and deletes nothing.",
    "The file has to be a local export. This command does not connect to Google Sheets, Shopify, or a courier portal.",
    `Example: ${command} -- --file ${file}`,
  ].join("\n");
}

export function ordersExampleFilePath(): string {
  return path.join(process.cwd(), "examples", "orders.example.csv");
}

export function manualOrdersExampleFilePath(): string {
  return path.join(process.cwd(), "examples", "manual-orders.example.csv");
}

export { ImportFileError };
