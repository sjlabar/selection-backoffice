import { Client } from "pg";
import { getShopifyAccessToken } from "../src/lib/shopify-auth";
import {
  formatStockPushLine,
  formatStockPushSummary,
  parseShopifyStockPushArgs,
  runShopifyStockPush,
  shopifyStockPushUsage,
  type ShopifyInventoryFetch,
} from "../src/lib/shopify-inventory";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseShopifyStockPushArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(shopifyStockPushUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const fetchImpl: ShopifyInventoryFetch = async (url, init) => fetch(url, init);
  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-shopify-stock-push",
  });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const storeDomain = process.env.SHOPIFY_STORE_DOMAIN ?? "";
    let token = process.env.SHOPIFY_ADMIN_TOKEN ?? "";
    if (parsed.mode === "apply") {
      const access = await getShopifyAccessToken({
        storeDomain,
        fetch: async (url, init) => fetchImpl(url, { method: "POST", headers: init.headers, body: init.body }),
      });
      token = access.token;
    }
    const result = await runShopifyStockPush(client, {
      mode: parsed.mode,
      reconcile: parsed.reconcile,
      storeDomain,
      token,
      locationId: process.env.SHOPIFY_LOCATION_ID ?? "",
      fetch: fetchImpl,
      isolate: true,
      skipExampleSkus: true,
    });
    for (const line of result.lines) console.log(formatStockPushLine(line));
    console.log(formatStockPushSummary(result));
    if (result.errorSummary) console.error(result.errorSummary);
    if (result.errorSummary || result.failed > 0 || result.throttled) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Shopify stock push failed.";
  console.error(message);
  process.exit(1);
});
