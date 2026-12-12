import { asRecord, createTrackLimiter, listField, readJson, redactSecrets, textField } from "@/lib/couriers/http";
import { parsePktTimestamp, trackingUrl } from "@/lib/couriers/time";
import { CourierHttpError, type CourierTrackingAdapter, type TrackShipmentResult } from "@/lib/couriers/types";

// Trax's merchant portal is sonic.pk. That host is Trax, not the Sonic courier.
// TODO-verify: path, query (`tracking_number`, `type=0`), and auth header.
// Public write-ups disagree. The default is GET /api/shipment/track with the
// API key in Authorization, not Bearer. Override with TRAX_TRACK_URL.
// TODO-verify: details.tracking_history[].status and date_time.
export const TRAX_TRACK_URL = "https://sonic.pk/api/shipment/track";

function oneResult(cn: string, parsed: Record<string, unknown>, secrets: readonly string[]): TrackShipmentResult {
  const details = asRecord(parsed.details) ?? parsed;
  const history = listField(details, ["tracking_history", "trackingHistory", "history"]);
  const events = [];
  for (const item of history) {
    const row = asRecord(item);
    if (!row) continue;
    const raw = textField(row, ["status", "Status", "current_status"]);
    const eventAt = parsePktTimestamp(textField(row, ["date_time", "dateTime", "datetime", "created_at"]));
    if (!raw || !eventAt) continue;
    events.push({
      cn,
      eventAt,
      courierStatusRaw: raw,
      location: textField(row, ["location", "Location", "city"]),
    });
  }
  if (events.length === 0) {
    const detail = redactSecrets(
      textField(parsed, ["message", "error"]) ?? "Trax returned no tracking history for this CN.",
      secrets,
    );
    return { cn, events: [], error: detail };
  }
  return { cn, events, error: null };
}

export const traxAdapter: CourierTrackingAdapter = {
  code: "trax",
  batchSize: 1,
  async trackShipments(cns, secrets, ctx) {
    const base = trackingUrl(ctx.env, "TRAX_TRACK_URL", TRAX_TRACK_URL);
    const limiter = createTrackLimiter(ctx);
    const results: TrackShipmentResult[] = [];
    for (const cn of cns) {
      const url = new URL(base);
      url.searchParams.set("tracking_number", cn);
      url.searchParams.set("type", "0");
      try {
        const response = await limiter.request({
          url: url.toString(),
          method: "GET",
          headers: { Authorization: secrets.values.API_KEY ?? "" },
        });
        if (response.status < 200 || response.status >= 300) {
          results.push({ cn, events: [], error: `Trax tracking returned HTTP ${response.status}.` });
          continue;
        }
        const parsed = asRecord(readJson(response.text));
        if (!parsed) {
          results.push({ cn, events: [], error: "Trax tracking response was not JSON." });
          continue;
        }
        results.push(oneResult(cn, parsed, secrets.secretValues));
      } catch (error) {
        const message = error instanceof CourierHttpError ? error.message : "Trax tracking request failed.";
        results.push({ cn, events: [], error: message });
      }
    }
    return results;
  },
};
