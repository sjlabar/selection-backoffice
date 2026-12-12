import {
  asRecord,
  createTrackLimiter,
  readJson,
  redactSecrets,
  textField,
  type CourierRequest,
  type CourierResponse,
} from "@/lib/couriers/http";
import { CourierHttpError, type CourierCallLog, type TrackContext } from "@/lib/couriers/types";

const SECRET_KEYS = new Set([
  "api_key",
  "api_password",
  "password",
  "token",
  "clientsecret",
  "clientid",
  "client_secret",
  "client_id",
  "authorization",
  "username",
]);

const LABEL_KEYS = [
  "slip_link",
  "slipLink",
  "label_url",
  "labelUrl",
  "airwayBillUrl",
  "airwaybill_link",
  "invoiceUrl",
  "pdf_link",
  "pdfLink",
  "loadSheetUrl",
  "loadsheetUrl",
];

function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEYS.has(key.toLowerCase())) continue;
    out[key] = stripSecrets(item);
  }
  return out;
}

function safeBody(body: string | undefined, secrets: readonly string[]): string {
  const raw = body?.trim() ?? "";
  if (!raw) return "";
  if (raw.startsWith("{") || raw.startsWith("[")) {
    const parsed = readJson(raw);
    if (parsed !== null) return redactSecrets(JSON.stringify(stripSecrets(parsed)), secrets);
  }
  if (raw.includes("=")) {
    const params = new URLSearchParams(raw);
    for (const key of [...params.keys()]) {
      if (SECRET_KEYS.has(key.toLowerCase())) params.delete(key);
    }
    return redactSecrets(params.toString(), secrets);
  }
  return redactSecrets(raw, secrets);
}

export function summarizeCourierCall(input: {
  method: string;
  url: string;
  body?: string;
  responseText: string;
  httpStatus: number | null;
  secrets: readonly string[];
}): CourierCallLog {
  let host = "courier";
  let path = "/";
  try {
    const url = new URL(input.url);
    host = url.host;
    path = url.pathname;
  } catch {
    host = "courier";
  }
  const body = safeBody(input.body, input.secrets);
  const request = [`${input.method} ${host}${path}`, body].filter(Boolean).join(" ");
  const response = input.responseText.startsWith("%PDF")
    ? "PDF response, not stored."
    : redactSecrets(input.responseText, input.secrets) || "Empty response.";
  return {
    method: input.method,
    httpStatus: input.httpStatus,
    requestSummary: request,
    responseSummary: response,
  };
}

export async function runCourierCall(
  ctx: TrackContext,
  secrets: readonly string[],
  request: CourierRequest,
): Promise<{ ok: true; response: CourierResponse; log: CourierCallLog } | { ok: false; error: string; log: CourierCallLog }> {
  const limiter = createTrackLimiter(ctx);
  try {
    const response = await limiter.request(request);
    return {
      ok: true,
      response,
      log: summarizeCourierCall({
        method: request.method,
        url: request.url,
        body: request.body,
        responseText: response.text,
        httpStatus: response.status,
        secrets,
      }),
    };
  } catch (error) {
    const message = error instanceof CourierHttpError ? error.message : "Courier request failed.";
    const clean = redactSecrets(message, secrets);
    return {
      ok: false,
      error: clean,
      log: summarizeCourierCall({
        method: request.method,
        url: request.url,
        body: request.body,
        responseText: clean,
        httpStatus: null,
        secrets,
      }),
    };
  }
}

export function safeLabelUrl(raw: string | null, secrets: readonly string[]): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const printed = url.toString();
  for (const secret of secrets) {
    if (secret.length >= 4 && printed.includes(secret)) return null;
  }
  return printed;
}

export function labelFromRecord(record: Record<string, unknown> | null, secrets: readonly string[]): string | null {
  if (!record) return null;
  const direct = safeLabelUrl(textField(record, LABEL_KEYS), secrets);
  if (direct) return direct;
  const nested = asRecord(record.dist) ?? asRecord(record.data) ?? asRecord(record.result);
  if (!nested || nested === record) return null;
  return safeLabelUrl(textField(nested, LABEL_KEYS), secrets);
}

export function missingEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): string | null {
  const missing = keys.filter((key) => !(env[key]?.trim()));
  if (missing.length === 0) return null;
  return `Set ${missing.join(", ")} before this call.`;
}

export function gramsToKg(grams: number): number {
  return Math.round((grams / 1000) * 1000) / 1000;
}

export function karachiDay(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function codNumber(amount: string): number {
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 100) / 100;
}

export function flagField(record: Record<string, unknown>, keys: readonly string[]): boolean | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value === "string") {
      if (/^(true|yes|1|success)$/i.test(value.trim())) return true;
      if (/^(false|no|0|fail|failed)$/i.test(value.trim())) return false;
    }
  }
  return null;
}

export function cityIdFromList(list: unknown[], city: string): string | null {
  const want = city.trim().toLowerCase();
  const flat = want.replace(/\s+/g, "");
  let fuzzy: string | null = null;
  for (const item of list) {
    const row = asRecord(item);
    if (!row) continue;
    const name = textField(row, ["name", "city_name", "cityName", "CityName"]);
    const id = textField(row, ["id", "city_id", "cityId", "CityID"]);
    if (!name || !id) continue;
    const norm = name.trim().toLowerCase();
    if (norm === want) return id;
    if (!fuzzy && norm.replace(/\s+/g, "") === flat) fuzzy = id;
  }
  return fuzzy;
}

export async function readOptionalLabel(
  ctx: TrackContext,
  secrets: readonly string[],
  request: CourierRequest,
): Promise<string | null> {
  const called = await runCourierCall(ctx, secrets, request);
  if (!called.ok) return null;
  if (called.response.status < 200 || called.response.status >= 300) return null;
  if (called.response.text.startsWith("%PDF")) return null;
  const parsed = asRecord(readJson(called.response.text));
  return labelFromRecord(parsed, secrets);
}

export function httpFailure(courier: string, action: string, status: number): string {
  return `${courier} ${action} returned HTTP ${status}.`;
}
