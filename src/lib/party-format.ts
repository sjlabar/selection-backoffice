export const PARTY_BILL_TYPES = ["credit_sale", "cash_sale", "return", "payment", "adjustment"] as const;

export type PartyBillType = (typeof PARTY_BILL_TYPES)[number];

export type AgeingBucket = "not_due" | "d1_15" | "d16_30" | "d31_60" | "d61";

const BILL_LABEL: Record<string, string> = {
  credit_sale: "Credit sale",
  cash_sale: "Cash sale",
  return: "Return",
  payment: "Payment",
  adjustment: "Adjustment",
  opening: "Opening",
  fabric_purchase: "Fabric purchase",
  lot_charge: "Lot charge",
  supplier_payment: "Supplier payment",
};

const BUCKET_LABEL: Record<AgeingBucket, string> = {
  not_due: "Not yet due",
  d1_15: "1–15 days",
  d16_30: "16–30 days",
  d31_60: "31–60 days",
  d61: "Over 60 days",
};

export function billTypeLabel(type: string): string {
  return BILL_LABEL[type] ?? type;
}

export function isPartyBillType(value: string): value is PartyBillType {
  return (PARTY_BILL_TYPES as readonly string[]).includes(value);
}

export function ageingBucket(daysPastDue: number, openAmount: number): AgeingBucket | null {
  if (!(openAmount > 0)) return null;
  if (daysPastDue <= 0) return "not_due";
  if (daysPastDue <= 15) return "d1_15";
  if (daysPastDue <= 30) return "d16_30";
  if (daysPastDue <= 60) return "d31_60";
  return "d61";
}

export function ageingBucketLabel(bucket: AgeingBucket): string {
  return BUCKET_LABEL[bucket];
}

export function creditLimitWarning(balanceAfter: number, limit: number | null): string | null {
  if (limit === null || !Number.isFinite(limit) || !Number.isFinite(balanceAfter)) return null;
  if (balanceAfter > limit) return "Credit limit se zyada ho raha hai";
  return null;
}

export function balanceAfterCredit(input: {
  currentBalance: number;
  net: number;
  previousNet: number;
  editing: boolean;
}): number {
  if (input.editing) return input.currentBalance - input.previousNet + input.net;
  return input.currentBalance + input.net;
}

export function signedEffect(billType: string, net: number): number {
  if (billType === "credit_sale") return net;
  if (billType === "cash_sale") return 0;
  return -net;
}

function parsePositiveMoney(raw: string): { ok: true; amount: string } | { ok: false } {
  const trimmed = raw.trim().replace(/,/g, "").replace(/^rs\.?\s*/i, "");
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return { ok: false };
  const [whole, frac = ""] = trimmed.split(".");
  if (whole === undefined || whole.length > 10) return { ok: false };
  return { ok: true, amount: `${String(Number(whole))}.${frac.padEnd(2, "0")}` };
}

export function parseSignedMoney(raw: string): { ok: true; amount: string } | { ok: false; blank: boolean } {
  const trimmed = raw.trim().replace(/,/g, "").replace(/^rs\.?\s*/i, "");
  if (trimmed === "" || trimmed === "-") return { ok: false, blank: trimmed === "" };
  const negative = trimmed.startsWith("-");
  const money = parsePositiveMoney(negative ? trimmed.slice(1) : trimmed);
  if (!money.ok) return { ok: false, blank: false };
  return { ok: true, amount: negative ? `-${money.amount}` : money.amount };
}

export function parseWholeQty(raw: string): number | null {
  const trimmed = raw.trim().replace(/,/g, "");
  if (!/^[0-9]+$/.test(trimmed)) return null;
  const qty = Number(trimmed);
  if (!Number.isSafeInteger(qty) || qty <= 0) return null;
  return qty;
}

export function qtyRateProblem(qty: number, rate: number, maxQty: number, minRate: number): string | null {
  if (qty > maxQty) return `qty ${qty} is above the limit of ${maxQty} on one line`;
  if (rate < minRate) return `the rate is below the minimum ${minRate}`;
  if (qty > rate) return "qty is larger than the rate; they look swapped";
  return null;
}

export type PartyListFilters = {
  q: string | null;
  role: "buyer" | "supplier" | null;
};

function firstParam(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw ?? "").trim();
}

export function parsePartyFilters(params: Record<string, string | string[] | undefined>): PartyListFilters {
  const role = firstParam(params.role);
  const q = firstParam(params.q);
  return {
    q: q === "" ? null : q,
    role: role === "buyer" || role === "supplier" ? role : null,
  };
}

export function hasPartyFilters(filters: PartyListFilters): boolean {
  return filters.q !== null || filters.role !== null;
}

export function partyRoleLabel(isBuyer: boolean, isSupplier: boolean): string {
  if (isBuyer && isSupplier) return "Buyer and supplier";
  if (isSupplier) return "Supplier";
  return "Buyer";
}

export function billStatusClass(status: string): string {
  if (status === "voided") return "badge warn";
  if (status === "possible_duplicate") return "badge warn";
  return "badge ok";
}

const PG_MESSAGE =
  /^(an acting user|only an owner|only the owner|only a manager|only an accountant|a party|a bill|that bill|that party|that line|that SKU|the bill|the rate|the discount|the amount|the payments|the opening|an opening|an adjustment|an offset|a payment|a cash sale|a sale|a return|a credit|qty|voiding|changing|this source|this stock|pick an|the vendor|an offset payment|a flagged)/i;

export function partyError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
  if (err.message.includes("placeholder user") || err.message.includes("Run migrations")) return err.message;
  const code = "code" in err ? String(err.code) : "";
  const first = (err.message.split("\n")[0] ?? "").replace(/^error:\s*/i, "");
  if (code === "55000" || PG_MESSAGE.test(first) || first.includes("stock would go below 0")) return first;
  if (code === "23505") return "That code, name, or bill number is already stored.";
  if (code === "23514") return "That value is not allowed.";
  if (code === "22P02") return "A number on the form is not valid.";
  return "Could not save. Check the form and try again.";
}
