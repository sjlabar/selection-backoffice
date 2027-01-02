import { Client } from "pg";
import { applyStaleReviewCleanup, planStaleReviewCleanup } from "../src/lib/import-review-cleanup";
import { requireDatabaseUrl } from "./load-env";

// Dry run is the default. --apply closes review rows the new re-import rules
// would auto-resolve and updates their stored hashes. It does not change orders,
// shipments, SKUs, costs, or stock.

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-close-stale-import-reviews",
  });
  await client.connect();
  try {
    const planned = await planStaleReviewCleanup(client);
    console.log(`${apply ? "apply" : "dry-run"}  stale review rows ${planned.length}`);
    for (const item of planned) {
      console.log(`${item.area}  ${item.sourceName}  ${item.sourceKey}  ${item.issueCode}  ${item.reason}`);
    }
    if (!apply) {
      console.log("No rows were closed. Re-run with --apply after a backup.");
      return;
    }
    await client.query("BEGIN");
    try {
      const closed = await applyStaleReviewCleanup(client, planned);
      await client.query("COMMIT");
      console.log(`closed ${closed}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
