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
           OR coalesce(last_error, '') LIKE 'EXAMPLE:%'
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
        CREATE TEMP TABLE example_expense_ids ON COMMIT DROP AS
        SELECT e.id
        FROM expenses AS e
        LEFT JOIN recurring_expense_templates AS t ON t.id = e.recurring_template_id
        WHERE e.expense_no LIKE 'E-EX-%'
           OR coalesce(e.notes, '') LIKE 'EXAMPLE:%'
           OR coalesce(e.description, '') LIKE 'EXAMPLE:%'
           OR coalesce(e.vendor_name, '') LIKE 'EXAMPLE:%'
           OR coalesce(t.name, '') LIKE 'EXAMPLE:%'
           OR e.settlement_id IN (SELECT id FROM example_settlement_ids)
      `);
      await client.query(`
        INSERT INTO example_expense_ids (id)
        SELECT e.id
        FROM expenses AS e
        WHERE (
          e.parent_expense_id IN (SELECT id FROM example_expense_ids)
          OR e.reverses_expense_id IN (SELECT id FROM example_expense_ids)
        )
        AND e.id NOT IN (SELECT id FROM example_expense_ids)
      `);
      await client.query("ALTER TABLE expense_attachments DISABLE TRIGGER expense_attachments_reject_delete");
      await client.query("ALTER TABLE meta_ad_spend_daily DISABLE TRIGGER meta_ad_spend_daily_reject_delete");
      await client.query("ALTER TABLE expenses DISABLE TRIGGER expenses_guard");
      await client.query("ALTER TABLE expenses DISABLE TRIGGER expenses_reject_delete");
      await client.query("ALTER TABLE recurring_expense_templates DISABLE TRIGGER recurring_expense_templates_reject_delete");
      await client.query("ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only");
      const expenseAttachments = await client.query(`
        DELETE FROM expense_attachments
        WHERE expense_id IN (SELECT id FROM example_expense_ids)
      `);
      const metaSpend = await client.query(`
        DELETE FROM meta_ad_spend_daily
        WHERE expense_id IN (SELECT id FROM example_expense_ids)
           OR coalesce(import_ref, '') LIKE 'EXAMPLE:%'
      `);
      await client.query(`
        UPDATE expenses
        SET parent_expense_id = NULL,
            reverses_expense_id = NULL,
            recurring_template_id = NULL
        WHERE id IN (SELECT id FROM example_expense_ids)
      `);
      const expenseAudit = await client.query(`
        DELETE FROM audit_log
        WHERE table_name = 'expenses'
          AND row_id IN (SELECT id FROM example_expense_ids)
      `);
      const expensesRemoved = await client.query(`
        DELETE FROM expenses
        WHERE id IN (SELECT id FROM example_expense_ids)
      `);
      const templateAudit = await client.query(`
        DELETE FROM audit_log
        WHERE table_name = 'recurring_expense_templates'
          AND row_id IN (SELECT id FROM recurring_expense_templates WHERE name LIKE 'EXAMPLE:%')
      `);
      const templates = await client.query(`
        DELETE FROM recurring_expense_templates
        WHERE name LIKE 'EXAMPLE:%'
      `);
      await client.query("ALTER TABLE expense_attachments ENABLE TRIGGER expense_attachments_reject_delete");
      await client.query("ALTER TABLE meta_ad_spend_daily ENABLE TRIGGER meta_ad_spend_daily_reject_delete");
      await client.query("ALTER TABLE expenses ENABLE TRIGGER expenses_guard");
      await client.query("ALTER TABLE expenses ENABLE TRIGGER expenses_reject_delete");
      await client.query("ALTER TABLE recurring_expense_templates ENABLE TRIGGER recurring_expense_templates_reject_delete");
      await client.query("ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only");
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
      await client.query(
        "ALTER TABLE shipment_tracking_events DISABLE TRIGGER shipment_tracking_events_append_only",
      );
      const trackingEvents = await client.query(`
        DELETE FROM shipment_tracking_events
        WHERE shipment_id IN (SELECT shipment_id FROM example_shipment_ids)
      `);
      await client.query(
        "ALTER TABLE shipment_tracking_events ENABLE TRIGGER shipment_tracking_events_append_only",
      );
      const statusReviews = await client.query(`
        DELETE FROM courier_status_reviews
        WHERE coalesce(notes, '') LIKE 'EXAMPLE:%'
           OR sample_shipment_id IN (SELECT shipment_id FROM example_shipment_ids)
      `);
      const trackingAccounts = await client.query(`
        DELETE FROM courier_tracking_sync_accounts
        WHERE run_id IN (
          SELECT id FROM courier_tracking_sync_runs
          WHERE coalesce(notes, '') LIKE 'EXAMPLE:%'
             OR coalesce(error_summary, '') LIKE 'EXAMPLE:%'
        )
      `);
      const trackingRuns = await client.query(`
        DELETE FROM courier_tracking_sync_runs
        WHERE coalesce(notes, '') LIKE 'EXAMPLE:%'
           OR coalesce(error_summary, '') LIKE 'EXAMPLE:%'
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
      await client.query(
        "ALTER TABLE courier_api_calls DISABLE TRIGGER courier_api_calls_append_only",
      );
      const apiCalls = await client.query(`
        DELETE FROM courier_api_calls
        WHERE request_summary LIKE 'EXAMPLE:%'
           OR response_summary LIKE 'EXAMPLE:%'
           OR shipment_id IN (SELECT shipment_id FROM example_shipment_ids)
      `);
      await client.query(
        "ALTER TABLE courier_api_calls ENABLE TRIGGER courier_api_calls_append_only",
      );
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

      const shopifyWebhooks = await client.query(`
        DELETE FROM shopify_webhook_events
        WHERE webhook_id LIKE 'example-%'
           OR coalesce(payload->>'note', '') LIKE 'EXAMPLE:%'
           OR order_id IN (SELECT id FROM orders WHERE notes LIKE 'EXAMPLE:%')
      `);
      const shopifyRuns = await client.query(`
        DELETE FROM shopify_sync_order_errors
        WHERE run_id IN (
          SELECT id FROM shopify_sync_runs
          WHERE coalesce(error_summary, '') LIKE 'EXAMPLE:%'
        );
        DELETE FROM shopify_sync_runs
        WHERE coalesce(error_summary, '') LIKE 'EXAMPLE:%'
      `);
      const shopifyProductRuns = await client.query(`
        DELETE FROM shopify_product_sync_runs
        WHERE coalesce(error_summary, '') LIKE 'EXAMPLE:%'
      `);
      const shopifyCancels = await client.query(`
        DELETE FROM shopify_cancel_reviews
        WHERE order_id IN (SELECT id FROM orders WHERE notes LIKE 'EXAMPLE:%')
      `);

      await client.query("ALTER TABLE orders DISABLE TRIGGER orders_reject_delete");
      const orders = await client.query(`DELETE FROM orders WHERE notes LIKE 'EXAMPLE:%'`);
      await client.query("ALTER TABLE orders ENABLE TRIGGER orders_reject_delete");

      const customers = await client.query(`DELETE FROM customers WHERE notes LIKE 'EXAMPLE:%'`);

      await client.query(`
        CREATE TEMP TABLE example_party_ids ON COMMIT DROP AS
        SELECT id FROM parties
        WHERE coalesce(notes, '') LIKE 'EXAMPLE:%' OR party_code LIKE 'P-EX-%'
      `);
      await client.query(`
        CREATE TEMP TABLE example_party_bill_ids ON COMMIT DROP AS
        SELECT id FROM party_bills
        WHERE coalesce(notes, '') LIKE 'EXAMPLE:%'
           OR bill_no LIKE 'W-EX-%'
           OR bill_no LIKE 'CCS-EX-%'
           OR coalesce(walk_in_name, '') LIKE 'EXAMPLE:%'
           OR party_id IN (SELECT id FROM example_party_ids)
      `);
      await client.query(`
        CREATE TEMP TABLE example_lot_ids ON COMMIT DROP AS
        SELECT id FROM production_lots
        WHERE lot_no LIKE 'L-EX-%' OR coalesce(notes, '') LIKE 'EXAMPLE:%'
      `);
      await client.query(`
        CREATE TEMP TABLE example_fabric_ids ON COMMIT DROP AS
        SELECT id FROM fabric_purchases
        WHERE purchase_no LIKE 'P-EX-%'
           OR coalesce(notes, '') LIKE 'EXAMPLE:%'
           OR supplier_party_id IN (SELECT id FROM example_party_ids)
      `);
      await client.query(`
        CREATE TEMP TABLE example_batch_ids ON COMMIT DROP AS
        SELECT id FROM lot_packing_batches
        WHERE lot_id IN (SELECT id FROM example_lot_ids)
           OR coalesce(notes, '') LIKE 'EXAMPLE:%'
      `);
      await client.query(`
        CREATE TEMP TABLE example_charge_ids ON COMMIT DROP AS
        SELECT id FROM lot_charges
        WHERE lot_id IN (SELECT id FROM example_lot_ids)
           OR vendor_party_id IN (SELECT id FROM example_party_ids)
           OR coalesce(description, '') LIKE 'EXAMPLE:%'
      `);
      await client.query(`
        CREATE TEMP TABLE example_supplier_payment_ids ON COMMIT DROP AS
        SELECT id FROM supplier_payments
        WHERE party_id IN (SELECT id FROM example_party_ids)
           OR lot_id IN (SELECT id FROM example_lot_ids)
           OR coalesce(notes, '') LIKE 'EXAMPLE:%'
      `);
      await client.query(`
        CREATE TEMP TABLE example_stage_ids ON COMMIT DROP AS
        SELECT id FROM lot_stages WHERE lot_id IN (SELECT id FROM example_lot_ids)
      `);
      await client.query(`
        CREATE TEMP TABLE example_issue_ids ON COMMIT DROP AS
        SELECT id FROM lot_fabric_issues
        WHERE lot_id IN (SELECT id FROM example_lot_ids)
           OR fabric_purchase_id IN (SELECT id FROM example_fabric_ids)
      `);
      await client.query(`
        CREATE TEMP TABLE example_packing_line_ids ON COMMIT DROP AS
        SELECT id FROM lot_packing_lines WHERE batch_id IN (SELECT id FROM example_batch_ids)
      `);
      await client.query("ALTER TABLE stock_movements DISABLE TRIGGER stock_movements_before_write");
      const lotMovements = await client.query(`
        DELETE FROM stock_movements
        WHERE production_lot_id IN (SELECT id FROM example_lot_ids)
      `);
      await client.query("ALTER TABLE stock_movements ENABLE TRIGGER stock_movements_before_write");
      await client.query("ALTER TABLE sku_cost_history DISABLE TRIGGER sku_cost_history_append_only");
      const lotCosts = await client.query(`
        DELETE FROM sku_cost_history
        WHERE production_lot_id IN (SELECT id FROM example_lot_ids)
      `);
      await client.query("ALTER TABLE sku_cost_history ENABLE TRIGGER sku_cost_history_append_only");
      await client.query("ALTER TABLE expenses DISABLE TRIGGER expenses_guard");
      await client.query("ALTER TABLE expenses DISABLE TRIGGER expenses_production_lot");
      await client.query(`
        UPDATE expenses SET production_lot_id = NULL
        WHERE production_lot_id IN (SELECT id FROM example_lot_ids)
      `);
      await client.query("ALTER TABLE expenses ENABLE TRIGGER expenses_production_lot");
      await client.query("ALTER TABLE expenses ENABLE TRIGGER expenses_guard");
      await client.query("ALTER TABLE production_lots DISABLE TRIGGER production_lots_reject_delete");
      await client.query("ALTER TABLE production_lots DISABLE TRIGGER production_lots_write_guard");
      await client.query("ALTER TABLE fabric_purchases DISABLE TRIGGER fabric_purchases_reject_delete");
      await client.query("ALTER TABLE fabric_purchases DISABLE TRIGGER fabric_purchases_write_guard");
      await client.query("ALTER TABLE lot_fabric_issues DISABLE TRIGGER lot_fabric_issues_reject_delete");
      await client.query("ALTER TABLE lot_fabric_issues DISABLE TRIGGER lot_fabric_issues_write_guard");
      await client.query("ALTER TABLE lot_stages DISABLE TRIGGER lot_stages_reject_delete");
      await client.query("ALTER TABLE lot_stages DISABLE TRIGGER lot_stages_write_guard");
      await client.query("ALTER TABLE lot_packing_batches DISABLE TRIGGER lot_packing_batches_reject_delete");
      await client.query("ALTER TABLE lot_packing_batches DISABLE TRIGGER lot_packing_batches_write_guard");
      await client.query("ALTER TABLE lot_packing_lines DISABLE TRIGGER lot_packing_lines_guard");
      await client.query("ALTER TABLE lot_charges DISABLE TRIGGER lot_charges_reject_delete");
      await client.query("ALTER TABLE lot_charges DISABLE TRIGGER lot_charges_write_guard");
      await client.query("ALTER TABLE supplier_payments DISABLE TRIGGER supplier_payments_reject_delete");
      await client.query("ALTER TABLE supplier_payments DISABLE TRIGGER supplier_payments_write_guard");
      await client.query("ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only");
      const packingLines = await client.query(`
        DELETE FROM lot_packing_lines
        WHERE batch_id IN (SELECT id FROM example_batch_ids)
      `);
      const packingBatches = await client.query(`
        DELETE FROM lot_packing_batches
        WHERE id IN (SELECT id FROM example_batch_ids)
      `);
      const lotCharges = await client.query(`
        DELETE FROM lot_charges WHERE id IN (SELECT id FROM example_charge_ids)
      `);
      const supplierPayments = await client.query(`
        DELETE FROM supplier_payments WHERE id IN (SELECT id FROM example_supplier_payment_ids)
      `);
      await client.query(`
        UPDATE lot_stages SET vendor_party_id = NULL
        WHERE vendor_party_id IN (SELECT id FROM example_party_ids)
          AND lot_id NOT IN (SELECT id FROM example_lot_ids)
      `);
      const lotStages = await client.query(`
        DELETE FROM lot_stages WHERE lot_id IN (SELECT id FROM example_lot_ids)
      `);
      const fabricIssues = await client.query(`
        DELETE FROM lot_fabric_issues
        WHERE lot_id IN (SELECT id FROM example_lot_ids)
           OR fabric_purchase_id IN (SELECT id FROM example_fabric_ids)
      `);
      const fabricPurchases = await client.query(`
        DELETE FROM fabric_purchases WHERE id IN (SELECT id FROM example_fabric_ids)
      `);
      const productionLots = await client.query(`
        DELETE FROM production_lots WHERE id IN (SELECT id FROM example_lot_ids)
      `);
      const productionAudit = await client.query(`
        DELETE FROM audit_log
        WHERE (table_name = 'production_lots' AND row_id IN (SELECT id FROM example_lot_ids))
           OR (table_name = 'fabric_purchases' AND row_id IN (SELECT id FROM example_fabric_ids))
           OR (table_name = 'lot_fabric_issues' AND row_id IN (SELECT id FROM example_issue_ids))
           OR (table_name = 'lot_stages' AND row_id IN (SELECT id FROM example_stage_ids))
           OR (table_name = 'lot_charges' AND row_id IN (SELECT id FROM example_charge_ids))
           OR (table_name = 'supplier_payments' AND row_id IN (SELECT id FROM example_supplier_payment_ids))
           OR (table_name = 'lot_packing_batches' AND row_id IN (SELECT id FROM example_batch_ids))
           OR (table_name = 'lot_packing_lines' AND row_id IN (SELECT id FROM example_packing_line_ids))
      `);
      await client.query("ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only");
      await client.query("ALTER TABLE supplier_payments ENABLE TRIGGER supplier_payments_write_guard");
      await client.query("ALTER TABLE supplier_payments ENABLE TRIGGER supplier_payments_reject_delete");
      await client.query("ALTER TABLE lot_charges ENABLE TRIGGER lot_charges_write_guard");
      await client.query("ALTER TABLE lot_charges ENABLE TRIGGER lot_charges_reject_delete");
      await client.query("ALTER TABLE lot_packing_lines ENABLE TRIGGER lot_packing_lines_guard");
      await client.query("ALTER TABLE lot_packing_batches ENABLE TRIGGER lot_packing_batches_write_guard");
      await client.query("ALTER TABLE lot_packing_batches ENABLE TRIGGER lot_packing_batches_reject_delete");
      await client.query("ALTER TABLE lot_stages ENABLE TRIGGER lot_stages_write_guard");
      await client.query("ALTER TABLE lot_stages ENABLE TRIGGER lot_stages_reject_delete");
      await client.query("ALTER TABLE lot_fabric_issues ENABLE TRIGGER lot_fabric_issues_write_guard");
      await client.query("ALTER TABLE lot_fabric_issues ENABLE TRIGGER lot_fabric_issues_reject_delete");
      await client.query("ALTER TABLE fabric_purchases ENABLE TRIGGER fabric_purchases_write_guard");
      await client.query("ALTER TABLE fabric_purchases ENABLE TRIGGER fabric_purchases_reject_delete");
      await client.query("ALTER TABLE production_lots ENABLE TRIGGER production_lots_write_guard");
      await client.query("ALTER TABLE production_lots ENABLE TRIGGER production_lots_reject_delete");
      await client.query("ALTER TABLE stock_movements DISABLE TRIGGER stock_movements_before_write");
      const partyMovements = await client.query(`
        DELETE FROM stock_movements
        WHERE party_bill_line_id IN (
          SELECT id FROM party_bill_lines WHERE bill_id IN (SELECT id FROM example_party_bill_ids)
        )
      `);
      await client.query("ALTER TABLE stock_movements ENABLE TRIGGER stock_movements_before_write");
      await client.query("ALTER TABLE expenses DISABLE TRIGGER expenses_guard");
      await client.query("ALTER TABLE expenses DISABLE TRIGGER expenses_vendor_party");
      await client.query(`
        UPDATE expenses SET vendor_id = NULL
        WHERE vendor_id IN (SELECT id FROM example_party_ids)
      `);
      await client.query("ALTER TABLE expenses ENABLE TRIGGER expenses_vendor_party");
      await client.query("ALTER TABLE expenses ENABLE TRIGGER expenses_guard");
      await client.query("ALTER TABLE party_bill_lines DISABLE TRIGGER party_bill_lines_guard");
      await client.query("ALTER TABLE party_bill_lines DISABLE TRIGGER party_bill_lines_reject_delete");
      await client.query("ALTER TABLE party_bills DISABLE TRIGGER party_bills_guard");
      await client.query("ALTER TABLE party_bills DISABLE TRIGGER party_bills_reject_delete");
      await client.query("ALTER TABLE parties DISABLE TRIGGER parties_guard");
      await client.query("ALTER TABLE parties DISABLE TRIGGER parties_reject_delete");
      await client.query("ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only");
      const partyPayments = await client.query(`
        DELETE FROM party_bill_payments
        WHERE bill_id IN (SELECT id FROM example_party_bill_ids)
      `);
      const partyLines = await client.query(`
        DELETE FROM party_bill_lines
        WHERE bill_id IN (SELECT id FROM example_party_bill_ids)
      `);
      await client.query(`
        UPDATE party_bills
        SET original_bill_id = NULL,
            possible_duplicate_of_id = NULL,
            review_status = 'none'
        WHERE id IN (SELECT id FROM example_party_bill_ids)
           OR original_bill_id IN (SELECT id FROM example_party_bill_ids)
           OR possible_duplicate_of_id IN (SELECT id FROM example_party_bill_ids)
      `);
      const partyAudit = await client.query(`
        DELETE FROM audit_log
        WHERE (table_name = 'party_bills' AND row_id IN (SELECT id FROM example_party_bill_ids))
           OR (table_name = 'parties' AND row_id IN (SELECT id FROM example_party_ids))
      `);
      const partyBills = await client.query(`
        DELETE FROM party_bills WHERE id IN (SELECT id FROM example_party_bill_ids)
      `);
      const partiesRemoved = await client.query(`
        DELETE FROM parties WHERE id IN (SELECT id FROM example_party_ids)
      `);
      await client.query("ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only");
      await client.query("ALTER TABLE parties ENABLE TRIGGER parties_reject_delete");
      await client.query("ALTER TABLE parties ENABLE TRIGGER parties_guard");
      await client.query("ALTER TABLE party_bills ENABLE TRIGGER party_bills_reject_delete");
      await client.query("ALTER TABLE party_bills ENABLE TRIGGER party_bills_guard");
      await client.query("ALTER TABLE party_bill_lines ENABLE TRIGGER party_bill_lines_reject_delete");
      await client.query("ALTER TABLE party_bill_lines ENABLE TRIGGER party_bill_lines_guard");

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
      const shopifyVariants = await client.query(`
        DELETE FROM shopify_variant_reviews
        WHERE coalesce(product_title, '') LIKE 'EXAMPLE:%'
           OR coalesce(variant_title, '') LIKE 'EXAMPLE:%'
           OR coalesce(sku_text, '') LIKE 'EXAMPLE:%'
           OR resolved_sku_id IN (SELECT id FROM skus WHERE notes LIKE 'EXAMPLE:%')
      `);
      const skus = await client.query(`DELETE FROM skus WHERE notes LIKE 'EXAMPLE:%'`);
      const products = await client.query(`DELETE FROM products WHERE notes LIKE 'EXAMPLE:%'`);

      await client.query("SELECT set_config('selection.allow_empty_roles', '1', true)");
      await client.query("ALTER TABLE user_roles DISABLE TRIGGER user_roles_reject_last_delete");
      await client.query("ALTER TABLE user_roles DISABLE TRIGGER user_roles_sync_primary");
      await client.query("ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only");
      const staffAudit = await client.query(`
        DELETE FROM audit_log
        WHERE changed_by IN (SELECT id FROM users WHERE coalesce(notes, '') LIKE 'EXAMPLE: synthetic staff%')
           OR (table_name = 'users' AND row_id IN (SELECT id FROM users WHERE coalesce(notes, '') LIKE 'EXAMPLE: synthetic staff%'))
      `);
      await client.query("ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only");
      const sessions = await client.query(`
        DELETE FROM sessions
        WHERE user_id IN (SELECT id FROM users WHERE coalesce(notes, '') LIKE 'EXAMPLE: synthetic staff%')
      `);
      const attempts = await client.query(`
        DELETE FROM login_attempts
        WHERE identifier IN (
          SELECT username FROM users WHERE coalesce(notes, '') LIKE 'EXAMPLE: synthetic staff%'
          UNION
          SELECT phone FROM users
          WHERE coalesce(notes, '') LIKE 'EXAMPLE: synthetic staff%' AND phone IS NOT NULL
        )
      `);
      await client.query(`
        DELETE FROM user_roles
        WHERE user_id IN (SELECT id FROM users WHERE coalesce(notes, '') LIKE 'EXAMPLE: synthetic staff%')
      `);
      const staff = await client.query(`
        DELETE FROM users WHERE coalesce(notes, '') LIKE 'EXAMPLE: synthetic staff%'
      `);
      await client.query("ALTER TABLE user_roles ENABLE TRIGGER user_roles_reject_last_delete");
      await client.query("ALTER TABLE user_roles ENABLE TRIGGER user_roles_sync_primary");

      await client.query("COMMIT");
      console.log(
        `removed example rows: ${shopifyWebhooks.rowCount ?? 0} shopify webhooks, ${shopifyRuns.rowCount ?? 0} shopify polls, ${shopifyProductRuns.rowCount ?? 0} shopify product polls, ${shopifyVariants.rowCount ?? 0} shopify variant reviews, ${shopifyCancels.rowCount ?? 0} shopify cancel reviews, ${productionLots.rowCount ?? 0} lots, ${fabricPurchases.rowCount ?? 0} fabric purchases, ${fabricIssues.rowCount ?? 0} fabric issues, ${lotStages.rowCount ?? 0} stages, ${lotCharges.rowCount ?? 0} lot charges, ${supplierPayments.rowCount ?? 0} supplier payments, ${packingBatches.rowCount ?? 0} packing batches, ${packingLines.rowCount ?? 0} packing lines, ${lotMovements.rowCount ?? 0} lot stock rows, ${lotCosts.rowCount ?? 0} lot cost rows, ${productionAudit.rowCount ?? 0} production audit rows, ${partiesRemoved.rowCount ?? 0} parties, ${partyBills.rowCount ?? 0} party bills, ${partyLines.rowCount ?? 0} party lines, ${partyPayments.rowCount ?? 0} party payments, ${partyMovements.rowCount ?? 0} party stock rows, ${partyAudit.rowCount ?? 0} party audit rows, ${orders.rowCount ?? 0} orders, ${lines.rowCount ?? 0} lines, ${history.rowCount ?? 0} status rows, ${customers.rowCount ?? 0} customers, ${shipments.rowCount ?? 0} shipments, ${shipmentOrders.rowCount ?? 0} shipment links, ${trackingEvents.rowCount ?? 0} tracking events, ${apiCalls.rowCount ?? 0} booking calls, ${statusReviews.rowCount ?? 0} unknown statuses, ${trackingRuns.rowCount ?? 0} tracking runs, ${trackingAccounts.rowCount ?? 0} tracking account rows, ${loadsheets.rowCount ?? 0} loadsheets, ${cnReview.rowCount ?? 0} CN review rows, ${returnReceipts.rowCount ?? 0} return receipts, ${returnLines.rowCount ?? 0} return lines, ${returnScans.rowCount ?? 0} return scans, ${notFound.rowCount ?? 0} not-found rows, ${returnBatches.rowCount ?? 0} return batches, ${expensesRemoved.rowCount ?? 0} expenses, ${expenseAttachments.rowCount ?? 0} expense receipts, ${metaSpend.rowCount ?? 0} meta spend rows, ${templates.rowCount ?? 0} recurring templates, ${(expenseAudit.rowCount ?? 0) + (templateAudit.rowCount ?? 0)} expense audit rows, ${settlements.rowCount ?? 0} settlements, ${settlementLines.rowCount ?? 0} settlement lines, ${unmatchedSettlements.rowCount ?? 0} unmatched settlement rows, ${adjustments.rowCount ?? 0} settlement adjustments, ${settlementFiles.rowCount ?? 0} settlement files, ${bankLinks.rowCount ?? 0} bank links, ${bankReceipts.rowCount ?? 0} bank receipts, ${movements.rowCount ?? 0} stock movements, ${countSessions.rowCount ?? 0} count sessions, ${countLines.rowCount ?? 0} count lines, ${openingReview.rowCount ?? 0} opening-review rows, ${importRuns.rowCount ?? 0} import runs, ${importReviews.rowCount ?? 0} import review rows, ${importLinks.rowCount ?? 0} import links, ${products.rowCount ?? 0} products, ${skus.rowCount ?? 0} SKUs, ${costs.rowCount ?? 0} cost rows, ${aliases.rowCount ?? 0} aliases, ${reviews.rowCount ?? 0} review rows, ${staff.rowCount ?? 0} example staff, ${sessions.rowCount ?? 0} sessions, ${attempts.rowCount ?? 0} login attempts, ${staffAudit.rowCount ?? 0} staff audit rows`,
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
