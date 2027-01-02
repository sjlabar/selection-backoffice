import { codNumber, httpFailure, labelFromRecord, readOptionalLabel, runCourierCall } from "@/lib/couriers/call";
import { asRecord, courierFetch, createTrackLimiter, listField, readJson, redactSecrets, textField } from "@/lib/couriers/http";
import { parsePostexTimestamp, trackingUrl } from "@/lib/couriers/time";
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

// GET /order/v1/track-bulk-order with header `token` and query TrackingNumbers.
// Live bulk rows are { trackingNumber, message, trackingResponse }. History sits
// on trackingResponse.transactionStatusHistory. A public client caps a call at 10.
export const POSTEX_TRACK_URL = "https://api.postex.pk/services/integration/api/order/v1/track-bulk-order";
// Single-CN track. Used when a bulk row has no history. dist is the journey.
export const POSTEX_TRACK_ORDER_URL = "https://api.postex.pk/services/integration/api/order/v1/track-order";
export const POSTEX_TRACK_CONCURRENCY = 3;

// Public merchant API. TODO-verify these paths against the v4.1.9 guide.
// TODO-verify: invoiceDivision (default 1), pickupAddressCode, and cancel PUT versus POST.
// TODO-verify: get-invoice returns a URL. A PDF body is not stored; the slip is ours.
export const POSTEX_BOOK_URL = "https://api.postex.pk/services/integration/api/order/v3/create-order";
export const POSTEX_CANCEL_URL = "https://api.postex.pk/services/integration/api/order/v1/cancel-order";
export const POSTEX_LOADSHEET_URL = "https://api.postex.pk/services/integration/api/order/v2/generate-load-sheet";
export const POSTEX_LABEL_URL = "https://api.postex.pk/services/integration/api/order/v1/get-invoice";

const BATCH = 10;

function packetBody(packet: Record<string, unknown>): Record<string, unknown> {
  return asRecord(packet.trackingResponse) ?? packet;
}

function historyEvents(cn: string, packet: Record<string, unknown>): TrackShipmentResult {
  const body = packetBody(packet);
  const history = listField(body, ["transactionStatusHistory", "trackingHistory"]);
  const events: NormalizedTrackingEvent[] = [];
  for (const item of history) {
    const row = asRecord(item);
    if (!row) continue;
    const message = textField(row, ["transactionStatusMessage", "status", "orderStatus"]);
    const code = textField(row, ["transactionStatusMessageCode"]);
    const raw = message ?? code;
    const eventAt = parsePostexTimestamp(
      textField(row, ["updatedAt", "modifiedDatetime", "createdDatetime", "dateTime", "transactionDate"]),
    );
    if (!raw || !eventAt) continue;
    events.push({
      cn,
      eventAt,
      courierStatusRaw: raw,
      location: textField(row, ["location", "city", "cityName"]),
      statusCode: code,
    });
  }
  const current = textField(body, ["transactionStatus"]);
  if (current && current.toLowerCase() !== "unbooked") {
    const last = events[events.length - 1];
    const already = last?.courierStatusRaw.trim().toLowerCase() === current.trim().toLowerCase();
    const eventAt =
      last?.eventAt ??
      parsePostexTimestamp(textField(body, ["transactionDate", "orderDeliveryDate", "orderPickupDate"]));
    if (!already && eventAt) {
      events.push({
        cn,
        eventAt,
        courierStatusRaw: current,
        location: textField(body, ["cityName", "city"]),
        statusCode: null,
      });
    }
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

function packetCn(packet: Record<string, unknown>): string | null {
  return (
    textField(packet, ["trackingNumber", "tracking_number", "cn"]) ??
    textField(packetBody(packet), ["trackingNumber", "tracking_number", "cn"])
  );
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
  const workers = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: items.length === 0 ? 0 : workers }, () => worker()));
  return out;
}

async function trackOne(
  cn: string,
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<TrackShipmentResult> {
  if (ctx.deadlineAt != null && Date.now() >= ctx.deadlineAt) {
    return { cn, events: [], error: "The sync stopped at the time limit. The next run continues." };
  }
  let base = "";
  try {
    base = trackingUrl(ctx.env, "POSTEX_TRACK_ORDER_URL", POSTEX_TRACK_ORDER_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "POSTEX_TRACK_ORDER_URL is not a valid URL.";
    return { cn, events: [], error: message };
  }
  try {
    const response = await courierFetch(ctx, {
      url: `${base.replace(/\/$/, "")}/${encodeURIComponent(cn)}`,
      method: "GET",
      headers: { token: secrets.values.TOKEN ?? "", accept: "application/json" },
    });
    if (response.status < 200 || response.status >= 300) {
      return { cn, events: [], error: `PostEx tracking returned HTTP ${response.status}.` };
    }
    const parsed = asRecord(readJson(response.text));
    if (!parsed) return { cn, events: [], error: "PostEx tracking response was not JSON." };
    const code = textField(parsed, ["statusCode"]);
    if (code && code !== "200") {
      return {
        cn,
        events: [],
        error: redactSecrets(textField(parsed, ["statusMessage", "message"]) ?? "PostEx rejected the tracking request.", secrets.secretValues),
      };
    }
    const packet = packetsOf(parsed)[0] ?? asRecord(parsed.dist) ?? parsed;
    return historyEvents(cn, packet);
  } catch (error) {
    const message = error instanceof CourierHttpError ? error.message : "PostEx tracking request failed.";
    return { cn, events: [], error: redactSecrets(message, secrets.secretValues) };
  }
}

function postexOk(parsed: Record<string, unknown>): boolean {
  const code = textField(parsed, ["statusCode", "status"]);
  return code === null || code === "200" || code === "201";
}

function postexError(parsed: Record<string, unknown>, secrets: readonly string[], fallback: string): string {
  return redactSecrets(textField(parsed, ["statusMessage", "message", "error"]) ?? fallback, secrets);
}

function postexDist(parsed: Record<string, unknown>): Record<string, unknown> {
  return asRecord(parsed.dist) ?? parsed;
}

async function postexBook(
  input: BookShipmentInput,
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<BookShipmentResult> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "POSTEX_BOOK_URL", POSTEX_BOOK_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "POSTEX_BOOK_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const division = ctx.env.POSTEX_INVOICE_DIVISION?.trim() || "1";
  if (!/^\d+$/.test(division)) {
    return { ok: false, error: "POSTEX_INVOICE_DIVISION must be a whole number.", log: null };
  }
  const body: Record<string, unknown> = {
    orderRefNumber: input.orderRef,
    invoicePayment: codNumber(input.codAmount),
    orderDetail: input.remarks?.trim() || `Order ${input.orderRef}`,
    customerName: input.consigneeName,
    customerPhone: input.consigneePhone,
    deliveryAddress: input.consigneeAddress,
    transactionNotes: input.remarks?.trim() || "",
    cityName: input.consigneeCity,
    invoiceDivision: Number(division),
    items: input.pieces,
  };
  const pickup = ctx.env.POSTEX_PICKUP_ADDRESS_CODE?.trim();
  if (pickup) body.pickupAddressCode = pickup;
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { token: secrets.values.TOKEN ?? "", "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("PostEx", "booking", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "PostEx booking response was not JSON.", log: called.log };
  if (!postexOk(parsed)) {
    return { ok: false, error: postexError(parsed, secrets.secretValues, "PostEx did not book this order."), log: called.log };
  }
  const dist = postexDist(parsed);
  const cn = textField(dist, ["trackingNumber", "tracking_number", "cn"]);
  if (!cn) {
    return { ok: false, error: postexError(parsed, secrets.secretValues, "PostEx did not return a CN."), log: called.log };
  }
  let label = labelFromRecord(dist, secrets.secretValues) ?? labelFromRecord(parsed, secrets.secretValues);
  if (!label) {
    try {
      const labelBase = trackingUrl(ctx.env, "POSTEX_LABEL_URL", POSTEX_LABEL_URL);
      const labelUrl = new URL(labelBase);
      labelUrl.searchParams.set("trackingNumbers", cn);
      label = await readOptionalLabel(ctx, secrets.secretValues, {
        url: labelUrl.toString(),
        method: "GET",
        headers: { token: secrets.values.TOKEN ?? "", accept: "application/json" },
      });
    } catch {
      label = null;
    }
  }
  return { ok: true, cn, courierBookingRef: textField(dist, ["orderRefNumber", "orderId"]), labelUrl: label, log: called.log };
}

async function postexCancel(cn: string, secrets: CourierSecrets, ctx: TrackContext): Promise<CancelBookingResult> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "POSTEX_CANCEL_URL", POSTEX_CANCEL_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "POSTEX_CANCEL_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const method = (ctx.env.POSTEX_CANCEL_METHOD?.trim() || "PUT").toUpperCase();
  if (method !== "PUT" && method !== "POST") {
    return { ok: false, error: "POSTEX_CANCEL_METHOD must be PUT or POST.", log: null };
  }
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method,
    headers: { token: secrets.values.TOKEN ?? "", "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ trackingNumber: cn }),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("PostEx", "cancel", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "PostEx cancel response was not JSON.", log: called.log };
  if (!postexOk(parsed)) {
    return { ok: false, error: postexError(parsed, secrets.secretValues, "PostEx did not cancel this CN."), log: called.log };
  }
  return { ok: true, log: called.log };
}

async function postexLoadsheet(
  cns: readonly string[],
  secrets: CourierSecrets,
  ctx: TrackContext,
): Promise<LoadsheetApiResult> {
  let url = "";
  try {
    url = trackingUrl(ctx.env, "POSTEX_LOADSHEET_URL", POSTEX_LOADSHEET_URL);
  } catch (error) {
    const message = error instanceof Error ? error.message : "POSTEX_LOADSHEET_URL is not a valid URL.";
    return { ok: false, error: message, log: null };
  }
  const body: Record<string, unknown> = { trackingNumbers: [...cns] };
  const pickup = ctx.env.POSTEX_PICKUP_ADDRESS_CODE?.trim();
  if (pickup) body.pickupAddressCode = pickup;
  const called = await runCourierCall(ctx, secrets.secretValues, {
    url,
    method: "POST",
    headers: { token: secrets.values.TOKEN ?? "", "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!called.ok) return { ok: false, error: called.error, log: called.log };
  if (called.response.status < 200 || called.response.status >= 300) {
    return { ok: false, error: httpFailure("PostEx", "loadsheet", called.response.status), log: called.log };
  }
  const parsed = asRecord(readJson(called.response.text));
  if (!parsed) return { ok: false, error: "PostEx loadsheet response was not JSON.", log: called.log };
  if (!postexOk(parsed)) {
    return { ok: false, error: postexError(parsed, secrets.secretValues, "PostEx did not generate a loadsheet."), log: called.log };
  }
  const dist = postexDist(parsed);
  return {
    ok: true,
    challanNo: textField(dist, ["loadSheetId", "loadsheetId", "load_sheet_id"]),
    slipUrl: labelFromRecord(dist, secrets.secretValues) ?? labelFromRecord(parsed, secrets.secretValues),
    log: called.log,
  };
}

export const postexAdapter: CourierTrackingAdapter = {
  code: "postex",
  batchSize: BATCH,
  supportsCancel: true,
  supportsLoadsheet: true,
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
      const track = packetCn(packet);
      if (track) byCn.set(track.toUpperCase(), packet);
    }
    const initial = cns.map((cn) => {
      const packet = byCn.get(cn.toUpperCase()) ?? (packets.length === 1 && cns.length === 1 ? packets[0] : undefined);
      if (!packet) return { cn, events: [], error: "PostEx did not return this CN." };
      return historyEvents(cn, packet);
    });
    const missing = initial.filter(
      (result) => result.events.length === 0 && result.error === "PostEx returned no tracking history for this CN.",
    );
    if (missing.length === 0) return initial;
    const filled = await mapPool(missing, POSTEX_TRACK_CONCURRENCY, (result) => trackOne(result.cn, secrets, ctx));
    const byFilled = new Map(filled.map((result) => [result.cn.toUpperCase(), result]));
    return initial.map((result) => byFilled.get(result.cn.toUpperCase()) ?? result);
  },
  bookShipment: postexBook,
  cancelBooking: postexCancel,
  generateLoadsheet: postexLoadsheet,
};
