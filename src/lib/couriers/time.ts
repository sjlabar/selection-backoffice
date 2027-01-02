import { createHash } from "node:crypto";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function karachi(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): Date | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}+05:00`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Courier timestamps without a zone are Asia/Karachi. A date with no time is midnight there.
export function parsePktTimestamp(raw: string | null | undefined): Date | null {
  const value = (raw ?? "").trim();
  if (!value) return null;

  if (/[zZ]$/.test(value) || /[+-]\d{2}:?\d{2}$/.test(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(value);
  if (iso) {
    return karachi(Number(iso[1]), Number(iso[2]), Number(iso[3]), Number(iso[4]), Number(iso[5]), Number(iso[6] ?? "0"));
  }

  const dayOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dayOnly) {
    return karachi(Number(dayOnly[1]), Number(dayOnly[2]), Number(dayOnly[3]), 0, 0, 0);
  }

  const longMonth = /^(?:[A-Za-z]+ )?([A-Za-z]{3}) (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2})$/.exec(value);
  if (longMonth) {
    const month = MONTHS.indexOf(longMonth[1].toLowerCase()) + 1;
    if (month < 1) return null;
    return karachi(Number(longMonth[3]), month, Number(longMonth[2]), Number(longMonth[4]), Number(longMonth[5]), 0);
  }

  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if (dmy) {
    return karachi(
      Number(dmy[3]),
      Number(dmy[2]),
      Number(dmy[1]),
      Number(dmy[4] ?? "0"),
      Number(dmy[5] ?? "0"),
      Number(dmy[6] ?? "0"),
    );
  }

  return null;
}

// M&P TransactionTime is MM/dd/yyyy HH:mm:ss in Asia/Karachi. The generic
// parser reads slash dates as day/month, so 12/26/2026 would be dropped and
// 12/14/2026 would become 12 April.
// PostEx sends ISO times with a +0500 offset and no colon.
export function parsePostexTimestamp(raw: string | null | undefined): Date | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  return parsePktTimestamp(normalized);
}

export function parseMnpTimestamp(raw: string | null | undefined): Date | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if (!mdy) return null;
  return karachi(
    Number(mdy[3]),
    Number(mdy[1]),
    Number(mdy[2]),
    Number(mdy[4] ?? "0"),
    Number(mdy[5] ?? "0"),
    Number(mdy[6] ?? "0"),
  );
}

export function trackingEventKey(eventAt: Date, raw: string, location: string | null): string {
  const payload = `${eventAt.toISOString()}\n${raw.trim().toLowerCase()}\n${(location ?? "").trim().toLowerCase()}`;
  return createHash("sha256").update(payload).digest("hex");
}

export function trackingUrl(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const value = env[key]?.trim();
  if (!value) return fallback;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${key} is not a valid URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${key} must be an http or https URL.`);
  }
  return url.toString();
}
