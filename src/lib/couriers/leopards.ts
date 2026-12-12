import { createTrackLimiter, listField, readJson, redactSecrets, textField, asRecord } from "@/lib/couriers/http";
import { parsePktTimestamp, trackingUrl } from "@/lib/couriers/time";
import {
  CourierHttpError,
  type CourierTrackingAdapter,
  type NormalizedTrackingEvent,
  type TrackShipmentResult,
} from "@/lib/couriers/types";

// Merchant trackBookedPacket. Live host in current public clients is
// merchantapi.leopardscourier.com. Older posts use new.leopardscod.com/webservice.
// TODO-verify: which host this merchant account uses (LEOPARDS_TRACK_URL).
// TODO-verify: packet_list / "Tracking Detail" field names against one live response.
// TODO-verify: how many CNs one track_numbers list accepts. This sends 10.
export const LEOPARDS_TRACK_URL =
  "https://merchantapi.leopardscourier.com/api/trackBookedPacket/format/json/";

const BATCH = 10;

function detailTime(row: Record<string, unknown>, bookingDate: string | null): Date | null {
  const combined = textField(row, ["Activity_datetime", "activity_datetime", "ActivityDateTime"]);
  const fromCombined = parsePktTimestamp(combined);
  if (fromCombined) return fromCombined;
  const date = textField(row, ["Activity_Date", "activity_date", "ActivityDate"]);
  const time = textField(row, ["Activity_Time", "activity_time", "ActivityTime"]);
  if (date && time) return parsePktTimestamp(`${date} ${time}`);
  if (date) return parsePktTimestamp(date);
  if (bookingDate) return parsePktTimestamp(bookingDate);
  return null;
}

function eventsForPacket(cn: string, packet: Record<string, unknown>): TrackShipmentResult {
  const details = listField(packet, ["Tracking Detail", "tracking_detail", "Tracking_Detail", "trackingDetail"]);
  const bookingDate = textField(packet, ["booking_date", "bookingDate"]);
  const events: NormalizedTrackingEvent[] = [];
  for (const item of details) {
    const row = asRecord(item);
    if (!row) continue;
    const raw = textField(row, ["Status", "status", "booked_packet_status"]);
    if (!raw) continue;
    const eventAt = detailTime(row, null);
    if (!eventAt) continue;
    events.push({
      cn,
      eventAt,
      courierStatusRaw: raw,
      location: textField(row, ["Location", "location"]),
    });
  }
  if (events.length === 0) {
    const raw = textField(packet, ["booked_packet_status", "Status", "status"]);
    const eventAt = parsePktTimestamp(bookingDate);
    if (raw && eventAt) {
      events.push({ cn, eventAt, courierStatusRaw: raw, location: null });
    }
  }
  if (events.length === 0) {
    return { cn, events: [], error: "Leopards returned no tracking detail for this CN." };
  }
  return { cn, events, error: null };
}

export const leopardsAdapter: CourierTrackingAdapter = {
  code: "leopards",
  batchSize: BATCH,
  async trackShipments(cns, secrets, ctx) {
    const url = trackingUrl(ctx.env, "LEOPARDS_TRACK_URL", LEOPARDS_TRACK_URL);
    const limiter = createTrackLimiter(ctx);
    const body = new URLSearchParams({
      api_key: secrets.values.API_KEY ?? "",
      api_password: secrets.values.API_PASSWORD ?? "",
      track_numbers: cns.join(","),
    });
    let responseText = "";
    let status = 0;
    try {
      const response = await limiter.request({
        url,
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      responseText = response.text;
      status = response.status;
    } catch (error) {
      const message = error instanceof CourierHttpError ? error.message : "Leopards tracking request failed.";
      return cns.map((cn) => ({ cn, events: [], error: message }));
    }
    if (status < 200 || status >= 300) {
      const message = `Leopards tracking returned HTTP ${status}.`;
      return cns.map((cn) => ({ cn, events: [], error: message }));
    }
    const parsed = asRecord(readJson(responseText));
    if (!parsed) {
      return cns.map((cn) => ({ cn, events: [], error: "Leopards tracking response was not JSON." }));
    }
    const packets = listField(parsed, ["packet_list", "packetList"]);
    if (packets.length === 0) {
      const detail = redactSecrets(
        textField(parsed, ["message", "error_message", "errorMessage"]) ?? "Leopards did not return packets.",
        secrets.secretValues,
      );
      return cns.map((cn) => ({ cn, events: [], error: detail }));
    }
    const byCn = new Map<string, Record<string, unknown>>();
    for (const item of packets) {
      const packet = asRecord(item);
      if (!packet) continue;
      const track = textField(packet, ["track_number", "trackNumber", "cn"]);
      if (track) byCn.set(track.toUpperCase(), packet);
    }
    return cns.map((cn) => {
      const packet = byCn.get(cn.toUpperCase());
      if (!packet) return { cn, events: [], error: "Leopards did not return this CN." };
      return eventsForPacket(cn, packet);
    });
  },
};
