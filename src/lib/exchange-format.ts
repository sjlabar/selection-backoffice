// Exchange and replacement types. Staff pick one of the four owner rules.
// Unknown is only for a sheet row whose Payment Mode is Replacement: the type
// is not guessed from the notes.

export const EXCHANGE_TYPES = [
  "customer_choice",
  "price_difference",
  "exchange_plus_items",
  "defective_or_wrong",
  "unknown",
] as const;

export type ExchangeType = (typeof EXCHANGE_TYPES)[number];

export const STAFF_EXCHANGE_TYPES = [
  "customer_choice",
  "price_difference",
  "exchange_plus_items",
  "defective_or_wrong",
] as const;

export type StaffExchangeType = (typeof STAFF_EXCHANGE_TYPES)[number];

export function isExchangeType(value: string): value is ExchangeType {
  return (EXCHANGE_TYPES as readonly string[]).includes(value);
}

export function isStaffExchangeType(value: string): value is StaffExchangeType {
  return (STAFF_EXCHANGE_TYPES as readonly string[]).includes(value);
}

export function exchangeTypeLabel(type: string): string {
  switch (type) {
    case "customer_choice":
      return "Customer choice — courier charges";
    case "price_difference":
      return "Different product — price difference";
    case "exchange_plus_items":
      return "Exchange plus new items";
    case "defective_or_wrong":
      return "Defective or wrong item — no charge";
    case "unknown":
      return "Type unknown — needs review";
    default:
      return type;
  }
}

export function exchangeTypeHelp(type: StaffExchangeType): string {
  switch (type) {
    case "customer_choice":
      return "Nothing was wrong. The customer pays the courier charges. COD is those charges, or the customer prepaid.";
    case "price_difference":
      return "The customer takes a different product and pays the price difference, COD or prepaid.";
    case "exchange_plus_items":
      return "One item is exchanged, and one or two more items go on the same parcel. The new items are a normal sale.";
    case "defective_or_wrong":
      return "Selection.pk sent a defective or wrong item. The customer is not charged.";
  }
}

// A replacement piece is not a new sale. Type 4 still carries its product cost.
// Types 1–3 leave that cost out: the original order stays Delivered, so its
// sale and cost already sit in P&L, and the exchange receipt does not reverse them.
export function exchangeItemCountsAsCogs(type: string | null, isExchangeItem: boolean): boolean {
  if (!isExchangeItem) return true;
  return type === "defective_or_wrong";
}

export function normalizeOrderNoInput(raw: string): string | null {
  const text = raw.trim();
  if (text === "") return null;
  const hash = /^#?([0-9]+)$/.exec(text);
  if (hash?.[1]) return `#${hash[1]}`;
  const manual = /^[Mm]-([0-9]+)$/.exec(text);
  if (manual?.[1]) return `M-${manual[1]}`;
  return text;
}

// Pick up an original order number only when the notes name exactly one.
// #11126 and M-9001 count. A bare number does not. Two different numbers are
// not clear, so nothing is linked.
export function parseOriginalOrderNo(notes: string): string | null {
  const found = new Set<string>();
  const hash = notes.matchAll(/#([0-9]+)/g);
  for (const match of hash) {
    if (match[1]) found.add(`#${match[1]}`);
  }
  const manual = notes.matchAll(/\b[Mm]-([0-9]+)\b/g);
  for (const match of manual) {
    if (match[1]) found.add(`M-${match[1]}`);
  }
  if (found.size !== 1) return null;
  return [...found][0] ?? null;
}

export function saleAmountForExchange(type: StaffExchangeType, entered: string): string {
  if (type === "defective_or_wrong") return "0.00";
  return entered;
}
