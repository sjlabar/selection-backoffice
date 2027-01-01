import { Client } from "pg";
import { parseSkuImportArgs } from "../src/lib/import-run";
import { orderImportUsage, runOrderImport, type OrderImportResult } from "../src/lib/import-orders";
import { requireDatabaseUrl } from "./load-env";

function printResult(result: OrderImportResult): void {
  console.log(`run ${result.runId}  ${result.mode}  ${result.status}  ${result.sourceName}`);
  console.log(
    `read ${result.rowsRead}  imported ${result.rowsImported}  applied ${result.report?.outcomes.applied ?? 0}  skipped-for-review ${result.report?.outcomes.skipped_for_review ?? result.rowsChanged}  unchanged ${result.rowsUnchanged}  changed ${result.rowsChanged}  review ${result.rowsToReview}  error ${result.rowsError}`,
  );
  if (result.report) {
    console.log(
      `sale on the sheet Rs ${result.report.totals.sale_pkr_source}  sale this run would write Rs ${result.report.totals.sale_pkr_would_import}`,
    );
    console.log(
      `COD on the sheet Rs ${result.report.totals.cod_pkr_source}  COD this run would write Rs ${result.report.totals.cod_pkr_would_import}`,
    );
    console.log(
      `pieces on the sheet ${result.report.totals.pieces_source}  pieces this run would write ${result.report.totals.pieces_would_import}`,
    );
    console.log(result.report.courierNote);
  }
  if (result.errorSummary) console.error(result.errorSummary);
}

async function main(): Promise<void> {
  const parsed = parseSkuImportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(orderImportUsage("manual"));
    process.exit(parsed.error ? 1 : 0);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-import-manual-orders",
  });
  await client.connect();
  try {
    const result = await runOrderImport(client, { ...parsed.args, kind: "manual" });
    printResult(result);
    if (result.status !== "finished" || result.rowsError > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
