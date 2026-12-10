import { Client } from "pg";
import { parseSkuImportArgs } from "../src/lib/import-run";
import { openingStockUsage, runOpeningStockImport } from "../src/lib/opening-stock";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseSkuImportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(openingStockUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-import-opening-stock",
  });
  await client.connect();
  try {
    const result = await runOpeningStockImport(client, parsed.args);
    console.log(`run ${result.runId}  ${result.mode}  ${result.status}  ${result.sourceName}`);
    if (result.sessionId) console.log(`count session ${result.sessionId}`);
    console.log(
      `read ${result.rowsRead}  imported ${result.rowsImported}  unchanged ${result.rowsUnchanged}  changed ${result.rowsChanged}  review ${result.rowsToReview}  error ${result.rowsError}`,
    );
    if (result.report) {
      console.log(
        `openings ${result.report.checks.opening}  adjustments ${result.report.checks.adjustment}  matched ${result.report.checks.matched}  not counted ${result.report.checks.not_counted}`,
      );
      console.log(result.report.stockNote);
    }
    if (result.errorSummary) console.error(result.errorSummary);
    if (result.status !== "finished") process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
