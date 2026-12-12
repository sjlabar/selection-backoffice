import { createHmac, timingSafeEqual } from "node:crypto";

export const SHOPIFY_ORDER_TOPICS = ["orders/create", "orders/updated", "orders/cancelled"] as const;

export type ShopifyOrderTopic = (typeof SHOPIFY_ORDER_TOPICS)[number];

export function isShopifyOrderTopic(value: string): value is ShopifyOrderTopic {
  return (SHOPIFY_ORDER_TOPICS as readonly string[]).includes(value);
}

export function shopifyWebhookHmac(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
}

export function shopifyHmacMatches(rawBody: string, secret: string, header: string | null): boolean {
  if (!header || !secret) return false;
  const expected = Buffer.from(shopifyWebhookHmac(rawBody, secret));
  const received = Buffer.from(header);
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}

// Admin API host only. A custom domain or a bare IP is rejected so the poll
// cannot be pointed at an arbitrary server.
export function shopifyStoreHost(raw: string): string | null {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "");
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(host)) return null;
  return host;
}

export type ShopifyWebhookCheck =
  | { ok: true; topic: ShopifyOrderTopic; webhookId: string; shopDomain: string | null }
  | { ok: false; status: number; ignored: boolean; message: string };

export function verifyShopifyWebhook(input: {
  rawBody: string;
  hmacHeader: string | null;
  secret: string | undefined;
  topic: string | null;
  webhookId: string | null;
  shopDomain: string | null;
  configuredStore: string | null;
}): ShopifyWebhookCheck {
  const secret = input.secret?.trim() ?? "";
  if (!secret) {
    return { ok: false, status: 500, ignored: false, message: "SHOPIFY_WEBHOOK_SECRET is not set." };
  }
  if (!shopifyHmacMatches(input.rawBody, secret, input.hmacHeader)) {
    return { ok: false, status: 401, ignored: false, message: "Unauthorized" };
  }
  const webhookId = input.webhookId?.trim() ?? "";
  if (!webhookId || webhookId.length > 128) {
    return { ok: false, status: 401, ignored: false, message: "Unauthorized" };
  }
  const topic = input.topic?.trim() ?? "";
  if (!isShopifyOrderTopic(topic)) {
    return { ok: false, status: 200, ignored: true, message: "Ignored topic." };
  }
  const headerHost = input.shopDomain ? shopifyStoreHost(input.shopDomain) : null;
  const configured = input.configuredStore?.trim() ? shopifyStoreHost(input.configuredStore) : null;
  if (input.configuredStore?.trim() && !configured) {
    return { ok: false, status: 500, ignored: false, message: "SHOPIFY_STORE_DOMAIN is not a myshopify.com host." };
  }
  if (configured && headerHost !== configured) {
    return { ok: false, status: 401, ignored: false, message: "Unauthorized" };
  }
  return { ok: true, topic, webhookId, shopDomain: headerHost };
}
