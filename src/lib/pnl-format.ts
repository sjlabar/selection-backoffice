import { formatPktDate } from "@/lib/format";

export type PnlFigures = {
  month: string;
  retail_shopify: string;
  retail_whatsapp: string;
  retail_manual_other: string;
  wholesale_sales: string;
  retail_returns: string;
  wholesale_returns: string;
  cancelled_excluded: string;
  exchange_difference: string;
  exchange_courier_income: string;
  net_sales: string;
  cogs: string;
  gross_profit: string;
  courier_settlement: string;
  courier_non_cod: string;
  courier_charges: string;
  replacement_warranty: string;
  advertising: string;
  ads_tax_charges: string;
  staff: string;
  premises_utilities: string;
  packing_material: string;
  transport: string;
  office_misc: string;
  software_subscriptions: string;
  production_extra: string;
  operating_expenses: string;
  production_lot_cost: string;
  net_profit: string;
};

export type PnlLineKey = Exclude<keyof PnlFigures, "month">;

export const PNL_MONEY_KEYS: readonly PnlLineKey[] = [
  "retail_shopify",
  "retail_whatsapp",
  "retail_manual_other",
  "wholesale_sales",
  "retail_returns",
  "wholesale_returns",
  "cancelled_excluded",
  "exchange_difference",
  "exchange_courier_income",
  "net_sales",
  "cogs",
  "gross_profit",
  "courier_settlement",
  "courier_non_cod",
  "courier_charges",
  "replacement_warranty",
  "advertising",
  "ads_tax_charges",
  "staff",
  "premises_utilities",
  "packing_material",
  "transport",
  "office_misc",
  "software_subscriptions",
  "production_extra",
  "operating_expenses",
  "production_lot_cost",
  "net_profit",
];

export const REVENUE_BASIS =
  "Retail sales count when the order becomes Delivered, in the Asia/Karachi month of that change. Wholesale sales count on the bill date, net of returns. A return reduces the month the order became Returned, or the wholesale return's bill date. Cancelled orders are shown and are not sales. Old-business orders are left out. An exchange keeps the original sale and adds the price difference. Courier charges collected on an exchange are income. A replacement for our mistake is a warranty expense at product cost.";

export function currentPktMonth(now = new Date()): string {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
  }).format(now);
  return formatted.slice(0, 7);
}

export function parsePnlMonth(value: string | undefined, now = new Date()): string {
  if (value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return value;
  return currentPktMonth(now);
}

export function shiftMonth(yyyyMm: string, delta: number): string {
  const match = /^(\d{4})-(\d{2})$/.exec(yyyyMm);
  if (!match) return yyyyMm;
  const shifted = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1 + delta, 1));
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function monthBounds(yyyyMm: string): { from: string; to: string } {
  const match = /^(\d{4})-(\d{2})$/.exec(yyyyMm);
  if (!match) return { from: yyyyMm, to: yyyyMm };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${yyyyMm}-01`, to: `${yyyyMm}-${String(last).padStart(2, "0")}` };
}

export function formatPktMonth(yyyyMm: string): string {
  return formatPktDate(`${yyyyMm}-01`).replace(/^\d{2}\s/, "");
}

export function zeroPnl(month: string): PnlFigures {
  const row = { month } as PnlFigures;
  for (const key of PNL_MONEY_KEYS) row[key] = "0.00";
  return row;
}

export function orderListHref(bounds: { from: string; to: string }, extra?: { channel?: string; status?: string }): string {
  const params = new URLSearchParams();
  if (extra?.channel) params.set("channel", extra.channel);
  if (extra?.status) params.set("status", extra.status);
  params.set("from", bounds.from);
  params.set("to", bounds.to);
  return `/orders?${params.toString()}`;
}

function csvCell(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

export function pnlToCsv(current: PnlFigures, previous: PnlFigures): string {
  const lines: { label: string; key: PnlLineKey | null }[] = [
    { label: "Retail sales, Shopify", key: "retail_shopify" },
    { label: "Retail sales, WhatsApp", key: "retail_whatsapp" },
    { label: "Retail sales, manual and other", key: "retail_manual_other" },
    { label: "Wholesale sales", key: "wholesale_sales" },
    { label: "Less retail returns", key: "retail_returns" },
    { label: "Less wholesale returns", key: "wholesale_returns" },
    { label: "Cancelled (excluded from sales)", key: "cancelled_excluded" },
    { label: "Exchange price difference", key: "exchange_difference" },
    { label: "Exchange courier charges collected", key: "exchange_courier_income" },
    { label: "Net sales", key: "net_sales" },
    { label: "Cost of goods sold", key: "cogs" },
    { label: "Gross profit", key: "gross_profit" },
    { label: "Courier charges", key: "courier_charges" },
    { label: "Replacement warranty", key: "replacement_warranty" },
    { label: "Courier charges from settlements", key: "courier_settlement" },
    { label: "Courier charges, Leopards non-COD", key: "courier_non_cod" },
    { label: "Advertising", key: "advertising" },
    { label: "Ads tax and charges", key: "ads_tax_charges" },
    { label: "Staff", key: "staff" },
    { label: "Premises and utilities", key: "premises_utilities" },
    { label: "Packing material", key: "packing_material" },
    { label: "Transport", key: "transport" },
    { label: "Office and misc", key: "office_misc" },
    { label: "Software", key: "software_subscriptions" },
    { label: "Production extra", key: "production_extra" },
    { label: "Operating expenses", key: "operating_expenses" },
    { label: "Production lot cost (not deducted again)", key: "production_lot_cost" },
    { label: "Net profit", key: "net_profit" },
  ];
  const rows = [
    ["Basis", REVENUE_BASIS].map(csvCell).join(","),
    ["Line", formatPktMonth(current.month), formatPktMonth(previous.month)].map(csvCell).join(","),
  ];
  for (const line of lines) {
    if (!line.key) continue;
    rows.push([line.label, current[line.key], previous[line.key]].map(csvCell).join(","));
  }
  return `${rows.join("\n")}\n`;
}
