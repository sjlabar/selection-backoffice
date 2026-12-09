import { Client } from "pg";
import { requireDatabaseUrl } from "./load-env";

// Example cost rows are append-only, so the trigger is disabled inside this
// transaction and re-enabled before commit. A rollback puts the trigger back.
async function main(): Promise<void> {
  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-purge-example",
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query("ALTER TABLE sku_cost_history DISABLE TRIGGER sku_cost_history_append_only");
      const costs = await client.query(`
        DELETE FROM sku_cost_history
        WHERE note LIKE 'EXAMPLE:%'
           OR sku_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%')
      `);
      await client.query("ALTER TABLE sku_cost_history ENABLE TRIGGER sku_cost_history_append_only");
      const aliases = await client.query(`
        DELETE FROM sku_aliases
        WHERE sku_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%')
      `);
      const reviews = await client.query(`
        DELETE FROM sku_review_queue WHERE raw_text LIKE 'EXAMPLE:%'
      `);
      const skus = await client.query(`DELETE FROM skus WHERE notes LIKE 'EXAMPLE:%'`);
      const products = await client.query(`DELETE FROM products WHERE notes LIKE 'EXAMPLE:%'`);
      await client.query("COMMIT");
      console.log(
        `removed example rows: ${products.rowCount ?? 0} products, ${skus.rowCount ?? 0} SKUs, ${costs.rowCount ?? 0} cost rows, ${aliases.rowCount ?? 0} aliases, ${reviews.rowCount ?? 0} review rows`,
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
