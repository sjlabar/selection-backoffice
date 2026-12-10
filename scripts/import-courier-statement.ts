import { Client } from "pg";
import {
  parseSettlementImportArgs,
  runSettlementImport,
  settlementImportUsage,
} from "../src/lib/import-settlements";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseSettlementImportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(settlementImportUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-import-courier-statement",
  });
  await client.connect();
  try {
    const result = await runSettlementImport(client, parsed.args);
    console.log(`run ${result.runId}  ${result.mode}  ${result.status}  ${result.sourceName}`);
    console.log(
      `read ${result.rowsRead}  imported ${result.rowsImported}  unchanged ${result.rowsUnchanged}  changed ${result.rowsChanged}  review ${result.rowsToReview}  error ${result.rowsError}`,
    );
    if (result.report) {
      console.log(result.report.portalNote);
      console.log(
        `COD on the file Rs ${result.report.totals.cod_pkr_source}  COD this run would write Rs ${result.report.totals.cod_pkr_would_import}`,
      );
      console.log(
        `net Rs ${result.report.totals.net_pkr_would_import}  lines this run would write ${result.report.totals.lines_would_import}`,
      );
      console.log(
        `unmatched ${result.report.checks.unmatched}  COD mismatch ${result.report.checks.cod_mismatch}  duplicate COD ${result.report.checks.duplicate_cod_paid}`,
      );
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
