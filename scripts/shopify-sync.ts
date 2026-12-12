import { Client } from "pg";
import { parseShopifySyncArgs, runShopifyOrderPoll, shopifySyncUsage } from "../src/lib/shopify-graphql";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseShopifySyncArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(shopifySyncUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const storeDomain = process.env.SHOPIFY_STORE_DOMAIN ?? "";
  const token = process.env.SHOPIFY_ADMIN_TOKEN ?? "";
  if (!storeDomain.trim() || !token.trim()) {
    console.error("Set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_TOKEN. The sync does not run without them.");
    process.exit(1);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-shopify-sync",
  });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const result = await runShopifyOrderPoll(client, {
      since: parsed.since,
      storeDomain,
      token,
      fetch: globalThis.fetch,
      isolate: true,
    });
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
