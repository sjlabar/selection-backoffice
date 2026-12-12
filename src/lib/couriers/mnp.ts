import { asRecord, createTrackLimiter, listField, readJson, redactSecrets, textField } from "@/lib/couriers/http";
import { parsePktTimestamp, trackingUrl } from "@/lib/couriers/time";
import { CourierHttpError, type CourierTrackingAdapter, type TrackShipmentResult } from "@/lib/couriers/types";

// M&P COD API. Public wrappers POST JSON { username, password, consignment }
// and read shipment.trackingHistory[].trackingStatus. The swagger host is
// mnpcourier.com/mycodapi. The path below is not confirmed.
// TODO-verify: MNP_TRACK_URL against the M&P swagger before turning an account on.
// TODO-verify: whether one call accepts several consignments. This sends one.
export const MNP_TRACK_URL = "https://mnpcourier.com/mycodapi/api/Tracking/ConsignmentTracking";

function eventsFrom(cn: string, parsed: Record<string, unknown>): TrackShipmentResult {
  const shipment = asRecord(parsed.shipment) ?? parsed;
  const history = listField(shipment, ["trackingHistory", "tracking_details", "Details", "details"]);
  const events = [];
  for (const item of history) {
    const row = asRecord(item);
    if (!row) continue;
    const raw = textField(row, ["trackingStatus", "Status", "status", "Detail"]);
    const eventAt = parsePktTimestamp(textField(row, ["dateTime", "DateTime", "datetime", "Date"]));
    if (!raw || !eventAt) continue;
    events.push({
      cn,
      eventAt,
      courierStatusRaw: raw,
      location: textField(row, ["location", "Location", "originCity"]),
    });
  }
  if (events.length === 0) {
    return { cn, events: [], error: "M&P returned no tracking history for this CN." };
  }
  return { cn, events, error: null };
}

export const mnpAdapter: CourierTrackingAdapter = {
  code: "mnp",
  batchSize: 1,
  async trackShipments(cns, secrets, ctx) {
    const url = trackingUrl(ctx.env, "MNP_TRACK_URL", MNP_TRACK_URL);
    const limiter = createTrackLimiter(ctx);
    const results: TrackShipmentResult[] = [];
    for (const cn of cns) {
      try {
        const response = await limiter.request({
          url,
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            username: secrets.values.USERNAME ?? "",
            password: secrets.values.PASSWORD ?? "",
            consignment: cn,
          }),
        });
        if (response.status < 200 || response.status >= 300) {
          results.push({ cn, events: [], error: `M&P tracking returned HTTP ${response.status}.` });
          continue;
        }
        const parsedBody = readJson(response.text);
        const parsed = asRecord(parsedBody) ?? asRecord(Array.isArray(parsedBody) ? parsedBody[0] : null);
        if (!parsed) {
          results.push({ cn, events: [], error: "M&P tracking response was not JSON." });
          continue;
        }
        const message = textField(parsed, ["message"]);
        const result = eventsFrom(cn, parsed);
        if (result.events.length === 0 && message) {
          results.push({ cn, events: [], error: redactSecrets(message, secrets.secretValues) });
          continue;
        }
        results.push(result);
      } catch (error) {
        const message = error instanceof CourierHttpError ? error.message : "M&P tracking request failed.";
        results.push({ cn, events: [], error: redactSecrets(message, secrets.secretValues) });
      }
    }
    return results;
  },
};
