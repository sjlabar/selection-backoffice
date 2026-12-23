import { normalizeCn } from "@/lib/cn";
import type { SheetOrderStatus } from "@/lib/sheet-status";

export type ShipmentStatusName =
  | "booked"
  | "picked_up"
  | "in_transit"
  | "out_for_delivery"
  | "delivered"
  | "returned"
  | "cancelled"
  | "lost";

export type CourierText =
  | { kind: "blank" }
  | { kind: "hand" }
  | { kind: "other" }
  | { kind: "unknown" }
  | { kind: "courier"; code: string };

const COURIER_CODES: Record<string, string> = {
  "m&p": "mnp",
  "m & p": "mnp",
  mnp: "mnp",
  leopards: "leopards",
  leopard: "leopards",
  postex: "postex",
  "post ex": "postex",
  tcs: "tcs",
  trax: "trax",
  sonic: "trax",
};

// Sonic and Trax are one courier. Sheet text "Sonic" maps to Trax.
export function canonicalCourierCode(code: string): string {
  return code === "sonic" ? "trax" : code;
}

const COURIER_NAMES: Record<string, string> = {
  mnp: "M&P",
  leopards: "Leopards",
  postex: "PostEx",
  tcs: "TCS",
  trax: "Trax",
  sonic: "Sonic",
};

export function courierCodeLabel(code: string): string {
  return COURIER_NAMES[code] ?? code;
}

// The name the cutover screen compares with couriers.name, plus hand delivery.
export function shipmentSourceCourier(input: {
  courier: string;
  courierCode: string | null;
  deliveryMethod: "courier" | "hand_delivered";
}): string {
  if (input.deliveryMethod === "hand_delivered") return "Hand delivery";
  const mapped = mapCourierText(input.courier);
  if (mapped.kind === "hand") return "Hand delivery";
  if (input.courierCode) return courierCodeLabel(input.courierCode);
  if (mapped.kind === "courier") return courierCodeLabel(mapped.code);
  const raw = input.courier.trim();
  return raw === "" ? "No courier" : raw;
}

export function mapCourierText(raw: string): CourierText {
  const text = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (text === "") return { kind: "blank" };
  if (text === "other") return { kind: "other" };
  if (text === "hand delivered" || text === "hand delivery" || text === "hand_delivered") return { kind: "hand" };
  const code = COURIER_CODES[text];
  if (!code) return { kind: "unknown" };
  return { kind: "courier", code };
}

// Column R wording. A bare "Dispatched" is the order stage, not a tracking step.
export function mapCourierTracking(raw: string): ShipmentStatusName | null {
  const text = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (text === "") return null;
  if (text === "booked" || text === "pickup request not send" || text === "pickup request not sent" || text === "pending") {
    return "booked";
  }
  if (text === "picked up" || text === "picked" || text === "pickup") return "picked_up";
  if (
    text === "in transit" ||
    text.startsWith("arrived at station") ||
    text.startsWith("dispatched to") ||
    text === "assigned to courier" ||
    text === "assign to courier"
  ) {
    return "in_transit";
  }
  if (text === "out for delivery") return "out_for_delivery";
  if (text === "delivered" || text === "remitted") return "delivered";
  if (
    text === "returned" ||
    text === "return to shipper" ||
    text === "rto" ||
    text === "returned (rto)" ||
    text === "returned (courier)" ||
    text === "returned by courier" ||
    text === "courier returned"
  ) {
    return "returned";
  }
  if (text === "cancelled" || text === "canceled") return "cancelled";
  return null;
}

// Order stage is how far the parcel got. Tracking only refines a dispatched parcel.
export function historyShipmentStatus(input: {
  orderStatus: SheetOrderStatus;
  trackingRaw: string;
  courierReturned: boolean;
}): ShipmentStatusName {
  const tracking = mapCourierTracking(input.trackingRaw);
  if (input.orderStatus === "cancelled") return "cancelled";
  if (input.orderStatus === "returned" || input.courierReturned || tracking === "returned") return "returned";
  if (input.orderStatus === "delivered" || tracking === "delivered") return "delivered";
  if (input.orderStatus === "dispatched") {
    if (tracking === "out_for_delivery") return "out_for_delivery";
    if (tracking === "in_transit") return "in_transit";
    return "picked_up";
  }
  if (tracking === "cancelled") return "cancelled";
  return "booked";
}

export function normalizeReturnCn(raw: string): string | null {
  return normalizeCn(raw.trim().replace(/\.0+$/u, ""));
}

export function cnLooksIncomplete(cn: string | null): boolean {
  return cn === null || cn.length < 8;
}

export function cnPatternWarns(pattern: string | null, cn: string | null): boolean {
  if (!pattern || !cn) return false;
  try {
    return new RegExp(pattern).test(cn) === false;
  } catch {
    return false;
  }
}

export function pickCourierAccount(
  accounts: readonly { id: string; prefix: string | null }[],
  cn: string | null,
): string | null {
  if (cn) {
    const prefixed = accounts.filter((account) => account.prefix && cn.toUpperCase().startsWith(account.prefix.toUpperCase()));
    if (prefixed.length === 1) return prefixed[0]?.id ?? null;
  }
  if (accounts.length === 1) return accounts[0]?.id ?? null;
  return null;
}

export function cnKey(courierCode: string, cn: string): string {
  return `${courierCode}\u0000${cn}`;
}
