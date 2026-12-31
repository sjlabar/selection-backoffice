import { shopifyStoreHost } from "@/lib/shopify-hmac";

// Client credentials grant for a Dev Dashboard app. The access token lasts
// 24 hours. It is cached in this process only, and renewed before expiry.
// SHOPIFY_ADMIN_TOKEN remains a fallback for a custom-app token.
// Secrets are never written to logs, the database, or thrown error text.

export const SHOPIFY_TOKEN_RENEW_BEFORE_MS = 60_000;

export const SHOPIFY_READ_SCOPES = [
  "read_orders",
  "read_products",
  "read_customers",
  "read_inventory",
] as const;

export type ShopifyAuthFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export type ShopifyCredentialSource = "client_credentials" | "admin_token";

export type ShopifyAccess = {
  token: string;
  source: ShopifyCredentialSource;
  scopes: string[];
  expiresAt: number | null;
};

type CachedToken = {
  key: string;
  token: string;
  scopes: string[];
  expiresAt: number;
};

let cached: CachedToken | null = null;

export function resetShopifyTokenCache(): void {
  cached = null;
}

export function shopifyCredentialStatus(env: Record<string, string | undefined> = process.env): {
  storeDomain: string;
  hasClientCredentials: boolean;
  hasAdminToken: boolean;
  ready: boolean;
  missing: string[];
} {
  const storeDomain = (env.SHOPIFY_STORE_DOMAIN ?? "").trim();
  const clientId = (env.SHOPIFY_CLIENT_ID ?? "").trim();
  const clientSecret = (env.SHOPIFY_CLIENT_SECRET ?? "").trim();
  const adminToken = (env.SHOPIFY_ADMIN_TOKEN ?? "").trim();
  const hasClientCredentials = clientId !== "" && clientSecret !== "";
  const hasAdminToken = adminToken !== "";
  const missing: string[] = [];
  if (!storeDomain) missing.push("SHOPIFY_STORE_DOMAIN");
  if (!hasClientCredentials && !hasAdminToken) {
    missing.push("SHOPIFY_CLIENT_ID");
    missing.push("SHOPIFY_CLIENT_SECRET");
    missing.push("SHOPIFY_ADMIN_TOKEN");
  } else if ((clientId === "") !== (clientSecret === "")) {
    if (!clientId) missing.push("SHOPIFY_CLIENT_ID");
    if (!clientSecret) missing.push("SHOPIFY_CLIENT_SECRET");
  }
  return {
    storeDomain,
    hasClientCredentials,
    hasAdminToken,
    ready: storeDomain !== "" && (hasClientCredentials || hasAdminToken),
    missing,
  };
}

export function shopifyCredentialError(env: Record<string, string | undefined> = process.env): string | null {
  const status = shopifyCredentialStatus(env);
  if (status.ready) return null;
  if (status.missing.length === 1) return `Set ${status.missing[0]}.`;
  return `Set ${status.missing.join(", ")}.`;
}

export function shopifyTokenUrl(domain: string): string {
  const host = shopifyStoreHost(domain);
  if (!host) throw new Error("SHOPIFY_STORE_DOMAIN must be the store myshopify.com host.");
  return `https://${host}/admin/oauth/access_token`;
}

export async function getShopifyAccessToken(input: {
  storeDomain?: string;
  fetch: ShopifyAuthFetch;
  env?: Record<string, string | undefined>;
  now?: () => number;
}): Promise<ShopifyAccess> {
  const env = input.env ?? process.env;
  const storeDomain = (input.storeDomain ?? env.SHOPIFY_STORE_DOMAIN ?? "").trim();
  const host = shopifyStoreHost(storeDomain);
  if (!host) throw new Error("SHOPIFY_STORE_DOMAIN must be the store myshopify.com host.");

  const clientId = (env.SHOPIFY_CLIENT_ID ?? "").trim();
  const clientSecret = (env.SHOPIFY_CLIENT_SECRET ?? "").trim();
  const adminToken = (env.SHOPIFY_ADMIN_TOKEN ?? "").trim();
  const now = input.now ?? Date.now;

  if (clientId && clientSecret) {
    const key = `${host}\0${clientId}`;
    if (cached && cached.key === key && now() < cached.expiresAt - SHOPIFY_TOKEN_RENEW_BEFORE_MS) {
      return {
        token: cached.token,
        source: "client_credentials",
        scopes: cached.scopes,
        expiresAt: cached.expiresAt,
      };
    }
    const granted = await requestClientCredentialsToken({
      host,
      clientId,
      clientSecret,
      fetch: input.fetch,
    });
    cached = {
      key,
      token: granted.token,
      scopes: granted.scopes,
      expiresAt: now() + granted.expiresIn * 1000,
    };
    return {
      token: granted.token,
      source: "client_credentials",
      scopes: granted.scopes,
      expiresAt: cached.expiresAt,
    };
  }

  if (adminToken) {
    if (/[\r\n]/.test(adminToken)) throw new Error("SHOPIFY_ADMIN_TOKEN is not a valid token.");
    return { token: adminToken, source: "admin_token", scopes: [], expiresAt: null };
  }

  if (clientId || clientSecret) {
    throw new Error("Set both SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET, or set SHOPIFY_ADMIN_TOKEN.");
  }
  throw new Error(
    "Set SHOPIFY_STORE_DOMAIN and either SHOPIFY_CLIENT_ID plus SHOPIFY_CLIENT_SECRET, or SHOPIFY_ADMIN_TOKEN.",
  );
}

async function requestClientCredentialsToken(input: {
  host: string;
  clientId: string;
  clientSecret: string;
  fetch: ShopifyAuthFetch;
}): Promise<{ token: string; scopes: string[]; expiresIn: number }> {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: input.clientId,
    client_secret: input.clientSecret,
  }).toString();
  let response: { ok: boolean; status: number; json: () => Promise<unknown> };
  try {
    response = await input.fetch(`https://${input.host}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
  } catch {
    throw new Error("Shopify token request failed.");
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(`Shopify token request returned HTTP ${response.status}.`);
  }
  const record = asRecord(payload);
  const token = typeof record?.access_token === "string" ? record.access_token.trim() : "";
  if (!token || /[\r\n]/.test(token)) {
    throw new Error("Shopify token response did not include an access token.");
  }
  const expiresRaw = record?.expires_in;
  const expiresIn =
    typeof expiresRaw === "number" && Number.isFinite(expiresRaw) && expiresRaw > 0
      ? Math.trunc(expiresRaw)
      : 86399;
  return { token, scopes: splitScopes(record?.scope), expiresIn };
}

export function splitScopes(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

export function missingShopifyReadScopes(granted: readonly string[]): string[] {
  const have = new Set(granted);
  return SHOPIFY_READ_SCOPES.filter((scope) => !have.has(scope));
}

export function extraShopifyScopes(granted: readonly string[]): string[] {
  const needed = new Set<string>(SHOPIFY_READ_SCOPES);
  return granted.filter((scope) => !needed.has(scope));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
