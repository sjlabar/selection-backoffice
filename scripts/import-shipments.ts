import { Client } from "pg";
import { parseShipmentImportArgs, runShipmentImport, shipmentImportUsage } from "../src/lib/import-shipments";

import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseShipmentImportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(shipmentImportUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-import-shipments",
  });
  await client.connect();
  try {
    const result = await runShipmentImport(client, parsed.args);
    console.log(`run ${result.runId}  ${result.mode}  ${result.status}  ${result.sourceName}`);
    console.log(
      `read ${result.rowsRead}  imported ${result.rowsImported}  applied ${result.report?.outcomes.applied ?? 0}  skipped-for-review ${result.report?.outcomes.skipped_for_review ?? result.rowsChanged}  unchanged ${result.rowsUnchanged}  changed ${result.rowsChanged}  review ${result.rowsToReview}  error ${result.rowsError}`,
    );
    if (result.report) {
      console.log(
        `COD on the sheet Rs ${result.report.totals.cod_pkr_source}  COD on parcels this run would write Rs ${result.report.totals.cod_pkr_would_import}`,
      );
      console.log(`shipments this run would write ${result.report.totals.shipments_would_import}`);
      console.log(`rows with no parcel ${result.report.outcomes.no_parcel}`);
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
