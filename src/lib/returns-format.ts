export const RETURN_KINDS = ["courier_rto", "customer_return", "exchange"] as const;

export const RETURN_REASONS = [
  "refused",
  "not_available",
  "wrong_address",
  "no_response",
  "cancelled_by_customer",
  "damaged_in_transit",
  "wrong_item",
  "exchange",
  "other",
  "unknown",
] as const;

export type ReturnKind = (typeof RETURN_KINDS)[number];
export type ReturnReason = (typeof RETURN_REASONS)[number];

export function isReturnKind(value: string): value is ReturnKind {
  return (RETURN_KINDS as readonly string[]).includes(value);
}

export function isReturnReason(value: string): value is ReturnReason {
  return (RETURN_REASONS as readonly string[]).includes(value);
}

export function returnKindLabel(kind: string): string {
  switch (kind) {
    case "courier_rto":
      return "Courier return";
    case "customer_return":
      return "Customer return";
    case "exchange":
      return "Exchange";
    default:
      return kind;
  }
}

export function returnReasonLabel(reason: string): string {
  switch (reason) {
    case "refused":
      return "Refused";
    case "not_available":
      return "Not available";
    case "wrong_address":
      return "Wrong address";
    case "no_response":
      return "No response";
    case "cancelled_by_customer":
      return "Cancelled by customer";
    case "damaged_in_transit":
      return "Damaged in transit";
    case "wrong_item":
      return "Wrong item";
    case "exchange":
      return "Exchange";
    case "other":
      return "Other";
    case "unknown":
      return "Unknown";
    default:
      return reason;
  }
}

export function notFoundReasonLabel(reason: string): string {
  switch (reason) {
    case "no_shipment_for_cn":
      return "No shipment for this CN";
    case "incomplete_scan":
      return "Incomplete scan";
    case "cn_missing_on_order":
      return "CN missing on the order";
    case "other":
      return "Other";
    default:
      return reason;
  }
}

// Aging buckets from the returns wireframe: 0-3, 4-7, 8-14, 15+.
export function agingBucket(days: number): string {
  if (!Number.isFinite(days) || days <= 3) return "0-3 days";
  if (days <= 7) return "4-7 days";
  if (days <= 14) return "8-14 days";
  return "15+ days";
}

export function parsePieceQty(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d{1,6}$/.test(value)) return null;
  return Number(value);
}
