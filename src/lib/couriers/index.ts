import { canonicalCourierCode } from "@/lib/courier-sheet";
import { leopardsAdapter } from "@/lib/couriers/leopards";
import { mnpAdapter } from "@/lib/couriers/mnp";
import { postexAdapter } from "@/lib/couriers/postex";
import { tcsAdapter } from "@/lib/couriers/tcs";
import { traxAdapter } from "@/lib/couriers/trax";
import type { CourierCode, CourierTrackingAdapter } from "@/lib/couriers/types";

export type { BookShipmentInput, BookShipmentResult, CancelBookingResult, LoadsheetApiResult } from "@/lib/couriers/types";
export { canonicalCourierCode };

const ADAPTERS: Record<CourierCode, CourierTrackingAdapter> = {
  leopards: leopardsAdapter,
  postex: postexAdapter,
  trax: traxAdapter,
  tcs: tcsAdapter,
  mnp: mnpAdapter,
};

export function trackingAdapter(code: string): CourierTrackingAdapter | null {
  const canonical = canonicalCourierCode(code);
  if (canonical in ADAPTERS) return ADAPTERS[canonical as CourierCode];
  return null;
}

export function bookingAdapter(code: string): CourierTrackingAdapter | null {
  return trackingAdapter(code);
}

export function cancelSupported(code: string, env: NodeJS.ProcessEnv): boolean {
  const adapter = trackingAdapter(code);
  if (!adapter) return false;
  if (canonicalCourierCode(code) === "tcs") return Boolean(env.TCS_CANCEL_URL?.trim());
  return adapter.supportsCancel;
}

export function loadsheetSupported(code: string, env: NodeJS.ProcessEnv): boolean {
  const adapter = trackingAdapter(code);
  if (!adapter) return false;
  const canonical = canonicalCourierCode(code);
  if (canonical === "trax") return Boolean(env.TRAX_LOADSHEET_URL?.trim());
  if (canonical === "tcs") return Boolean(env.TCS_LOADSHEET_URL?.trim());
  return adapter.supportsLoadsheet;
}

export const TRACKING_COURIER_CODES = Object.keys(ADAPTERS);
