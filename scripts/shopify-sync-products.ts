import { Client } from "pg";
import { shopifyCredentialStatus } from "../src/lib/shopify-auth";
import { isShopifyLiveBusy, runLiveShopifyProductPoll } from "../src/lib/shopify-live";
import { parseShopifyProductSyncArgs, shopifyProductSyncUsage } from "../src/lib/shopify-products";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseShopifyProductSyncArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(shopifyProductSyncUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const credentials = shopifyCredentialStatus();
  if (!credentials.ready) {
    console.error(
      "Set SHOPIFY_STORE_DOMAIN and either SHOPIFY_CLIENT_ID plus SHOPIFY_CLIENT_SECRET, or SHOPIFY_ADMIN_TOKEN.",
    );
    process.exit(1);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-shopify-product-sync",
  });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const result = await runLiveShopifyProductPoll(client, {
      storeDomain: credentials.storeDomain,
      fetch: globalThis.fetch,
      isolate: true,
    });
    if (isShopifyLiveBusy(result)) {
      console.error(result.reason);
      process.exit(1);
    }
    console.log(
      `run ${result.runId}  ${result.status}  products ${result.productsRead}  variants ${result.variantsRead}  linked ${result.variantsLinked}  unchanged ${result.variantsUnchanged}  unmatched ${result.variantsUnmatched}  conflict ${result.variantsConflict}  error ${result.rowsError}  pages ${result.pagesRead}`,
    );
    if (result.errorSummary) console.error(result.errorSummary);
    if (result.status !== "finished" || result.rowsError > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Shopify product sync failed.";
  console.error(message);
  process.exit(1);
});
