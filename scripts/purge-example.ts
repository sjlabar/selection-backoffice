import { Client } from "pg";
import { requireDatabaseUrl } from "./load-env";

// Example cost rows, order history, shipments, and loadsheets cannot be
// hard-deleted. Those triggers are disabled inside this transaction and
// re-enabled before commit. A rollback puts the triggers back.
// Shipment links go first: they point at the example orders.
async function main(): Promise<void> {
  const client = new Client({
    connectionString: requireDatabaseUrl(),
    application_name: "selection-purge-example",
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query(`
        DELETE FROM shopify_inventory_sync
        WHERE sku_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%')
      `);
      await client.query("ALTER TABLE stock_movements DISABLE TRIGGER stock_movements_before_write");
      const movements = await client.query(`
        DELETE FROM stock_movements
        WHERE sku_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%')
           OR source_ref LIKE 'EXAMPLE:%'
           OR reason LIKE 'EXAMPLE:%'
           OR order_line_id IN (
             SELECT ol.id
             FROM order_lines AS ol
             JOIN orders AS o ON o.id = ol.order_id
             WHERE o.notes LIKE 'EXAMPLE:%'
           )
      `);
      await client.query("ALTER TABLE stock_movements ENABLE TRIGGER stock_movements_before_write");
      const openingReview = await client.query(
        `DELETE FROM stock_opening_review WHERE sheet_sku_text LIKE 'EXAMPLE:%'`,
      );

      await client.query("ALTER TABLE shipment_orders DISABLE TRIGGER shipment_orders_reject_delete");
      await client.query("ALTER TABLE shipments DISABLE TRIGGER shipments_reject_delete");
      await client.query("ALTER TABLE loadsheets DISABLE TRIGGER loadsheets_reject_delete");
      await client.query(`
        CREATE TEMP TABLE example_shipment_ids ON COMMIT DROP AS
        SELECT DISTINCT so.shipment_id
        FROM shipment_orders AS so
        JOIN orders AS o ON o.id = so.order_id
        WHERE o.notes LIKE 'EXAMPLE:%'
      `);
      await client.query(`
        CREATE TEMP TABLE example_loadsheet_ids ON COMMIT DROP AS
        SELECT DISTINCT s.loadsheet_id AS id
        FROM shipments AS s
        JOIN example_shipment_ids AS e ON e.shipment_id = s.id
        WHERE s.loadsheet_id IS NOT NULL
        UNION
        SELECT id FROM loadsheets WHERE loadsheet_no LIKE 'LS-EX-%'
      `);
      const shipmentOrders = await client.query(`
        DELETE FROM shipment_orders
        WHERE order_id IN (SELECT id FROM orders WHERE notes LIKE 'EXAMPLE:%')
      `);
      const shipments = await client.query(`
        DELETE FROM shipments
        WHERE id IN (SELECT shipment_id FROM example_shipment_ids)
          AND NOT EXISTS (
            SELECT 1 FROM shipment_orders AS so WHERE so.shipment_id = shipments.id
          )
      `);
      const loadsheets = await client.query(`
        DELETE FROM loadsheets
        WHERE id IN (SELECT id FROM example_loadsheet_ids)
          AND NOT EXISTS (
            SELECT 1 FROM shipments AS s WHERE s.loadsheet_id = loadsheets.id
          )
      `);
      const cnReview = await client.query(
        `DELETE FROM shipment_cn_review WHERE notes LIKE 'EXAMPLE:%'`,
      );
      await client.query("ALTER TABLE shipment_orders ENABLE TRIGGER shipment_orders_reject_delete");
      await client.query("ALTER TABLE shipments ENABLE TRIGGER shipments_reject_delete");
      await client.query("ALTER TABLE loadsheets ENABLE TRIGGER loadsheets_reject_delete");

      await client.query(
        "ALTER TABLE order_status_history DISABLE TRIGGER order_status_history_append_only",
      );
      const history = await client.query(`
        DELETE FROM order_status_history
        WHERE order_id IN (SELECT id FROM orders WHERE notes LIKE 'EXAMPLE:%')
      `);
      await client.query(
        "ALTER TABLE order_status_history ENABLE TRIGGER order_status_history_append_only",
      );

      await client.query("ALTER TABLE order_lines DISABLE TRIGGER order_lines_reject_delete");
      const lines = await client.query(`
        DELETE FROM order_lines
        WHERE order_id IN (SELECT id FROM orders WHERE notes LIKE 'EXAMPLE:%')
      `);
      await client.query("ALTER TABLE order_lines ENABLE TRIGGER order_lines_reject_delete");

      await client.query("ALTER TABLE orders DISABLE TRIGGER orders_reject_delete");
      const orders = await client.query(`DELETE FROM orders WHERE notes LIKE 'EXAMPLE:%'`);
      await client.query("ALTER TABLE orders ENABLE TRIGGER orders_reject_delete");

      const customers = await client.query(`DELETE FROM customers WHERE notes LIKE 'EXAMPLE:%'`);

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
        `removed example rows: ${orders.rowCount ?? 0} orders, ${lines.rowCount ?? 0} lines, ${history.rowCount ?? 0} status rows, ${customers.rowCount ?? 0} customers, ${shipments.rowCount ?? 0} shipments, ${shipmentOrders.rowCount ?? 0} shipment links, ${loadsheets.rowCount ?? 0} loadsheets, ${cnReview.rowCount ?? 0} CN review rows, ${movements.rowCount ?? 0} stock movements, ${openingReview.rowCount ?? 0} opening-review rows, ${products.rowCount ?? 0} products, ${skus.rowCount ?? 0} SKUs, ${costs.rowCount ?? 0} cost rows, ${aliases.rowCount ?? 0} aliases, ${reviews.rowCount ?? 0} review rows`,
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
