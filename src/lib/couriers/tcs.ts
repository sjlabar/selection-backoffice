import {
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
  type CourierCallLog,
  type CourierSecrets,
  type CourierTrackingAdapter,
  type LoadsheetApiResult,
  type NormalizedTrackingEvent,
  type TrackContext,
  type TrackShipmentResult,
} from "@/lib/couriers/types";

// TCS COD API user guide: GET auth, then GET tracking with a bearer token and
// a JSON body { "consignee": ["<CN>"] }. Checkpoints carry the journey.
// TODO-verify: GET with a body versus POST. The guide says GET.
// TODO-verify: whether consignee accepts more than one CN. This sends one.
export const TCS_AUTH_URL = "https://ociconnect.tcscourier.com/auth/api/auth";
export const TCS_TRACK_URL =
  "https://ociconnect.tcscourier.com/tracking/api/Tracking/GetDynamicTrackDetail";

// COD API booking on the same host as tracking.
// TODO-verify: /ecom/api/booking/create field names, servicecode "O", and
// parametertype COD / PREPAID. Shipper and cost centre come from env, not the
// database account number. Cancel and loadsheet are not called unless
// TCS_CANCEL_URL or TCS_LOADSHEET_URL is set. A label is requested only when
// TCS_LABEL_URL is set. A PDF body is not stored.
export const TCS_BOOK_URL = "https://ociconnect.tcscourier.com/ecom/api/booking/create";

const TCS_BOOK_ENV = [
  "TCS_ACCOUNT",
  "TCS_COST_CENTER_CODE",
  "TCS_SHIPPER_NAME",
  "TCS_SHIPPER_ADDRESS",
  "TCS_SHIPPER_CITY",
  "TCS_SHIPPER_MOBILE",
] as const;

async function accessToken(
  secrets: CourierSecrets,
  ctx: Parameters<CourierTrackingAdapter["trackShipments"]>[2],
  limiter: ReturnType<typeof createTrackLimiter>,
): Promise<string> {
  const url = new URL(trackingUrl(ctx.env, "TCS_AUTH_URL", TCS_AUTH_URL));
  url.searchParams.set("clientid", secrets.values.CLIENT_ID ?? "");
  url.searchParams.set("clientsecret", secrets.values.CLIENT_SECRET ?? "");
  const response = await limiter.request({
    url: url.toString(),
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (response.status < 200 || response.status >= 300) {
    throw new CourierHttpError(`TCS auth returned HTTP ${response.status}.`);
  }
  const parsed = asRecord(readJson(response.text));
  const result = asRecord(parsed?.result);
  const token = textField(result ?? {}, ["accessToken", "accesstoken"]) ?? textField(parsed ?? {}, ["accessToken"]);
  if (!token || parsed?.status === false) {
    throw new CourierHttpError("TCS auth did not return a token.");
  }
  return token;
}

function checkpointEvents(cn: string, parsed: Record<string, unknown>): TrackShipmentResult {
  if (textField(parsed, ["message"]) === "FAIL") {
    return {
      cn,
      events: [],
      error: textField(parsed, ["shipmentsummary"]) ?? "TCS did not find this CN.",
    };
  }
  const stations = new Map<string, string>();
  for (const item of listField(parsed, ["deliveryinfo"])) {
    const row = asRecord(item);
    if (!row) continue;
    const when = textField(row, ["datetime"]);
    const station = textField(row, ["station"]);
    if (when && station) stations.set(when, station);
  }
  const events: NormalizedTrackingEvent[] = [];
  for (const item of listField(parsed, ["checkpoints"])) {
    const row = asRecord(item);
    if (!row) continue;
    const raw = textField(row, ["status"]);
    const when = textField(row, ["datetime"]);
    const eventAt = parsePktTimestamp(when);
    if (!raw || !eventAt || !when) continue;
    events.push({ cn, eventAt, courierStatusRaw: raw, location: stations.get(when) ?? null });
  }
  if (events.length === 0) {
    return { cn, events: [], error: "TCS returned no checkpoints for this CN." };
  }
  return { cn, events, error: null };
}

function tcsCn(parsed: Record<string, unknown>): string | null {
  const reply = asRecord(parsed.bookingReply) ?? asRecord(parsed.shipmentinfo);
  return (
    textField(parsed, ["consignmentNo", "consignmentno", "consignmentNumber"]) ??
    (reply ? textField(reply, ["consignmentNo", "consignmentno", "consignmentNumber"]) : null)
  );
}

function tcsFailed(parsed: Record<string, unknown>): boolean {
  const message = textField(parsed, ["message"]);
  if (message && /fail/i.test(message) && !tcsCn(parsed)) return true;
  const status = asRecord(parsed.returnStatus);
  const code = status ? textField(status, ["status", "message"]) : null;
  if (code && /fail/i.test(code) && !tcsCn(parsed)) return true;
  return false;
}

async function tcsBearer(
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<{ ok: true; token: string; log: CourierCallLog } | { ok: false; error: string; log: CourierCallLog | null }> {
  let url: URL;
  try {
    url = new URL(trackingUrl(ctx.env, "TCS_AUTH_URL", TCS_AUTH_URL));
  } catch (error) {
    const message = error instanceof Error ? error.message : "TCS_AUTH_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  url.searchParams.set("clientid", secrets.values.CLIENT_ID ?? "");
  url.searchParams.set("clientsecret", secrets.values.CLIENT_SECRET ?? "");
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url: url.toString(),
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("TCS", "auth", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  const result = asRecord(parsed?.result);
  const token = textField(result ?? {}, ["accessToken", "accesstoken"]) ?? textField(parsed ?? {}, ["accessToken"]);
  if (!token || parsed?.status === false) {
    return { ok: false, error: "TCS auth did not return a token.", log: called.log };
  }
  return { ok: true, token, log: called.log };
}

async function tcsBook(input: BookShipmentInput, secrets: CourierSecrets, ctx: TrackContext): Promise<BookShipmentResult> {
  const missing = missingEnv(ctx.env, TCS_BOOK_ENV);
  if (missing) return { ok: false, error: missing, log: null };
  const auth = await tcsBearer(secrets, ctx);
  if (!auth.ok) return { ok: false, error: auth.error, log: auth.log };
  let url = "";
  try {
    url = trackingUrl(ctx.env, "TCS_BOOK_URL", TCS_BOOK_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "TCS_BOOK_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const hidden = [...secrets.secretValues, auth.token];
  const parameter =
    input.paymentMode === "cod"
      ? ctx.env.TCS_PARAMETER_COD?.trim() || "COD"
      : ctx.env.TCS_PARAMETER_PREPAID?.trim() || "PREPAID";
  const body = {
    shipperinfo: {
      tcsaccount: ctx.env.TCS_ACCOUNT?.trim() ?? "",
      shippername: ctx.env.TCS_SHIPPER_NAME?.trim() ?? "",
      address1: ctx.env.TCS_SHIPPER_ADDRESS?.trim() ?? "",
      countrycode: "PK",
      countryname: "Pakistan",
      cityname: ctx.env.TCS_SHIPPER_CITY?.trim() ?? "",
      mobile: ctx.env.TCS_SHIPPER_MOBILE?.trim() ?? "",
    },
    consigneeinfo: {
      firstname: input.consigneeName,
      middlename: "",
      lastname: "",
      address1: input.consigneeAddress,
      countrycode: "PK",
      countryname: "Pakistan",
      cityname: input.consigneeCity,
      email: input.consigneeEmail ?? "",
      mobile: input.consigneePhone,
    },
    vendorinfo: {
      name: ctx.env.TCS_SHIPPER_NAME?.trim() ?? "",
      address1: ctx.env.TCS_SHIPPER_ADDRESS?.trim() ?? "",
      cityname: ctx.env.TCS_SHIPPER_CITY?.trim() ?? "",
      mobile: ctx.env.TCS_SHIPPER_MOBILE?.trim() ?? "",
    },
    shipmentinfo: {
      costcentercode: ctx.env.TCS_COST_CENTER_CODE?.trim() ?? "",
      referenceno: input.orderRef,
      contentdesc: input.remarks?.trim() || `Order ${input.orderRef}`,
      servicecode: ctx.env.TCS_SERVICE_CODE?.trim() || "O",
      parametertype: parameter,
      shipmentdate: karachiDay(),
      currency: "PKR",
      codamount: codNumber(input.codAmount),
      declaredvalue: null,
      insuredvalue: null,
      dsflag: "N",
      carrierslug: "tcs",
      weightinkg: gramsToKg(input.weightGrams),
      pieces: input.pieces,
      remarks: input.remarks?.trim() || "",
      skus: [],
    },
  };
  const called = await runCourierCall(ctx, hidden, {
    url,
    method: "POST",
    headers: {
      authorization: `Bearer ${auth.token}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("TCS", "booking", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "TCS booking response was not JSON.", log: called.log };
  const cn = tcsCn(parsed);
  if (tcsFailed(parsed) || !cn) {
    return {
      ok: false,
      error: redactSecrets(textField(parsed, ["message", "shipmentsummary"]) ?? "TCS did not return a CN.", hidden),
      log: called.log,
    };
  }
  let label = labelFromRecord(parsed, hidden);
  const labelBase = ctx.env.TCS_LABEL_URL?.trim();
  if (!label && labelBase) {
    try {
      const labelUrl = new URL(trackingUrl(ctx.env, "TCS_LABEL_URL", labelBase));
      labelUrl.searchParams.set("consignmentno", cn);
      label = await readOptionalLabel(ctx, hidden, {
        url: labelUrl.toString(),
        method: "GET",
        headers: { authorization: `Bearer ${auth.token}`, accept: "application/json" },
      });
    } catch {
      label = null;
    }
  }
  return {
    ok: true,
    cn,
    courierBookingRef: textField(parsed, ["traceid", "traceId", "bookingid"]),
    labelUrl: label,
    log: called.log,
  };
}

async function tcsCancel(cn: string, secrets: CourierSecrets, ctx: TrackContext): Promise<CancelBookingResult> {
  const configured = ctx.env.TCS_CANCEL_URL?.trim();
  if (!configured) {
    return {
      ok: false,
      unsupported: true,
      error: "TCS cancel is not called until TCS_CANCEL_URL is set.",
      log: null,
    };
  }
  const auth = await tcsBearer(secrets, ctx);
  if (!auth.ok) return { ok: false, error: auth.error, log: auth.log };
  let url = "";
  try {
    url = trackingUrl(ctx.env, "TCS_CANCEL_URL", configured);
  } catch (error) {
    const message = error instanceof Error ? error.message : "TCS_CANCEL_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const hidden = [...secrets.secretValues, auth.token];
  const called = await runCourierCall(ctx, hidden, {
    url,
    method: "POST",
    headers: {
      authorization: `Bearer ${auth.token}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ consignmentNo: cn }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("TCS", "cancel", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (parsed && tcsFailed(parsed)) {
    return {
      ok: false,
      error: redactSecrets(textField(parsed, ["message"]) ?? "TCS did not cancel this CN.", hidden),
      log: called.log,
    };
  }
  return { ok: true, log: called.log };
}

async function tcsLoadsheet(
  cns: readonly string[],
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<LoadsheetApiResult> {
  const configured = ctx.env.TCS_LOADSHEET_URL?.trim();
  if (!configured) {
    return {
      ok: false,
      unsupported: true,
      error: "TCS loadsheet is not called until TCS_LOADSHEET_URL is set. Use the manual loadsheet.",
      log: null,
    };
  }
  const auth = await tcsBearer(secrets, ctx);
  if (!auth.ok) return { ok: false, error: auth.error, log: auth.log };
  let url = "";
  try {
    url = trackingUrl(ctx.env, "TCS_LOADSHEET_URL", configured);
  } catch (error) {
    const message = error instanceof Error ? error.message : "TCS_LOADSHEET_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const hidden = [...secrets.secretValues, auth.token];
  const called = await runCourierCall(ctx, hidden, {
    url,
    method: "POST",
    headers: {
      authorization: `Bearer ${auth.token}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ consignmentNos: [...cns] }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("TCS", "loadsheet", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "TCS loadsheet response was not JSON.", log: called.log };
  if (tcsFailed(parsed)) {
    return {
      ok: false,
      error: redactSecrets(textField(parsed, ["message"]) ?? "TCS did not generate a loadsheet.", hidden),
      log: called.log,
    };
  }
  return {
    ok: true,
    challanNo: textField(parsed, ["loadsheetNo", "manifestNo", "challanNo"]),
    slipUrl: labelFromRecord(parsed, hidden),
    log: called.log,
  };
}

export const tcsAdapter: CourierTrackingAdapter = {
  code: "tcs",
  batchSize: 1,
  supportsCancel: false,
  supportsLoadsheet: false,
  async trackShipments(cns, secrets, ctx) {
    const limiter = createTrackLimiter(ctx);
    let token = "";
    try {
      token = await accessToken(secrets, ctx, limiter);
    } catch (error) {
      const message = error instanceof CourierHttpError ? error.message : "TCS auth request failed.";
      return cns.map((cn) => ({ cn, events: [], error: redactSecrets(message, secrets.secretValues) }));
    }
    const trackUrl = trackingUrl(ctx.env, "TCS_TRACK_URL", TCS_TRACK_URL);
    const hidden = [...secrets.secretValues, token];
    const results: TrackShipmentResult[] = [];
    for (const cn of cns) {
      try {
        const response = await limiter.request({
          url: trackUrl,
          method: "GET",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({ consignee: [cn] }),
        });
        if (response.status < 200 || response.status >= 300) {
          results.push({ cn, events: [], error: `TCS tracking returned HTTP ${response.status}.` });
          continue;
        }
        const parsed = asRecord(readJson(response.text));
        if (!parsed) {
          results.push({ cn, events: [], error: "TCS tracking response was not JSON." });
          continue;
        }
        const result = checkpointEvents(cn, parsed);
        results.push({ ...result, error: result.error ? redactSecrets(result.error, hidden) : null });
      } catch (error) {
        const message = error instanceof CourierHttpError ? error.message : "TCS tracking request failed.";
        results.push({ cn, events: [], error: redactSecrets(message, hidden) });
      }
    }
    return results;
  },
  bookShipment: tcsBook,
  cancelBooking: tcsCancel,
  generateLoadsheet: tcsLoadsheet,
};
