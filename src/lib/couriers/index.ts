import { leopardsAdapter } from "@/lib/couriers/leopards";
import { mnpAdapter } from "@/lib/couriers/mnp";
import { postexAdapter } from "@/lib/couriers/postex";
import { tcsAdapter } from "@/lib/couriers/tcs";
import { traxAdapter } from "@/lib/couriers/trax";
import type { CourierCode, CourierTrackingAdapter } from "@/lib/couriers/types";

const ADAPTERS: Record<CourierCode, CourierTrackingAdapter> = {
  leopards: leopardsAdapter,
  postex: postexAdapter,
  trax: traxAdapter,
  tcs: tcsAdapter,
  mnp: mnpAdapter,
};

export function trackingAdapter(code: string): CourierTrackingAdapter | null {
  if (code in ADAPTERS) return ADAPTERS[code as CourierCode];
  return null;
}

export const TRACKING_COURIER_CODES = Object.keys(ADAPTERS);
