import { Client } from "pg";
import { parseShopifySyncArgs, shopifySyncUsage } from "../src/lib/shopify-graphql";
import { isShopifyLiveBusy, isShopifyLiveSkip, runLiveShopifyOrderPoll } from "../src/lib/shopify-live";
import { shopifyCredentialStatus } from "../src/lib/shopify-auth";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseShopifySyncArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(shopifySyncUsage());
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
    application_name: "selection-shopify-sync",
  });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const result = await runLiveShopifyOrderPoll(client, {
      trigger: "cli",
      storeDomain: credentials.storeDomain,
      fetch: globalThis.fetch,
      since: parsed.since,
      isolate: true,
    });
    if (isShopifyLiveSkip(result) || isShopifyLiveBusy(result)) {
      console.error(result.reason);
      process.exit(1);
    }
    console.log(
      `run ${result.runId}  ${result.status}  read ${result.ordersRead}  upserted ${result.ordersUpserted}  unchanged ${result.ordersUnchanged}  unmatched ${result.linesUnmatched}  error ${result.ordersError}  pages ${result.pagesRead}`,
    );
    if (result.errorSummary) console.error(result.errorSummary);
    if (result.status !== "finished" || result.ordersError > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Shopify sync failed.";
  console.error(message);
  process.exit(1);
});
