import { CourierHttpError, type TrackContext } from "@/lib/couriers/types";

export type CourierRequest = {
  url: string;
  method: "GET" | "POST" | "PUT";
  headers: Record<string, string>;
  body?: string;
};

export type CourierResponse = {
  status: number;
  text: string;
  attempts: number;
};

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

// Retries 429 and 5xx with backoff. Other HTTP statuses are returned to the adapter.
// Redirects are refused. The error text is a status, not the URL, so a query secret is not logged.
export async function courierFetch(ctx: TrackContext, request: CourierRequest): Promise<CourierResponse> {
  const label = ctx.callLabel ?? "tracking";
  let lastError = "The courier did not respond.";
  for (let attempt = 1; attempt <= ctx.maxAttempts; attempt += 1) {
    if (attempt > 1) {
      const wait = ctx.backoffMs * 3 ** (attempt - 2);
      await ctx.sleep(wait);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ctx.timeoutMs);
    try {
      const response = await ctx.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: controller.signal,
        redirect: "error",
      });
      const text = await response.text();
      if (retryable(response.status)) {
        lastError = `Courier ${label} returned HTTP ${response.status}.`;
        continue;
      }
      return { status: response.status, text, attempts: attempt };
    } catch {
      lastError = `Courier ${label} request failed.`;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new CourierHttpError(lastError);
}

export type TrackLimiter = {
  request(input: CourierRequest): Promise<CourierResponse>;
  readonly calls: number;
};

export function createTrackLimiter(ctx: TrackContext): TrackLimiter {
  let calls = 0;
  let nextAt = 0;
  return {
    get calls() {
      return calls;
    },
    async request(input) {
      const wait = nextAt - Date.now();
      if (wait > 0) await ctx.sleep(wait);
      calls += 1;
      try {
        return await courierFetch(ctx, input);
      } finally {
        nextAt = Date.now() + ctx.gapMs;
      }
    },
  };
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 400);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function textField(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

export function listField(record: Record<string, unknown>, keys: readonly string[]): unknown[] {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

export function readJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
