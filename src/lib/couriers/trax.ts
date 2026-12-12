import {
  cityIdFromList,
  codNumber,
  gramsToKg,
  httpFailure,
  karachiDay,
  labelFromRecord,
  missingEnv,
  readOptionalLabel,
  runCourierCall,
} from "@/lib/couriers/call";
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

// Trax's merchant portal is sonic.pk. That host is Trax, not the Sonic courier.
// TODO-verify: path, query (`tracking_number`, `type=0`), and auth header.
// Public write-ups disagree. The default is GET /api/shipment/track with the
// API key in Authorization, not Bearer. Override with TRAX_TRACK_URL.
// TODO-verify: details.tracking_history[].status and date_time.
export const TRAX_TRACK_URL = "https://sonic.pk/api/shipment/track";

// Booking uses the same host. City ids and pickup address ids are per account.
// TODO-verify: status 0 means success, /api/shipment/book, /api/shipment/cancel,
// and /api/cities. There is no default loadsheet URL. Set TRAX_LOADSHEET_URL
// or keep the manual loadsheet. A label URL is requested only when TRAX_LABEL_URL is set.
export const TRAX_BOOK_URL = "https://sonic.pk/api/shipment/book";
export const TRAX_CANCEL_URL = "https://sonic.pk/api/shipment/cancel";
export const TRAX_CITIES_URL = "https://sonic.pk/api/cities";

const TRAX_BOOK_ENV = [
  "TRAX_PICKUP_ADDRESS_ID",
  "TRAX_PRODUCT_TYPE_ID",
  "TRAX_SERVICE_TYPE_ID",
  "TRAX_SHIPPING_MODE_ID",
  "TRAX_CHARGES_MODE_ID",
  "TRAX_PAYMENT_MODE_COD",
  "TRAX_PAYMENT_MODE_PREPAID",
] as const;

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

function traxSuccess(parsed: Record<string, unknown>): boolean {
  const status = textField(parsed, ["status"]);
  return status === null || status === "0";
}

async function traxCityId(
  city: string,
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<{ ok: true; id: string } | { ok: false; error: string; log: BookShipmentResult["log"] }> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "TRAX_CITIES_URL", TRAX_CITIES_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "TRAX_CITIES_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "GET",
    headers: { Authorization: secrets.values.API_KEY ?? "", accept: "application/json" },
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("Trax", "cities", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "Trax cities response was not JSON.", log: called.log };
  const id = cityIdFromList(listField(parsed, ["cities", "city_list", "data"]), city);
  if (!id) return { ok: false, error: `Trax has no city named ${city}.`, log: called.log };
  return { ok: true, id };
}

async function traxBook(
  input: BookShipmentInput,
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<BookShipmentResult> {
  const missing = missingEnv(ctx.env, TRAX_BOOK_ENV);
  if (missing) return { ok: false, error: missing, log: null };
  const city = await traxCityId(input.consigneeCity, secrets, ctx);
  if (!city.ok) return { ok: false, error: city.error, log: city.log };
  let url = "";
  try {
    url = trackingUrl(ctx.env, "TRAX_BOOK_URL", TRAX_BOOK_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "TRAX_BOOK_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const paymentMode =
    input.paymentMode === "cod"
      ? ctx.env.TRAX_PAYMENT_MODE_COD?.trim()
      : ctx.env.TRAX_PAYMENT_MODE_PREPAID?.trim();
  const body = {
    service_type_id: Number(ctx.env.TRAX_SERVICE_TYPE_ID),
    pickup_address_id: Number(ctx.env.TRAX_PICKUP_ADDRESS_ID),
    information_display: ctx.env.TRAX_INFORMATION_DISPLAY?.trim() || "0",
    consignee_city_id: Number(city.id),
    consignee_name: input.consigneeName,
    consignee_address: input.consigneeAddress,
    consignee_phone_number_1: input.consigneePhone,
    consignee_email_address: input.consigneeEmail ?? "",
    order_id: input.orderRef,
    item_product_type_id: Number(ctx.env.TRAX_PRODUCT_TYPE_ID),
    item_description: input.remarks?.trim() || `Order ${input.orderRef}`,
    item_quantity: input.pieces,
    item_insurance: 0,
    pickup_date: karachiDay(),
    special_instructions: input.remarks?.trim() || "",
    estimated_weight: gramsToKg(input.weightGrams),
    shipping_mode_id: Number(ctx.env.TRAX_SHIPPING_MODE_ID),
    amount: codNumber(input.codAmount),
    payment_mode_id: Number(paymentMode),
    charges_mode_id: Number(ctx.env.TRAX_CHARGES_MODE_ID),
    open_shipment: 0,
    pieces: input.pieces,
    replacement: 0,
  };
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: {
      Authorization: secrets.values.API_KEY ?? "",
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("Trax", "booking", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "Trax booking response was not JSON.", log: called.log };
  const cn = textField(parsed, ["tracking_number", "trackingNumber", "cn"]);
  if (!traxSuccess(parsed) || !cn) {
    return {
      ok: false,
      error: redactSecrets(textField(parsed, ["message", "error"]) ?? "Trax did not return a CN.", secrets.secretValues),
      log: called.log,
    };
  }
  let label: string | null = labelFromRecord(parsed, secrets.secretValues);
  const labelBase = ctx.env.TRAX_LABEL_URL?.trim();
  if (!label && labelBase) {
    try {
      const labelUrl = new URL(trackingUrl(ctx.env, "TRAX_LABEL_URL", labelBase));
      labelUrl.searchParams.set("tracking_number", cn);
      labelUrl.searchParams.set("type", "1");
      label = await readOptionalLabel(ctx, secrets.secretValues, {
        url: labelUrl.toString(),
        method: "GET",
        headers: { Authorization: secrets.values.API_KEY ?? "" },
      });
    } catch {
      label = null;
    }
  }
  return { ok: true, cn, courierBookingRef: textField(parsed, ["booking_id", "order_id"]), labelUrl: label, log: called.log };
}

async function traxCancel(cn: string, secrets: CourierSecrets, ctx: TrackContext): Promise<CancelBookingResult> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "TRAX_CANCEL_URL", TRAX_CANCEL_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "TRAX_CANCEL_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: {
      Authorization: secrets.values.API_KEY ?? "",
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ tracking_number: cn }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("Trax", "cancel", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "Trax cancel response was not JSON.", log: called.log };
  if (!traxSuccess(parsed)) {
    return {
      ok: false,
      error: redactSecrets(textField(parsed, ["message", "error"]) ?? "Trax did not cancel this CN.", secrets.secretValues),
      log: called.log,
    };
  }
  return { ok: true, log: called.log };
}

async function traxLoadsheet(
  cns: readonly string[],
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<LoadsheetApiResult> {
  const configured = ctx.env.TRAX_LOADSHEET_URL?.trim();
  if (!configured) {
    return {
      ok: false,
      unsupported: true,
      error: "Trax loadsheet is not called until TRAX_LOADSHEET_URL is set. Use the manual loadsheet.",
      log: null,
    };
  }
  let url = "";
  try {
    url = trackingUrl(ctx.env, "TRAX_LOADSHEET_URL", configured);
  } catch (error) {
    const message = error instanceof Error ? error.message : "TRAX_LOADSHEET_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: {
      Authorization: secrets.values.API_KEY ?? "",
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ tracking_numbers: [...cns] }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("Trax", "loadsheet", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "Trax loadsheet response was not JSON.", log: called.log };
  if (!traxSuccess(parsed)) {
    return {
      ok: false,
      error: redactSecrets(
        textField(parsed, ["message", "error"]) ?? "Trax did not generate a loadsheet.",
        secrets.secretValues,
      ),
      log: called.log,
    };
  }
  return {
    ok: true,
    challanNo: textField(parsed, ["loadsheet_id", "load_sheet_id", "id"]),
    slipUrl: labelFromRecord(parsed, secrets.secretValues),
    log: called.log,
  };
}

export const traxAdapter: CourierTrackingAdapter = {
  code: "trax",
  batchSize: 1,
  supportsCancel: true,
  supportsLoadsheet: false,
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
  bookShipment: traxBook,
  cancelBooking: traxCancel,
  generateLoadsheet: traxLoadsheet,
};
