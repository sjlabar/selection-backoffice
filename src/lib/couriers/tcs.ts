import { asRecord, createTrackLimiter, listField, readJson, redactSecrets, textField } from "@/lib/couriers/http";
import { parsePktTimestamp, trackingUrl } from "@/lib/couriers/time";
import {
  CourierHttpError,
  type CourierSecrets,
  type CourierTrackingAdapter,
  type NormalizedTrackingEvent,
  type TrackShipmentResult,
} from "@/lib/couriers/types";

// TCS COD API user guide: GET auth, then GET tracking with a bearer token and
// a JSON body { "consignee": ["<CN>"] }. Checkpoints carry the journey.
// TODO-verify: GET with a body versus POST. The guide says GET.
// TODO-verify: whether consignee accepts more than one CN. This sends one.
export const TCS_AUTH_URL = "https://ociconnect.tcscourier.com/auth/api/auth";
export const TCS_TRACK_URL =
  "https://ociconnect.tcscourier.com/tracking/api/Tracking/GetDynamicTrackDetail";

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

export const tcsAdapter: CourierTrackingAdapter = {
  code: "tcs",
  batchSize: 1,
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
};
