export const MOVEMENT_LABELS: Record<string, string> = {
  opening_balance: "Opening balance",
  purchase: "Purchase",
  production_lot_receipt: "Production",
  sale_dispatch: "Sale dispatch",
  return_receipt: "Return",
  wholesale_sale: "Wholesale sale",
  wholesale_return: "Wholesale return",
  adjustment: "Adjustment",
  transfer: "Transfer",
};

export function movementLabel(type: string): string {
  return MOVEMENT_LABELS[type] ?? type;
}

export function formatQty(qty: number): string {
  if (qty > 0) return `+${qty}`;
  return String(qty);
}

export type StockListFilters = {
  q: string;
  location: string;
  low: boolean;
  negative: boolean;
};

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw ?? "").trim();
}

export function parseStockListFilters(
  params: Record<string, string | string[] | undefined>,
): StockListFilters {
  const location = one(params.location);
  return {
    q: one(params.q).slice(0, 80),
    location: /^[A-Z0-9]+(-[A-Z0-9]+)*$/.test(location) ? location : "",
    low: one(params.low) === "1",
    negative: one(params.negative) === "1",
  };
}

export function stockSearchTerm(q: string): string {
  return q.replace(/[\\%_]/g, "\\$&");
}

export function parseStockQty(raw: string): number | null {
  const text = raw.trim();
  if (!/^[+-]?\d+$/.test(text)) return null;
  const qty = Number(text);
  if (!Number.isSafeInteger(qty) || qty === 0 || Math.abs(qty) > 1_000_000) return null;
  return qty;
}

export function shopifySyncLabel(args: {
  globalEnabled: boolean;
  status: string | null;
}): string {
  if (!args.globalEnabled) return "off";
  switch (args.status) {
    case "sent":
      return "synced";
    case "pending":
    case "sending":
      return "queued";
    case "failed":
      return "failed";
    case "skipped":
      return "skipped";
    case "superseded":
      return "superseded";
    default:
      return "not queued";
  }
}
