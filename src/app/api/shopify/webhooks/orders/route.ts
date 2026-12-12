import { verifyShopifyWebhook } from "@/lib/shopify-hmac";
import { acceptShopifyWebhook } from "@/lib/shopify-order";
import { withTransaction } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Shopify calls this. It is not a signed-in page. The HMAC is the check.
export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const checked = verifyShopifyWebhook({
    rawBody,
    hmacHeader: request.headers.get("x-shopify-hmac-sha256"),
    secret: process.env.SHOPIFY_WEBHOOK_SECRET,
    topic: request.headers.get("x-shopify-topic"),
    webhookId: request.headers.get("x-shopify-webhook-id"),
    shopDomain: request.headers.get("x-shopify-shop-domain"),
    configuredStore: process.env.SHOPIFY_STORE_DOMAIN ?? null,
  });
  if (!checked.ok) {
    if (checked.status === 401) return new Response("Unauthorized\n", { status: 401 });
    return Response.json({ ok: false, ignored: checked.ignored, error: checked.message }, { status: checked.status });
  }

  try {
    const result = await withTransaction((client) =>
      acceptShopifyWebhook(client, {
        rawBody,
        topic: checked.topic,
        webhookId: checked.webhookId,
        shopDomain: checked.shopDomain,
      }),
    );
    return Response.json(result.body, { status: result.httpStatus });
  } catch {
    return Response.json({ ok: false, error: "Could not store the webhook." }, { status: 500 });
  }
}
