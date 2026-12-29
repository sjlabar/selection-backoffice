import { Client } from "pg";
import { expenseImportUsage, parseExpenseImportArgs, runExpenseImport } from "../src/lib/import-expenses";
import { requireDatabaseUrl } from "./load-env";

async function main(): Promise<void> {
  const parsed = parseExpenseImportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    if (parsed.error) console.error(parsed.error);
    console.error(expenseImportUsage());
    process.exit(parsed.error ? 1 : 0);
  }

  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-import-expenses",
  });
  await client.connect();
  try {
    const result = await runExpenseImport(client, parsed.args);
    console.log(`run ${result.runId}  ${result.mode}  ${result.status}  ${result.sourceName}`);
    console.log(
      `read ${result.rowsRead}  imported ${result.rowsImported}  unchanged ${result.rowsUnchanged}  changed ${result.rowsChanged}  review ${result.rowsToReview}  error ${result.rowsError}`,
    );
    console.log("Dry run writes no expenses. A blank Paid From is imported with a flag. The PKR 1 test row goes to review.");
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
