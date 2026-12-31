import { ORDER_CHANNELS, type OrderChannel } from "@/lib/order-format";
import { normalizePkPhone } from "@/lib/phone";

function parseMoney(raw: string): { ok: true; amount: string } | { ok: false } {
  const trimmed = raw.trim().replace(/,/g, "").replace(/^rs\.?\s*/i, "");
  if (trimmed === "") return { ok: false };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return { ok: false };
  const [whole, frac = ""] = trimmed.split(".");
  if (whole === undefined || whole.length > 10) return { ok: false };
  return { ok: true, amount: `${String(Number(whole))}.${frac.padEnd(2, "0")}` };
}

export const MANUAL_ORDER_CHANNELS = ORDER_CHANNELS.filter((channel) => channel !== "shopify");

export type ManualOrderChannel = Exclude<OrderChannel, "shopify">;

export type ManualOrderLineInput = {
  skuId: string;
  qty: number;
  unitPrice: string;
  lineDiscount: string;
};

export type PickerSku = {
  id: string;
  sku_code: string;
  product_code: string;
  product_name: string | null;
  colour_no: number | null;
  is_legacy_code: boolean;
  qty_available: number;
  selling_price: string | null;
};

export function isManualOrderChannel(value: string): value is ManualOrderChannel {
  return (MANUAL_ORDER_CHANNELS as readonly string[]).includes(value);
}

export function isSubmitKey(value: string): boolean {
  return /^[A-Za-z0-9_-]{8,80}$/.test(value);
}

export function parseWholeQty(raw: string): number | null {
  if (!/^[1-9][0-9]{0,4}$/.test(raw.trim())) return null;
  const qty = Number(raw.trim());
  return qty >= 1 && qty <= 10000 ? qty : null;
}

export function parseNonNegMoney(raw: string, blankAsZero = false): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return blankAsZero ? "0.00" : null;
  const parsed = parseMoney(trimmed);
  return parsed.ok ? parsed.amount : null;
}

export function moneyNumber(amount: string): number {
  const value = Number(amount);
  return Number.isFinite(value) ? value : 0;
}

export function lineTotal(qty: number, unitPrice: string, lineDiscount: string): number {
  return qty * moneyNumber(unitPrice) - moneyNumber(lineDiscount);
}

export function orderSaleAmount(
  lines: readonly { qty: number; unitPrice: string; lineDiscount: string }[],
  discount: string,
): number {
  const linesTotal = lines.reduce((sum, line) => sum + lineTotal(line.qty, line.unitPrice, line.lineDiscount), 0);
  return linesTotal - moneyNumber(discount);
}

export function computedCod(sale: number, advance: number, paymentMode: string): number {
  if (paymentMode !== "cod") return 0;
  return sale - advance;
}

export function lowStockMessage(skuCode: string, available: number, qty: number): string | null {
  if (qty <= available) return null;
  return `Stock kam hai: ${skuCode} available ${available}, order ${qty}`;
}

export function orderWriteError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
  const first = err.message.split("\n")[0] ?? "";
  if (first.includes("orders_external_ref_key") || first.includes("yeh order pehle enter ho chuka hai")) {
    return "yeh order pehle enter ho chuka hai";
  }
  if (
    first.includes("phone must") ||
    first.includes("required") ||
    first.includes("pick ") ||
    first.includes("SKU") ||
    first.includes("quantity") ||
    first.includes("price") ||
    first.includes("discount") ||
    first.includes("advance") ||
    first.includes("cancel") ||
    first.includes("Placed") ||
    first.includes("booked") ||
    first.includes("Shopify") ||
    first.includes("delivery") ||
    first.includes("Dispatched") ||
    first.includes("courier") ||
    first.includes("submit key") ||
    first.includes("already saved") ||
    first.includes("discontinued") ||
    first.includes("acting user") ||
    first.includes("before dispatch") ||
    first.includes("before booking") ||
    first.includes("future") ||
    first.includes("order date") ||
    first.includes("parcel")
  ) {
    return first;
  }
  const code = "code" in err ? String((err as { code?: string }).code ?? "") : "";
  if (code === "55000" || code === "23505" || code === "23514") return first || "Could not save. Check the form and try again.";
  return "Could not save. Check the form and try again.";
}

export function normalizeOrderPhone(raw: string): string | null {
  return normalizePkPhone(raw);
}

export function pktToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}
