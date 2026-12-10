import { Client } from "pg";
import { requireDatabaseUrl } from "./load-env";

// Example cost rows, order history, shipments, loadsheets, and return scans cannot be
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
      const importLinks = await client.query(`
        DELETE FROM import_row_links
        WHERE source_name LIKE 'EXAMPLE:%'
           OR import_run_id IN (SELECT id FROM import_runs WHERE source_name LIKE 'EXAMPLE:%')
           OR (target_table = 'skus' AND target_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%'))
           OR (target_table = 'products' AND target_id IN (SELECT id FROM products WHERE notes LIKE 'EXAMPLE:%'))
           OR (
             target_table = 'sku_cost_history'
             AND target_id IN (
               SELECT id FROM sku_cost_history
               WHERE note LIKE 'EXAMPLE:%'
                  OR sku_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%')
             )
           )
           OR (
             target_table = 'sku_review_queue'
             AND target_id IN (SELECT id FROM sku_review_queue WHERE raw_text LIKE 'EXAMPLE:%')
           )
           OR (
             target_table = 'import_review_items'
             AND target_id IN (
               SELECT id FROM import_review_items
               WHERE source_name LIKE 'EXAMPLE:%' OR coalesce(detail, '') LIKE 'EXAMPLE:%'
             )
           )
      `);
      const importReviews = await client.query(`
        DELETE FROM import_review_items
        WHERE source_name LIKE 'EXAMPLE:%'
           OR coalesce(detail, '') LIKE 'EXAMPLE:%'
           OR import_run_id IN (SELECT id FROM import_runs WHERE source_name LIKE 'EXAMPLE:%')
      `);
      await client.query("ALTER TABLE stock_count_lines DISABLE TRIGGER stock_count_lines_guard");
      await client.query("ALTER TABLE stock_count_sessions DISABLE TRIGGER stock_count_sessions_guard");
      const countLines = await client.query(`
        DELETE FROM stock_count_lines
        WHERE session_id IN (
          SELECT id FROM stock_count_sessions
          WHERE source_name LIKE 'EXAMPLE:%' OR coalesce(notes, '') LIKE 'EXAMPLE:%'
        )
           OR coalesce(note, '') LIKE 'EXAMPLE:%'
      `);
      const countSessions = await client.query(`
        DELETE FROM stock_count_sessions
        WHERE source_name LIKE 'EXAMPLE:%' OR coalesce(notes, '') LIKE 'EXAMPLE:%'
      `);
      await client.query("ALTER TABLE stock_count_lines ENABLE TRIGGER stock_count_lines_guard");
      await client.query("ALTER TABLE stock_count_sessions ENABLE TRIGGER stock_count_sessions_guard");

      const importRuns = await client.query(
        `DELETE FROM import_runs WHERE source_name LIKE 'EXAMPLE:%'`,
      );

      await client.query(`
        DELETE FROM shopify_inventory_sync
        WHERE sku_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%')
      `);

      await client.query("ALTER TABLE return_scans DISABLE TRIGGER return_scans_append_only");
      await client.query("ALTER TABLE return_batches DISABLE TRIGGER return_batches_reject_delete");
      await client.query("ALTER TABLE return_receipts DISABLE TRIGGER return_receipts_reject_delete");
      await client.query("ALTER TABLE return_receipt_lines DISABLE TRIGGER return_receipt_lines_reject_delete");
      await client.query(
        "ALTER TABLE return_not_found_queue DISABLE TRIGGER return_not_found_queue_reject_delete",
      );
      await client.query(`
        CREATE TEMP TABLE example_return_batch_ids ON COMMIT DROP AS
        SELECT id
        FROM return_batches
        WHERE batch_no LIKE 'R-EX-%'
           OR coalesce(notes, '') LIKE 'EXAMPLE:%'
      `);
      await client.query(`
        CREATE TEMP TABLE example_return_receipt_ids ON COMMIT DROP AS
        SELECT r.id
        FROM return_receipts AS r
        WHERE r.receipt_no LIKE 'RR-EX-%'
           OR coalesce(r.reason_note, '') LIKE 'EXAMPLE:%'
           OR coalesce(r.status_conflict_note, '') LIKE 'EXAMPLE:%'
           OR r.order_id IN (SELECT id FROM orders WHERE notes LIKE 'EXAMPLE:%')
           OR r.replacement_order_id IN (SELECT id FROM orders WHERE notes LIKE 'EXAMPLE:%')
           OR r.batch_id IN (SELECT id FROM example_return_batch_ids)
           OR r.shipment_id IN (
             SELECT so.shipment_id
             FROM shipment_orders AS so
             JOIN orders AS o ON o.id = so.order_id
             WHERE o.notes LIKE 'EXAMPLE:%'
           )
      `);
      await client.query(`
        CREATE TEMP TABLE example_return_scan_ids ON COMMIT DROP AS
        SELECT id
        FROM return_scans
        WHERE batch_id IN (SELECT id FROM example_return_batch_ids)
           OR receipt_id IN (SELECT id FROM example_return_receipt_ids)
      `);
      const notFound = await client.query(`
        DELETE FROM return_not_found_queue
        WHERE scan_id IN (SELECT id FROM example_return_scan_ids)
           OR linked_receipt_id IN (SELECT id FROM example_return_receipt_ids)
           OR coalesce(resolution_note, '') LIKE 'EXAMPLE:%'
      `);
      const returnLines = await client.query(`
        DELETE FROM return_receipt_lines
        WHERE receipt_id IN (SELECT id FROM example_return_receipt_ids)
      `);

      await client.query("ALTER TABLE stock_movements DISABLE TRIGGER stock_movements_before_write");
      const movements = await client.query(`
        DELETE FROM stock_movements
        WHERE sku_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%')
           OR source_ref LIKE 'EXAMPLE:%'
           OR reason LIKE 'EXAMPLE:%'
           OR return_receipt_id IN (SELECT id FROM example_return_receipt_ids)
           OR order_line_id IN (
             SELECT ol.id
             FROM order_lines AS ol
             JOIN orders AS o ON o.id = ol.order_id
             WHERE o.notes LIKE 'EXAMPLE:%'
           )
      `);
      await client.query("ALTER TABLE stock_movements ENABLE TRIGGER stock_movements_before_write");

      const returnScans = await client.query(`
        DELETE FROM return_scans
        WHERE id IN (SELECT id FROM example_return_scan_ids)
      `);
      const returnReceipts = await client.query(`
        DELETE FROM return_receipts
        WHERE id IN (SELECT id FROM example_return_receipt_ids)
      `);
      const returnBatches = await client.query(`
        DELETE FROM return_batches
        WHERE id IN (SELECT id FROM example_return_batch_ids)
          AND NOT EXISTS (
            SELECT 1 FROM return_scans AS s WHERE s.batch_id = return_batches.id
          )
      `);
      await client.query("ALTER TABLE return_scans ENABLE TRIGGER return_scans_append_only");
      await client.query("ALTER TABLE return_batches ENABLE TRIGGER return_batches_reject_delete");
      await client.query("ALTER TABLE return_receipts ENABLE TRIGGER return_receipts_reject_delete");
      await client.query("ALTER TABLE return_receipt_lines ENABLE TRIGGER return_receipt_lines_reject_delete");
      await client.query(
        "ALTER TABLE return_not_found_queue ENABLE TRIGGER return_not_found_queue_reject_delete",
      );
      const openingReview = await client.query(`
        DELETE FROM stock_opening_review
        WHERE sheet_sku_text LIKE 'EXAMPLE:%'
           OR coalesce(note, '') LIKE 'EXAMPLE:%'
           OR source_key LIKE 'opening:example%'
           OR source_key LIKE 'EXAMPLE:%'
           OR source_key LIKE 'sheet_opening:EXAMPLE:%'
           OR source_key LIKE 'opening:not-counted:EXAMPLE:%'
           OR source_key LIKE 'screen:%'
             AND note LIKE 'EXAMPLE:%'
      `);

      await client.query(`
        CREATE TEMP TABLE example_settlement_ids ON COMMIT DROP AS
        SELECT id
        FROM courier_settlements
        WHERE coalesce(notes, '') LIKE 'EXAMPLE:%'
           OR statement_ref LIKE 'EX-%'
      `);
      await client.query(`
        UPDATE orders
        SET payment_status = 'pending'
        WHERE payment_mode = 'cod'
          AND payment_status = 'remitted'
          AND id IN (
            SELECT so.order_id
            FROM shipment_orders AS so
            JOIN settlement_lines AS l ON l.shipment_id = so.shipment_id
            WHERE l.settlement_id IN (SELECT id FROM example_settlement_ids)
              AND l.line_type = 'cod_payment'
              AND l.cod_collected > 0
          )
      `);
      await client.query("ALTER TABLE return_receipts DISABLE TRIGGER return_receipts_guard");
      await client.query(`
        UPDATE return_receipts
        SET settlement_line_id = NULL
        WHERE settlement_line_id IN (
          SELECT id FROM settlement_lines
          WHERE settlement_id IN (SELECT id FROM example_settlement_ids)
        )
      `);
      await client.query("ALTER TABLE return_receipts ENABLE TRIGGER return_receipts_guard");
      await client.query("ALTER TABLE settlement_unmatched_queue DISABLE TRIGGER settlement_unmatched_queue_reject_delete");
      await client.query("ALTER TABLE settlement_bank_links DISABLE TRIGGER settlement_bank_links_reject_delete");
      await client.query("ALTER TABLE settlement_adjustments DISABLE TRIGGER settlement_adjustments_reject_delete");
      await client.query("ALTER TABLE settlement_lines DISABLE TRIGGER settlement_lines_reject_delete");
      await client.query("ALTER TABLE settlement_import_files DISABLE TRIGGER settlement_import_files_reject_delete");
      await client.query("ALTER TABLE courier_settlements DISABLE TRIGGER courier_settlements_reject_delete");
      await client.query("ALTER TABLE bank_receipts DISABLE TRIGGER bank_receipts_reject_delete");
      const unmatchedSettlements = await client.query(`
        DELETE FROM settlement_unmatched_queue
        WHERE settlement_line_id IN (
          SELECT id FROM settlement_lines
          WHERE settlement_id IN (SELECT id FROM example_settlement_ids)
        )
      `);
      const bankLinks = await client.query(`
        DELETE FROM settlement_bank_links
        WHERE settlement_id IN (SELECT id FROM example_settlement_ids)
      `);
      const adjustments = await client.query(`
        DELETE FROM settlement_adjustments
        WHERE settlement_id IN (SELECT id FROM example_settlement_ids)
      `);
      const settlementLines = await client.query(`
        DELETE FROM settlement_lines
        WHERE settlement_id IN (SELECT id FROM example_settlement_ids)
      `);
      const settlementFiles = await client.query(`
        DELETE FROM settlement_import_files
        WHERE settlement_id IN (SELECT id FROM example_settlement_ids)
           OR source_key LIKE 'EXAMPLE:%'
      `);
      const settlements = await client.query(`
        DELETE FROM courier_settlements
        WHERE id IN (SELECT id FROM example_settlement_ids)
      `);
      const bankReceipts = await client.query(`
        DELETE FROM bank_receipts
        WHERE coalesce(description, '') LIKE 'EXAMPLE:%'
           OR bank_reference LIKE 'EXAMPLE%'
      `);
      await client.query("ALTER TABLE settlement_unmatched_queue ENABLE TRIGGER settlement_unmatched_queue_reject_delete");
      await client.query("ALTER TABLE settlement_bank_links ENABLE TRIGGER settlement_bank_links_reject_delete");
      await client.query("ALTER TABLE settlement_adjustments ENABLE TRIGGER settlement_adjustments_reject_delete");
      await client.query("ALTER TABLE settlement_lines ENABLE TRIGGER settlement_lines_reject_delete");
      await client.query("ALTER TABLE settlement_import_files ENABLE TRIGGER settlement_import_files_reject_delete");
      await client.query("ALTER TABLE courier_settlements ENABLE TRIGGER courier_settlements_reject_delete");
      await client.query("ALTER TABLE bank_receipts ENABLE TRIGGER bank_receipts_reject_delete");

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
        `removed example rows: ${orders.rowCount ?? 0} orders, ${lines.rowCount ?? 0} lines, ${history.rowCount ?? 0} status rows, ${customers.rowCount ?? 0} customers, ${shipments.rowCount ?? 0} shipments, ${shipmentOrders.rowCount ?? 0} shipment links, ${loadsheets.rowCount ?? 0} loadsheets, ${cnReview.rowCount ?? 0} CN review rows, ${returnReceipts.rowCount ?? 0} return receipts, ${returnLines.rowCount ?? 0} return lines, ${returnScans.rowCount ?? 0} return scans, ${notFound.rowCount ?? 0} not-found rows, ${returnBatches.rowCount ?? 0} return batches, ${settlements.rowCount ?? 0} settlements, ${settlementLines.rowCount ?? 0} settlement lines, ${unmatchedSettlements.rowCount ?? 0} unmatched settlement rows, ${adjustments.rowCount ?? 0} settlement adjustments, ${settlementFiles.rowCount ?? 0} settlement files, ${bankLinks.rowCount ?? 0} bank links, ${bankReceipts.rowCount ?? 0} bank receipts, ${movements.rowCount ?? 0} stock movements, ${countSessions.rowCount ?? 0} count sessions, ${countLines.rowCount ?? 0} count lines, ${openingReview.rowCount ?? 0} opening-review rows, ${importRuns.rowCount ?? 0} import runs, ${importReviews.rowCount ?? 0} import review rows, ${importLinks.rowCount ?? 0} import links, ${products.rowCount ?? 0} products, ${skus.rowCount ?? 0} SKUs, ${costs.rowCount ?? 0} cost rows, ${aliases.rowCount ?? 0} aliases, ${reviews.rowCount ?? 0} review rows`,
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
