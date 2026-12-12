import { flagField, gramsToKg, httpFailure, labelFromRecord, runCourierCall } from "@/lib/couriers/call";
import { asRecord, createTrackLimiter, listField, readJson, redactSecrets, textField } from "@/lib/couriers/http";
import { parsePktTimestamp, trackingUrl } from "@/lib/couriers/time";
import {
  CourierHttpError,
  type BookShipmentInput,
  type BookShipmentResult,
  type CancelBookingResult,
  type CourierSecrets,
  type CourierTrackingAdapter,
  type LoadsheetApiResult,
  type TrackContext,
  type TrackShipmentResult,
} from "@/lib/couriers/types";

// M&P COD API. Public wrappers POST JSON { username, password, consignment }
// and read shipment.trackingHistory[].trackingStatus. The swagger host is
// mnpcourier.com/mycodapi. The path below is not confirmed.
// TODO-verify: MNP_TRACK_URL against the M&P swagger before turning an account on.
// TODO-verify: whether one call accepts several consignments. This sends one.
export const MNP_TRACK_URL = "https://mnpcourier.com/mycodapi/api/Tracking/ConsignmentTracking";

// Public COD wrappers. TODO-verify these paths against M&P's swagger.
// TODO-verify: weight unit (default kilograms, set MNP_WEIGHT_UNIT=g to send grams),
// service "Overnight", and VoidConsignment's consignmentNumberList.
// TODO-verify: GenerateLoadSheet locationID. Set MNP_LOCATION_ID or the call is not sent.
export const MNP_BOOK_URL = "https://mnpcourier.com/mycodapi/api/Booking/InsertBookingData";
export const MNP_CANCEL_URL = "https://mnpcourier.com/mycodapi/api/Booking/VoidConsignment";
export const MNP_LOADSHEET_URL = "https://mnpcourier.com/mycodapi/api/Booking/GenerateLoadSheet";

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

function mnpRow(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) return asRecord(value[0]);
  return asRecord(value);
}

function mnpAuth(secrets: CourierSecrets): { username: string; password: string } {
  return { username: secrets.values.USERNAME ?? "", password: secrets.values.PASSWORD ?? "" };
}

function mnpWeight(input: BookShipmentInput, ctx: TrackContext): { ok: true; weight: number } | { ok: false; error: string } {
  const unit = (ctx.env.MNP_WEIGHT_UNIT?.trim() || "kg").toLowerCase();
  if (unit === "g") return { ok: true, weight: input.weightGrams };
  if (unit === "kg") return { ok: true, weight: gramsToKg(input.weightGrams) };
  return { ok: false, error: "MNP_WEIGHT_UNIT must be kg or g." };
}

async function mnpBook(input: BookShipmentInput, secrets: CourierSecrets, ctx: TrackContext): Promise<BookShipmentResult> {
  const weight = mnpWeight(input, ctx);
  if (!weight.ok) return { ok: false, error: weight.error, log: null };
  let url = "";
  try {
    url = trackingUrl(ctx.env, "MNP_BOOK_URL", MNP_BOOK_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "MNP_BOOK_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      ...mnpAuth(secrets),
      consigneeName: input.consigneeName,
      consigneeAddress: input.consigneeAddress,
      consigneeMobNo: input.consigneePhone,
      consigneeEmail: input.consigneeEmail ?? "",
      destinationCityName: input.consigneeCity,
      pieces: input.pieces,
      weight: weight.weight,
      codAmount: input.codAmount,
      custRefNo: input.orderRef,
      productDetails: input.remarks?.trim() || `Order ${input.orderRef}`,
      fragile: "No",
      service: ctx.env.MNP_SERVICE?.trim() || "Overnight",
      remarks: input.remarks?.trim() || "",
      insuranceValue: "0",
    }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("M&P", "booking", called.response.status), log: called.log };
  }
  const row = mnpRow(readJson(called.response.text));
  if (!row) return { ok: false, error: "M&P booking response was not JSON.", log: called.log };
  const cn = textField(row, ["consignmentNumber", "consignmentNo", "consignment"]);
  const flag = flagField(row, ["isSuccess", "success"]);
  if (flag === false || !cn) {
    return {
      ok: false,
      error: redactSecrets(textField(row, ["message"]) ?? "M&P did not return a CN.", secrets.secretValues),
      log: called.log,
    };
  }
  return {
    ok: true,
    cn,
    courierBookingRef: textField(row, ["orderReferenceId", "orderReferenceID", "referenceId"]),
    labelUrl: labelFromRecord(row, secrets.secretValues),
    log: called.log,
  };
}

async function mnpCancel(cn: string, secrets: CourierSecrets, ctx: TrackContext): Promise<CancelBookingResult> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "MNP_CANCEL_URL", MNP_CANCEL_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "MNP_CANCEL_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ ...mnpAuth(secrets), consignmentNumberList: [cn] }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("M&P", "cancel", called.response.status), log: called.log };
  }
  const row = mnpRow(readJson(called.response.text));
  if (!row) return { ok: false, error: "M&P cancel response was not JSON.", log: called.log };
  if (flagField(row, ["isSuccess", "success"]) === false) {
    return {
      ok: false,
      error: redactSecrets(textField(row, ["message"]) ?? "M&P did not cancel this CN.", secrets.secretValues),
      log: called.log,
    };
  }
  return { ok: true, log: called.log };
}

async function mnpLoadsheet(
  cns: readonly string[],
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<LoadsheetApiResult> {
  const location = ctx.env.MNP_LOCATION_ID?.trim();
  if (!location) {
    return { ok: false, error: "Set MNP_LOCATION_ID before generating an M&P loadsheet.", log: null };
  }
  let url = "";
  try {
    url = trackingUrl(ctx.env, "MNP_LOADSHEET_URL", MNP_LOADSHEET_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "MNP_LOADSHEET_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      ...mnpAuth(secrets),
      locationID: location,
      consignmentNumberList: [...cns],
    }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("M&P", "loadsheet", called.response.status), log: called.log };
  }
  const row = mnpRow(readJson(called.response.text));
  if (!row) return { ok: false, error: "M&P loadsheet response was not JSON.", log: called.log };
  if (flagField(row, ["isSuccess", "success"]) === false) {
    return {
      ok: false,
      error: redactSecrets(textField(row, ["message"]) ?? "M&P did not generate a loadsheet.", secrets.secretValues),
      log: called.log,
    };
  }
  return {
    ok: true,
    challanNo: textField(row, ["loadsheetId", "loadSheetId", "sheetNo"]),
    slipUrl: labelFromRecord(row, secrets.secretValues),
    log: called.log,
  };
}

export const mnpAdapter: CourierTrackingAdapter = {
  code: "mnp",
  batchSize: 1,
  supportsCancel: true,
  supportsLoadsheet: true,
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
  bookShipment: mnpBook,
  cancelBooking: mnpCancel,
  generateLoadsheet: mnpLoadsheet,
};
