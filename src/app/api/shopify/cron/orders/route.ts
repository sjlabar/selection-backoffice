import { getPool } from "@/lib/db";
import {
  isShopifyLiveBusy,
  isShopifyLiveSkip,
  readShopifyCronSecret,
  runLiveShopifyOrderPoll,
  shopifyCronSecretMatches,
} from "@/lib/shopify-live";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Hostinger cron calls this. It is not a signed-in page. The shared secret is the check.
// GET is accepted because some Hostinger cron jobs can only fetch a URL.

async function handle(request: Request): Promise<Response> {
  const expected = process.env.SHOPIFY_CRON_SECRET;
  if (!expected?.trim()) {
    return Response.json({ ok: false, error: "SHOPIFY_CRON_SECRET is not set." }, { status: 503 });
  }
  if (!shopifyCronSecretMatches(readShopifyCronSecret(request), expected)) {
    return new Response("Unauthorized\n", { status: 401 });
  }

  const storeDomain = process.env.SHOPIFY_STORE_DOMAIN ?? "";
  const client = await getPool().connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const result = await runLiveShopifyOrderPoll(client, {
      trigger: "cron",
      storeDomain,
      fetch: globalThis.fetch,
      isolate: true,
    });
    if (isShopifyLiveSkip(result)) {
      return Response.json({ ok: true, skipped: true, reason: result.reason });
    }
    if (isShopifyLiveBusy(result)) {
      return Response.json({ ok: false, busy: true, error: result.reason }, { status: 409 });
    }
    return Response.json({
      ok: result.status === "finished",
      runId: result.runId,
      status: result.status,
      ordersRead: result.ordersRead,
      ordersUpserted: result.ordersUpserted,
      ordersUnchanged: result.ordersUnchanged,
      ordersError: result.ordersError,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : "The Shopify order poll failed.";
    return Response.json({ ok: false, error: message }, { status: 500 });
  } finally {
    client.release();
  }
}

export async function GET(request: Request): Promise<Response> {
  return handle(request);
}

export async function POST(request: Request): Promise<Response> {
  return handle(request);
}
