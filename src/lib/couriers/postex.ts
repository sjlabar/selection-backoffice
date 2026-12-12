import { asRecord, createTrackLimiter, listField, readJson, redactSecrets, textField } from "@/lib/couriers/http";
import { parsePktTimestamp, trackingUrl } from "@/lib/couriers/time";
import {
  CourierHttpError,
  type CourierTrackingAdapter,
  type NormalizedTrackingEvent,
  type TrackShipmentResult,
} from "@/lib/couriers/types";

// GET /order/v1/track-bulk-order with header `token` and query TrackingNumbers.
// The v4.1.9 guide describes a JSON body; public clients say the API wants the query.
// TODO-verify: TrackingNumbers query versus a JSON body, and the history field names.
// TODO-verify: updatedAt timezone. A value with no zone is read as Asia/Karachi.
// TODO-verify: the batch cap. A public client says 10, so this sends 10.
export const POSTEX_TRACK_URL = "https://api.postex.pk/services/integration/api/order/v1/track-bulk-order";

const BATCH = 10;

function historyEvents(cn: string, packet: Record<string, unknown>): TrackShipmentResult {
  const history = listField(packet, ["transactionStatusHistory", "trackingHistory", "trackingResponse"]);
  const events: NormalizedTrackingEvent[] = [];
  for (const item of history) {
    const row = asRecord(item);
    if (!row) continue;
    const raw = textField(row, ["transactionStatusMessage", "status", "orderStatus"]);
    const eventAt = parsePktTimestamp(textField(row, ["updatedAt", "dateTime", "transactionDate"]));
    if (!raw || !eventAt) continue;
    events.push({
      cn,
      eventAt,
      courierStatusRaw: raw,
      location: textField(row, ["location", "city"]),
    });
  }
  if (events.length === 0) {
    return { cn, events: [], error: "PostEx returned no tracking history for this CN." };
  }
  return { cn, events, error: null };
}

function packetsOf(parsed: Record<string, unknown>): Record<string, unknown>[] {
  const dist = parsed.dist;
  if (Array.isArray(dist)) {
    return dist.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
  }
  const one = asRecord(dist);
  if (one) {
    const nested = listField(one, ["trackingResponse", "orders", "list"]);
    if (nested.length > 0) {
      return nested.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
    }
    return [one];
  }
  return [];
}

export const postexAdapter: CourierTrackingAdapter = {
  code: "postex",
  batchSize: BATCH,
  async trackShipments(cns, secrets, ctx) {
    const base = trackingUrl(ctx.env, "POSTEX_TRACK_URL", POSTEX_TRACK_URL);
    const url = new URL(base);
    url.searchParams.set("TrackingNumbers", cns.join(","));
    const limiter = createTrackLimiter(ctx);
    let responseText = "";
    let status = 0;
    try {
      const response = await limiter.request({
        url: url.toString(),
        method: "GET",
        headers: { token: secrets.values.TOKEN ?? "" },
      });
      responseText = response.text;
      status = response.status;
    } catch (error) {
      const message = error instanceof CourierHttpError ? error.message : "PostEx tracking request failed.";
      return cns.map((cn) => ({ cn, events: [], error: message }));
    }
    if (status < 200 || status >= 300) {
      return cns.map((cn) => ({ cn, events: [], error: `PostEx tracking returned HTTP ${status}.` }));
    }
    const parsed = asRecord(readJson(responseText));
    if (!parsed) {
      return cns.map((cn) => ({ cn, events: [], error: "PostEx tracking response was not JSON." }));
    }
    const code = textField(parsed, ["statusCode"]);
    if (code && code !== "200") {
      const detail = redactSecrets(
        textField(parsed, ["statusMessage", "message"]) ?? "PostEx rejected the tracking request.",
        secrets.secretValues,
      );
      return cns.map((cn) => ({ cn, events: [], error: detail }));
    }
    const packets = packetsOf(parsed);
    const byCn = new Map<string, Record<string, unknown>>();
    for (const packet of packets) {
      const track = textField(packet, ["trackingNumber", "tracking_number", "cn"]);
      if (track) byCn.set(track.toUpperCase(), packet);
    }
    if (packets.length === 1 && cns.length === 1 && byCn.size === 0) {
      return [historyEvents(cns[0] ?? "", packets[0] ?? {})];
    }
    return cns.map((cn) => {
      const packet = byCn.get(cn.toUpperCase());
      if (!packet) return { cn, events: [], error: "PostEx did not return this CN." };
      return historyEvents(cn, packet);
    });
  },
};
