import { Client } from "pg";
import { parseSkuImportArgs } from "../src/lib/import-run";
import { returnImportUsage, runReturnImport } from "../src/lib/import-returns";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseSkuImportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(returnImportUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-import-returns",
  });
  await client.connect();
  try {
    const result = await runReturnImport(client, parsed.args);
    console.log(`run ${result.runId}  ${result.mode}  ${result.status}  ${result.sourceName}`);
    console.log(
      `read ${result.rowsRead}  imported ${result.rowsImported}  unchanged ${result.rowsUnchanged}  changed ${result.rowsChanged}  review ${result.rowsToReview}  error ${result.rowsError}`,
    );
    if (result.report) {
      console.log(
        `receipts this run would write ${result.report.totals.receipts_would_import}  not-found rows ${result.report.totals.queue_would_open}  orders marked returned ${result.report.totals.orders_would_mark_returned}`,
      );
      console.log(result.report.stockNote);
    }
    if (result.errorSummary) console.error(result.errorSummary);
    if (result.status !== "finished" || result.rowsError > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
