import { Client } from "pg";
import { isCourierTrackingBusy, runLiveCourierTracking } from "../src/lib/courier-sync";
import { requireDatabaseUrl } from "./load-env";

// One read-only pass. Accounts with api_enabled = false are not called.
// Hostinger cron calls GET or POST /api/couriers/cron/tracking. This command does not book or cancel.

async function main(): Promise<void> {
  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-courier-tracking",
  });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    const result = await runLiveCourierTracking(client, {
      fetch: globalThis.fetch,
      trigger: "cli",
      isolate: true,
    });
    if (isCourierTrackingBusy(result)) {
      console.error(result.reason);
      process.exitCode = 1;
      return;
    }
    console.log(
      `run ${result.runId}  ${result.status}  shipments ${result.shipmentsConsidered}  inserted ${result.eventsInserted}  duplicate ${result.eventsDuplicate}  unknown ${result.unknownStatuses}  http ${result.httpCalls}  skipped ${result.accountsSkipped}`,
    );
    if (result.errorSummary) console.error(result.errorSummary);
    if (result.shipmentsConsidered === 0 && result.accountsSkipped === 0 && result.status === "finished") {
      console.log("No courier account has API tracking turned on, or none of them have an open CN.");
    }
    if (result.status !== "finished") process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Courier tracking sync failed.";
  console.error(message);
  process.exit(1);
});
