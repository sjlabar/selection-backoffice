import { flagField, gramsToKg, httpFailure, labelFromRecord, runCourierCall } from "@/lib/couriers/call";
import { asRecord, courierFetch, listField, readJson, redactSecrets, textField } from "@/lib/couriers/http";
import { parseMnpTimestamp, trackingUrl } from "@/lib/couriers/time";
import {
  CourierHttpError,
  type BookShipmentInput,
  type BookShipmentResult,
  type CancelBookingResult,
  type CourierSecrets,
  type CourierTrackingAdapter,
  type LoadsheetApiResult,
  type NormalizedTrackingEvent,
  type TrackContext,
  type TrackShipmentResult,
} from "@/lib/couriers/types";

// Authenticated bulk tracking is the primary path. Up to 200 CNs.
// Credentials go in the JSON body. AccountNo is the courier account number.
export const MNP_TRACK_URL = "https://mnpcourier.com/mycodapi/api/Tracking/Bulk_Consignment_Tracking_New";
// Public single-CN tracking. Used only when username and password are unset.
export const MNP_PUBLIC_TRACK_URL = "https://tracking.mulphilog.com.pk/api/CNTracking";
export const MNP_BULK_LIMIT = 200;
// Public calls stay polite: a few at a time, with the shared timeout and retries.
export const MNP_PUBLIC_CONCURRENCY = 3;

// Booking stays off. Request shapes follow the COD API manual so a later
// enable does not send the guessed body. Load sheet is not in that manual.
export const MNP_BOOK_URL = "https://mnpcourier.com/mycodapi/api/Booking/InsertBookingData";
export const MNP_CANCEL_URL = "https://mnpcourier.com/mycodapi/api/Booking/VoidConsignment";
export const MNP_LOADSHEET_URL = "https://mnpcourier.com/mycodapi/api/Booking/GenerateLoadSheet";

const TIME_LIMIT_MESSAGE = "The sync stopped at the time limit. The next run continues.";

function mnpRow(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) return asRecord(value[0]);
  return asRecord(value);
}

function envelopes(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.map(asRecord).filter((row): row is Record<string, unknown> => row != null);
  }
  const row = asRecord(value);
  return row ? [row] : [];
}

function mnpAuth(secrets: CourierSecrets): { username: string; password: string } {
  return { username: secrets.values.USERNAME ?? "", password: secrets.values.PASSWORD ?? "" };
}

function hasMnpCredentials(secrets: CourierSecrets): boolean {
  return Boolean(secrets.values.USERNAME?.trim() && secrets.values.PASSWORD?.trim());
}

function mnpWeight(input: BookShipmentInput, ctx: TrackContext): { ok: true; weight: number } | { ok: false; error: string } {
  const unit = (ctx.env.MNP_WEIGHT_UNIT?.trim() || "kg").toLowerCase();
  if (unit === "g") return { ok: true, weight: input.weightGrams };
  if (unit === "kg") return { ok: true, weight: gramsToKg(input.weightGrams) };
  return { ok: false, error: "MNP_WEIGHT_UNIT must be kg or g." };
}

function bookingLocation(ctx: TrackContext): { ok: true; locationID: string; returnLocation: string; subAccountId: number } | { ok: false; error: string } {
  const locationID = ctx.env.MNP_LOCATION_ID?.trim() ?? "";
  if (!locationID) return { ok: false, error: "Set MNP_LOCATION_ID before an M&P booking call." };
  const returnRaw = ctx.env.MNP_RETURN_LOCATION?.trim() || locationID;
  const subRaw = ctx.env.MNP_SUB_ACCOUNT_ID?.trim() ?? "";
  const subAccountId = Number(subRaw);
  if (!subRaw || !Number.isInteger(subAccountId)) {
    return { ok: false, error: "Set MNP_SUB_ACCOUNT_ID before an M&P booking call." };
  }
  return { ok: true, locationID, returnLocation: returnRaw, subAccountId };
}

function eventsFromDetail(cn: string, detail: Record<string, unknown>): NormalizedTrackingEvent[] {
  const history = listField(detail, ["CNTrackingDetail", "cnTrackingDetail"]);
  const events: NormalizedTrackingEvent[] = [];
  for (const item of history) {
    const row = asRecord(item);
    if (!row) continue;
    const raw = textField(row, ["TrackingStatus", "trackingStatus"]);
    // TransactionTime is MM/dd/yyyy. BookingDate on the parent is dd Mon yyyy
    // and is not used. PaymentID, AmountPaid, and the invoice list are ignored.
    const eventAt = parseMnpTimestamp(textField(row, ["TransactionTime", "transactionTime"]));
    if (!raw || !eventAt) continue;
    events.push({
      cn,
      eventAt,
      courierStatusRaw: raw,
      location: textField(row, ["Location", "location"]),
    });
  }
  return events;
}

function resultForCn(cn: string, parsed: unknown, secrets: readonly string[]): TrackShipmentResult {
  const rows = envelopes(parsed);
  if (rows.length === 0) {
    return { cn, events: [], error: "M&P tracking response was not JSON." };
  }

  const events: NormalizedTrackingEvent[] = [];
  let failure: string | null = null;
  for (const row of rows) {
    const flag = flagField(row, ["isSuccess", "IsSuccess", "success"]);
    const message = textField(row, ["message", "Message"]);
    if (flag === false) {
      failure = redactSecrets(message ?? "M&P tracking did not succeed.", secrets);
      continue;
    }
    const details = listField(row, ["tracking_Details", "Tracking_Details", "tracking_details"]);
    for (const item of details) {
      const detail = asRecord(item);
      if (!detail) continue;
      const detailCn = textField(detail, ["ConsignmentNumber", "consignmentNumber"]) ?? cn;
      if (detailCn.replace(/\s+/g, "").toUpperCase() !== cn.replace(/\s+/g, "").toUpperCase()) continue;
      events.push(...eventsFromDetail(cn, detail));
    }
  }

  if (events.length === 0) {
    return { cn, events: [], error: failure ?? "M&P returned no tracking history for this CN." };
  }
  return { cn, events, error: null };
}

function resultsFromBulk(cns: readonly string[], parsed: unknown, secrets: readonly string[]): TrackShipmentResult[] {
  const rows = envelopes(parsed);
  if (rows.length === 0) {
    return cns.map((cn) => ({ cn, events: [], error: "M&P tracking response was not JSON." }));
  }
  const failed = rows.find((row) => flagField(row, ["isSuccess", "IsSuccess", "success"]) === false);
  if (failed && rows.every((row) => listField(row, ["tracking_Details", "Tracking_Details", "tracking_details"]).length === 0)) {
    const message = redactSecrets(textField(failed, ["message", "Message"]) ?? "M&P tracking did not succeed.", secrets);
    return cns.map((cn) => ({ cn, events: [], error: message }));
  }
  return cns.map((cn) => resultForCn(cn, parsed, secrets));
}

function publicTrackUrl(env: NodeJS.ProcessEnv, cn: string): string {
  const base = trackingUrl(env, "MNP_PUBLIC_TRACK_URL", MNP_PUBLIC_TRACK_URL);
  const url = new URL(base);
  url.searchParams.set("consignment", cn);
  url.searchParams.set("id", "4");
  return url.toString();
}

function timedOut(ctx: TrackContext): boolean {
  return ctx.deadlineAt != null && Date.now() >= ctx.deadlineAt;
}

async function mapPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      out[index] = await fn(item);
    }
  }
  const workers = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return out;
}

async function trackPublicCn(cn: string, secrets: CourierSecrets, ctx: TrackContext): Promise<TrackShipmentResult> {
  if (timedOut(ctx)) return { cn, events: [], error: TIME_LIMIT_MESSAGE };
  let url = "";
  try {
    url = publicTrackUrl(ctx.env, cn);
  } catch (error) {
    const message = error instanceof Error ? error.message : "MNP_PUBLIC_TRACK_URL is not a valid URL.";
    return { cn, events: [], error: message };
  }
  try {
    const response = await courierFetch(ctx, {
      url,
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (response.status < 200 || response.status >= 300) {
      return { cn, events: [], error: `M&P tracking returned HTTP ${response.status}.` };
    }
    return resultForCn(cn, readJson(response.text), secrets.secretValues);
  } catch (error) {
    const message = error instanceof CourierHttpError ? error.message : "M&P tracking request failed.";
    return { cn, events: [], error: redactSecrets(message, secrets.secretValues) };
  } finally {
    if (ctx.gapMs > 0) await ctx.sleep(ctx.gapMs);
  }
}

async function trackPublic(
  cns: readonly string[],
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<TrackShipmentResult[]> {
  return mapPool(cns, MNP_PUBLIC_CONCURRENCY, (cn) => trackPublicCn(cn, secrets, ctx));
}

async function trackBulk(
  cns: readonly string[],
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<TrackShipmentResult[]> {
  const accountNo = ctx.accountNo?.trim() ?? "";
  if (!accountNo) {
    return cns.map((cn) => ({ cn, events: [], error: "M&P bulk tracking needs the courier account number." }));
  }
  let url = "";
  try {
    url = trackingUrl(ctx.env, "MNP_TRACK_URL", MNP_TRACK_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "MNP_TRACK_URL is not a valid URL.";
    return cns.map((cn) => ({ cn, events: [], error: message }));
  }
  try {
    const response = await courierFetch(ctx, {
      url,
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        Username: secrets.values.USERNAME ?? "",
        Password: secrets.values.PASSWORD ?? "",
        AccountNo: accountNo,
        Consignments: [...cns],
      }),
    });
    if (response.status < 200 || response.status >= 300) {
      return cns.map((cn) => ({ cn, events: [], error: `M&P tracking returned HTTP ${response.status}.` }));
    }
    return resultsFromBulk(cns, readJson(response.text), secrets.secretValues);
  } catch (error) {
    const message = error instanceof CourierHttpError ? error.message : "M&P tracking request failed.";
    return cns.map((cn) => ({ cn, events: [], error: redactSecrets(message, secrets.secretValues) }));
  }
}

async function mnpBook(input: BookShipmentInput, secrets: CourierSecrets, ctx: TrackContext): Promise<BookShipmentResult> {
  const weight = mnpWeight(input, ctx);
  if (!weight.ok) return { ok: false, error: weight.error, log: null };
  const location = bookingLocation(ctx);
  if (!location.ok) return { ok: false, error: location.error, log: null };
  let url = "";
  try {
    url = trackingUrl(ctx.env, "MNP_BOOK_URL", MNP_BOOK_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "MNP_BOOK_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const auth = mnpAuth(secrets);
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      username: auth.username,
      password: auth.password,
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
      locationID: location.locationID,
      AccountNo: input.accountNo,
      InsertType: 19,
      ReturnLocation: location.returnLocation,
      subAccountId: location.subAccountId,
    }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("M&P", "booking", called.response.status), log: called.log };
  }
  const row = mnpRow(readJson(called.response.text));
  if (!row) return { ok: false, error: "M&P booking response was not JSON.", log: called.log };
  // The manual returns the CN in orderReferenceId, not consignmentNumber.
  const cn = textField(row, ["orderReferenceId", "orderReferenceID", "consignmentNumber", "consignmentNo"]);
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
  const locationID = ctx.env.MNP_LOCATION_ID?.trim() ?? "";
  if (!locationID) {
    return { ok: false, error: "Set MNP_LOCATION_ID before an M&P cancel call.", log: null };
  }
  let url = "";
  try {
    url = trackingUrl(ctx.env, "MNP_CANCEL_URL", MNP_CANCEL_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "MNP_CANCEL_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const auth = mnpAuth(secrets);
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      Username: auth.username,
      password: auth.password,
      locationID,
      consignmentNumberList: [cn],
    }),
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
  batchSize: MNP_BULK_LIMIT,
  supportsCancel: true,
  supportsLoadsheet: true,
  async trackShipments(cns, secrets, ctx) {
    if (cns.length === 0) return [];
    if (hasMnpCredentials(secrets)) return trackBulk(cns, secrets, ctx);
    return trackPublic(cns, secrets, ctx);
  },
  bookShipment: mnpBook,
  cancelBooking: mnpCancel,
  generateLoadsheet: mnpLoadsheet,
};
