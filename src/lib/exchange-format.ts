// Exchange reasons. Unknown is only for a sheet row whose Payment Mode is
// Replacement: the reason is not guessed from the notes.

export const EXCHANGE_REASONS = ["customer_choice", "our_mistake", "unknown"] as const;

export type ExchangeReason = (typeof EXCHANGE_REASONS)[number];

export const STAFF_EXCHANGE_REASONS = ["customer_choice", "our_mistake"] as const;

export type StaffExchangeReason = (typeof STAFF_EXCHANGE_REASONS)[number];

export function isExchangeReason(value: string): value is ExchangeReason {
  return (EXCHANGE_REASONS as readonly string[]).includes(value);
}

export function isStaffExchangeReason(value: string): value is StaffExchangeReason {
  return (STAFF_EXCHANGE_REASONS as readonly string[]).includes(value);
}

export function exchangeReasonLabel(reason: string): string {
  switch (reason) {
    case "customer_choice":
      return "Customer choice";
    case "our_mistake":
      return "Our mistake / defective";
    case "unknown":
      return "Reason unknown — needs review";
    default:
      return reason;
  }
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

export function moneyFromPaisa(paisa: number): string {
  const sign = paisa < 0 ? "-" : "";
  const abs = Math.abs(paisa);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export function paisaFromMoney(amount: string): number {
  const negative = amount.startsWith("-");
  const text = negative ? amount.slice(1) : amount;
  const [whole, frac = "00"] = text.split(".");
  const paisa = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return negative ? -paisa : paisa;
}

export type ExchangeMoney = {
  returnedValue: string;
  replacementValue: string;
  priceDifference: string;
  courierCharge: string;
  amountToCollect: string;
  amountOwed: string;
};

export function exchangeMoney(input: {
  reason: StaffExchangeReason;
  returnedValue: string;
  replacementValue: string;
  courierCharge: string;
}): ExchangeMoney {
  const returned = paisaFromMoney(input.returnedValue);
  const replacement = paisaFromMoney(input.replacementValue);
  const courier = input.reason === "our_mistake" ? 0 : paisaFromMoney(input.courierCharge);
  const difference = input.reason === "our_mistake" ? 0 : replacement - returned;
  const collect = input.reason === "our_mistake" ? 0 : Math.max(difference, 0) + courier;
  const owed = input.reason === "our_mistake" ? 0 : Math.max(-difference, 0);
  return {
    returnedValue: moneyFromPaisa(returned),
    replacementValue: moneyFromPaisa(replacement),
    priceDifference: moneyFromPaisa(difference),
    courierCharge: moneyFromPaisa(courier),
    amountToCollect: moneyFromPaisa(collect),
    amountOwed: moneyFromPaisa(owed),
  };
}
