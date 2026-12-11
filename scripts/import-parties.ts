import { Client } from "pg";
import { parsePartyImportArgs, partyImportUsage, runPartyImport } from "../src/lib/import-parties";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parsePartyImportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(partyImportUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-import-parties",
  });
  await client.connect();
  try {
    const result = await runPartyImport(client, parsed.args);
    console.log(`run ${result.runId}  ${result.mode}  ${result.status}  ${result.sourceName}`);
    console.log(
      `read ${result.rowsRead}  imported ${result.rowsImported}  unchanged ${result.rowsUnchanged}  changed ${result.rowsChanged}  review ${result.rowsToReview}  error ${result.rowsError}`,
    );
    console.log("History bills post no stock. The file is local. Google Sheets is not opened.");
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
