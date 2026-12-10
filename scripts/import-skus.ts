import { Client } from "pg";
import { parseSkuImportArgs } from "../src/lib/import-run";
import { runSkuImport, skuImportUsage } from "../src/lib/import-skus";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseSkuImportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(skuImportUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-import-skus",
  });
  await client.connect();
  try {
    const result = await runSkuImport(client, parsed.args);
    console.log(`run ${result.runId}  ${result.mode}  ${result.status}  ${result.sourceName}`);
    console.log(
      `read ${result.rowsRead}  imported ${result.rowsImported}  unchanged ${result.rowsUnchanged}  changed ${result.rowsChanged}  review ${result.rowsToReview}  error ${result.rowsError}`,
    );
    if (result.report) {
      console.log(
        `cost on the sheet Rs ${result.report.totals.cost_pkr_source}  cost this run would write Rs ${result.report.totals.cost_pkr_would_import}`,
      );
      console.log(result.report.quantityNote);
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
