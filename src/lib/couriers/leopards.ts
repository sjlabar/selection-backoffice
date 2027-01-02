import { cityIdFromList, httpFailure, labelFromRecord, runCourierCall } from "@/lib/couriers/call";
import { createTrackLimiter, listField, readJson, redactSecrets, textField, asRecord } from "@/lib/couriers/http";
import { parsePktTimestamp, trackingUrl } from "@/lib/couriers/time";
import {
  CourierHttpError,
  type BookShipmentResult,
  type CancelBookingResult,
  type CourierCallLog,
  type CourierSecrets,
  type CourierTrackingAdapter,
  type LoadsheetApiResult,
  type NormalizedTrackingEvent,
  type TrackContext,
  type TrackShipmentResult,
} from "@/lib/couriers/types";

// Merchant trackBookedPacket. Live host in current public clients is
// merchantapi.leopardscourier.com. Older posts use new.leopardscod.com/webservice.
// TODO-verify: which host this merchant account uses (LEOPARDS_TRACK_URL).
// TODO-verify: packet_list / "Tracking Detail" field names against one live response.
// TODO-verify: how many CNs one track_numbers list accepts. This sends 10.
export const LEOPARDS_TRACK_URL =
  "https://merchantapi.leopardscourier.com/api/trackBookedPacket/format/json/";

// Public merchant API (bookPacket, cancelBookedPackets, generateLoadSheet, getAllCities).
// TODO-verify: live host, city_list field names, origin_city "self", and slip_link.
// TODO-verify: generateLoadSheet response load_sheet_id. Override with the env names below.
export const LEOPARDS_BOOK_URL = "https://merchantapi.leopardscourier.com/api/bookPacket/format/json/";
export const LEOPARDS_CANCEL_URL = "https://merchantapi.leopardscourier.com/api/cancelBookedPackets/format/json/";
export const LEOPARDS_LOADSHEET_URL = "https://merchantapi.leopardscourier.com/api/generateLoadSheet/format/json/";
export const LEOPARDS_CITIES_URL = "https://merchantapi.leopardscourier.com/api/getAllCities/format/json/";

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
  // Tracking Detail is the scan history. booked_packet_status is only a fallback
  // when that list is empty: a summary such as "Assign to Courier" can lag a
  // later Delivered scan, and the scan wins.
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

function leopardsForm(secrets: CourierSecrets, fields: Record<string, string>): string {
  return new URLSearchParams({
    api_key: secrets.values.API_KEY ?? "",
    api_password: secrets.values.API_PASSWORD ?? "",
    ...fields,
  }).toString();
}

function leopardsAccepted(parsed: Record<string, unknown>): boolean {
  const status = textField(parsed, ["status"]);
  const error = textField(parsed, ["error"]);
  return status === "1" && (error === null || error === "0");
}

function leopardsError(parsed: Record<string, unknown>, secrets: readonly string[], fallback: string): string {
  const raw = textField(parsed, ["error", "error_message", "message"]) ?? fallback;
  if (raw === "0") return fallback;
  return redactSecrets(raw, secrets);
}

async function leopardsCityId(
  city: string,
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<{ ok: true; id: string } | { ok: false; error: string; log: CourierCallLog | null }> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "LEOPARDS_CITIES_URL", LEOPARDS_CITIES_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LEOPARDS_CITIES_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: leopardsForm(secrets, {}),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("Leopards", "cities", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "Leopards cities response was not JSON.", log: called.log };
  const id = cityIdFromList(listField(parsed, ["city_list", "cityList", "cities"]), city);
  if (!id) {
    return {
      ok: false,
      error: `Leopards has no city named ${city}.`,
      log: called.log,
    };
  }
  return { ok: true, id };
}

async function leopardsBook(
  input: Parameters<CourierTrackingAdapter["bookShipment"]>[0],
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<BookShipmentResult> {
  const city = await leopardsCityId(input.consigneeCity, secrets, ctx);
  if (!city.ok) return { ok: false, error: city.error, log: city.log };
  let url = "";
  try {
    url = trackingUrl(ctx.env, "LEOPARDS_BOOK_URL", LEOPARDS_BOOK_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LEOPARDS_BOOK_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const fields: Record<string, string> = {
    booked_packet_weight: String(input.weightGrams),
    booked_packet_no_piece: String(input.pieces),
    booked_packet_collect_amount: input.codAmount,
    booked_packet_order_id: input.orderRef,
    origin_city: ctx.env.LEOPARDS_ORIGIN_CITY?.trim() || "self",
    destination_city: city.id,
    shipment_name_eng: input.consigneeName,
    shipment_phone: input.consigneePhone,
    shipment_address: input.consigneeAddress,
  };
  const shipmentType = ctx.env.LEOPARDS_SHIPMENT_TYPE?.trim();
  if (shipmentType) fields.shipment_type = shipmentType;
  if (input.consigneeEmail) fields.shipment_email = input.consigneeEmail;
  if (input.remarks) fields.special_instructions = input.remarks;
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: leopardsForm(secrets, fields),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("Leopards", "booking", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "Leopards booking response was not JSON.", log: called.log };
  const cn = textField(parsed, ["track_number", "trackNumber", "cn"]);
  if (!leopardsAccepted(parsed) || !cn) {
    return { ok: false, error: leopardsError(parsed, secrets.secretValues, "Leopards did not return a CN."), log: called.log };
  }
  return {
    ok: true,
    cn,
    courierBookingRef: textField(parsed, ["booked_packet_id", "slip_no", "packet_id"]),
    labelUrl: labelFromRecord(parsed, secrets.secretValues),
    log: called.log,
  };
}

async function leopardsCancel(cn: string, secrets: CourierSecrets, ctx: TrackContext): Promise<CancelBookingResult> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "LEOPARDS_CANCEL_URL", LEOPARDS_CANCEL_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LEOPARDS_CANCEL_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: leopardsForm(secrets, { cn_numbers: cn }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("Leopards", "cancel", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "Leopards cancel response was not JSON.", log: called.log };
  if (!leopardsAccepted(parsed)) {
    return { ok: false, error: leopardsError(parsed, secrets.secretValues, "Leopards did not cancel this CN."), log: called.log };
  }
  return { ok: true, log: called.log };
}

async function leopardsLoadsheet(
  cns: readonly string[],
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<LoadsheetApiResult> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "LEOPARDS_LOADSHEET_URL", LEOPARDS_LOADSHEET_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "LEOPARDS_LOADSHEET_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const fields: Record<string, string> = { cn_numbers: cns.join(",") };
  const courierName = ctx.env.LEOPARDS_LOADSHEET_COURIER_NAME?.trim();
  if (courierName) fields.courier_name = courierName;
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: leopardsForm(secrets, fields),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("Leopards", "loadsheet", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "Leopards loadsheet response was not JSON.", log: called.log };
  if (!leopardsAccepted(parsed)) {
    return {
      ok: false,
      error: leopardsError(parsed, secrets.secretValues, "Leopards did not generate a loadsheet."),
      log: called.log,
    };
  }
  return {
    ok: true,
    challanNo: textField(parsed, ["load_sheet_id", "loadSheetId", "challan_no"]),
    slipUrl: labelFromRecord(parsed, secrets.secretValues),
    log: called.log,
  };
}

export const leopardsAdapter: CourierTrackingAdapter = {
  code: "leopards",
  batchSize: BATCH,
  supportsCancel: true,
  supportsLoadsheet: true,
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
  bookShipment: leopardsBook,
  cancelBooking: leopardsCancel,
  generateLoadsheet: leopardsLoadsheet,
};
