import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  costTypeLabel,
  parseLotFilters,
  productionError,
  productionPath,
  stageLabel,
  unitLabel,
} from "../src/lib/production-format";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("production formatting", () => {
  it("labels stages and keeps lot filters on the production paths", () => {
    assert.equal(stageLabel("printing"), "Printing");
    assert.equal(stageLabel(null), "No stage in progress");
    assert.equal(costTypeLabel("dhobi"), "Dhobi");
    assert.equal(unitLabel("meters"), "m");
    assert.deepEqual(parseLotFilters({ late: "1", cost: "0", q: " L-1 " }), {
      q: "L-1",
      late: true,
      cost: false,
      wastage: false,
    });
    assert.equal(productionPath("/production/12/packing", "/production"), "/production/12/packing");
    assert.equal(productionPath("https://example.test", "/production"), "/production");
    const err = Object.assign(new Error("meters issued cannot exceed the meters bought"), { code: "55000" });
    assert.equal(productionError(err), "meters issued cannot exceed the meters bought");
    assert.equal(productionError(new Error("nope")), "Could not save. Check the form and try again.");
  });
});

describe("production lots", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-production-test" });

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  async function userId(email: string): Promise<string> {
    const found = await client.query<{ id: string }>(`SELECT id::text AS id FROM users WHERE email = $1`, [email]);
    const id = found.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function expectDbError(sql: string, params: unknown[], pattern: RegExp): Promise<void> {
    await client.query("SAVEPOINT expect_error");
    let failed = false;
    try {
      await client.query(sql, params);
    } catch (error) {
      failed = true;
      assert.ok(error instanceof Error);
      assert.match(error.message, pattern);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT expect_error");
    }
    assert.equal(failed, true);
  }

  it("puts approved fabric and charges on the supplier and keeps stock off the stage chain", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const manager = await userId("manager.placeholder@selection.pk");
    const owner = await userId("owner.placeholder@selection.pk");
    const warehouse = await userId("dispatch.placeholder@selection.pk");
    const cash = await client.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE code = 'CASH'`);
    const ak = await client.query<{ id: string }>(`SELECT id::text AS id FROM stock_locations WHERE code = 'AK-PRINT'`);
    const wh = await client.query<{ id: string }>(`SELECT id::text AS id FROM stock_locations WHERE code = 'WH'`);

    const supplier = await client.query<{ id: string }>(
      `SELECT save_party(NULL, 'P-T-001', 'Test Mill', NULL, NULL, NULL, NULL, false, true, NULL, NULL, 0, NULL, NULL, true, $1)::text AS id`,
      [accountant],
    );
    const supplierId = supplier.rows[0]?.id;
    assert.ok(supplierId);

    await expectDbError(
      `SELECT save_fabric_purchase(NULL, CURRENT_DATE, $1::bigint, 'Wool', NULL, 10, 20, NULL, NULL, false, $2::bigint)`,
      [supplierId, warehouse],
      /only an accountant/,
    );

    const draft = await client.query<{ id: string }>(
      `SELECT save_fabric_purchase(NULL, CURRENT_DATE, $1::bigint, 'Wool', NULL, 100, 50, NULL, NULL, false, $2::bigint)::text AS id`,
      [supplierId, accountant],
    );
    const draftId = draft.rows[0]?.id;
    assert.ok(draftId);
    const before = await client.query<{ balance: string }>(
      `SELECT balance::text AS balance FROM party_balances WHERE party_id = $1`,
      [supplierId],
    );
    assert.equal(Number(before.rows[0]?.balance), 0);

    const lot = await client.query<{ id: string }>(
      `SELECT save_production_lot(NULL, 'Test print', NULL, 'Wool', 40, NULL, $1, 'L-T-001')::text AS id`,
      [manager],
    );
    const lotId = lot.rows[0]?.id;
    assert.ok(lotId);
    await expectDbError(
      `SELECT issue_lot_fabric($1::bigint, $2::bigint, 10, CURRENT_DATE, $3::bigint)`,
      [lotId, draftId, manager],
      /approved purchase/,
    );

    await client.query(`SELECT production_decide('fabric_purchase', $1::bigint, 'submit', NULL, $2::bigint)`, [
      draftId,
      accountant,
    ]);
    await expectDbError(
      `SELECT production_decide('fabric_purchase', $1::bigint, 'approve', NULL, $2::bigint)`,
      [draftId, accountant],
      /only an owner or a manager/,
    );
    await client.query(`SELECT production_decide('fabric_purchase', $1::bigint, 'approve', NULL, $2::bigint)`, [
      draftId,
      owner,
    ]);

    await expectDbError(
      `SELECT issue_lot_fabric($1::bigint, $2::bigint, 101, CURRENT_DATE, $3::bigint)`,
      [lotId, draftId, manager],
      /meters issued cannot exceed/,
    );
    await client.query(`SELECT issue_lot_fabric($1::bigint, $2::bigint, 40, CURRENT_DATE, $3::bigint)`, [
      lotId,
      draftId,
      manager,
    ]);
    await client.query(`SELECT issue_lot_fabric($1::bigint, $2::bigint, 100, CURRENT_DATE, $3::bigint)`, [
      lotId,
      draftId,
      manager,
    ]);
    const left = await client.query<{ meters_left: string }>(
      `SELECT meters_left::text AS meters_left FROM fabric_purchase_balance WHERE fabric_purchase_id = $1`,
      [draftId],
    );
    assert.equal(Number(left.rows[0]?.meters_left), 0);
    await expectDbError(
      `SELECT production_decide('fabric_purchase', $1::bigint, 'void', 'no', $2::bigint)`,
      [draftId, owner],
      /already issued/,
    );

    await client.query(
      `SELECT save_lot_stage(
         $1::bigint, 'dhobi'::lot_stage, 1::smallint, $2::bigint, NULL::bigint, 'pcs'::lot_qty_unit, 10::numeric, CURRENT_DATE, 'pcs'::lot_qty_unit, NULL::numeric, NULL::date, false, NULL, $3::bigint
       )`,
      [lotId, supplierId, manager],
    );
    await client.query(
      `SELECT save_lot_stage(
         $1::bigint, 'printing'::lot_stage, 1::smallint, $2::bigint, $3::bigint, 'meters'::lot_qty_unit, 100::numeric, CURRENT_DATE - 20,
         'meters'::lot_qty_unit, NULL::numeric, NULL::date, false, NULL, $4::bigint
       )`,
      [lotId, supplierId, ak.rows[0]?.id, manager],
    );
    const late = await client.query(`SELECT 1 FROM lot_stages_late WHERE lot_id = $1 AND current_stage = 'printing'`, [
      lotId,
    ]);
    assert.equal(late.rowCount, 1);
    const moves = await client.query(`SELECT 1 FROM stock_movements WHERE production_lot_id = $1`, [lotId]);
    assert.equal(moves.rowCount, 0);

    await expectDbError(
      `SELECT save_lot_stage(
         $1::bigint, 'cutting'::lot_stage, 1::smallint, NULL::bigint, $2::bigint, 'meters'::lot_qty_unit, 1::numeric, CURRENT_DATE, 'pcs'::lot_qty_unit, NULL::numeric, NULL::date, false, NULL, $3::bigint
       )`,
      [lotId, wh.rows[0]?.id, manager],
      /non-sellable/,
    );

    const charge = await client.query<{ id: string }>(
      `SELECT save_lot_charge(
         NULL, $1::bigint, NULL::bigint, 'printing'::lot_cost_type, $2::bigint, CURRENT_DATE, NULL::numeric, NULL::numeric, 200, 'INV-T-1', NULL, true, $3::bigint
       )::text AS id`,
      [lotId, supplierId, accountant],
    );
    await client.query(`SELECT production_decide('lot_charge', $1::bigint, 'approve', NULL, $2::bigint)`, [
      charge.rows[0]?.id,
      owner,
    ]);
    await expectDbError(
      `SELECT save_lot_charge(
         NULL, $1::bigint, NULL::bigint, 'printing'::lot_cost_type, $2::bigint, CURRENT_DATE, NULL::numeric, NULL::numeric, 10, 'INV-T-1', NULL, false, $3::bigint
       )`,
      [lotId, supplierId, accountant],
      /invoice is already stored/,
    );
    await expectDbError(
      `SELECT save_lot_charge(
         NULL, $1::bigint, NULL::bigint, 'fabric'::lot_cost_type, $2::bigint, CURRENT_DATE, NULL::numeric, NULL::numeric, 10, NULL, NULL, false, $3::bigint
       )`,
      [lotId, supplierId, accountant],
      /fabric cost comes from/,
    );

    const printingExpense = await client.query<{ id: string }>(
      `SELECT save_expense(CURRENT_DATE, 'PRINTING_EXTRA', 200, 'CASH', NULL, 'Mill', NULL, NULL, $1::bigint, NULL, true, $2)::text AS id`,
      [lotId, accountant],
    );
    const otherExpense = await client.query<{ id: string }>(
      `SELECT save_expense(CURRENT_DATE, 'PRODUCTION_EXTRA', 15, 'CASH', NULL, 'Mill', NULL, NULL, $1::bigint, NULL, true, $2)::text AS id`,
      [lotId, accountant],
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [printingExpense.rows[0]?.id, owner]);
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [otherExpense.rows[0]?.id, owner]);

    const costs = await client.query<{ cost_type: string; amount: string }>(
      `SELECT cost_type::text AS cost_type, amount::text AS amount FROM lot_cost_lines WHERE lot_id = $1 ORDER BY line_ref`,
      [lotId],
    );
    assert.ok(costs.rows.some((row) => row.cost_type === "fabric" && Number(row.amount) === 5000));
    assert.ok(costs.rows.some((row) => row.cost_type === "printing" && Number(row.amount) === 200));
    assert.ok(costs.rows.filter((row) => row.cost_type === "printing").length >= 2);
    assert.ok(costs.rows.some((row) => row.cost_type === "other" && Number(row.amount) === 15));

    const summary = await client.query<{ total_cost: string }>(
      `SELECT total_cost::text AS total_cost FROM lot_cost_summary WHERE lot_id = $1`,
      [lotId],
    );
    assert.equal(Number(summary.rows[0]?.total_cost), 5415);

    const doubled = await client.query(`SELECT 1 FROM lot_cost_possible_double WHERE lot_id = $1`, [lotId]);
    assert.equal(doubled.rowCount, 1);

    const payment = await client.query<{ id: string }>(
      `SELECT save_supplier_payment(
         NULL, $1::bigint, CURRENT_DATE, 300, $2::bigint, NULL, $3::bigint, NULL, true, $4::bigint
       )::text AS id`,
      [supplierId, cash.rows[0]?.id, lotId, accountant],
    );
    await client.query(`SELECT production_decide('supplier_payment', $1::bigint, 'approve', NULL, $2::bigint)`, [
      payment.rows[0]?.id,
      owner,
    ]);
    const balance = await client.query<{ balance: string }>(
      `SELECT balance::text AS balance FROM party_balances WHERE party_id = $1`,
      [supplierId],
    );
    assert.equal(Number(balance.rows[0]?.balance), -4900);
    const owed = await client.query<{ we_owe: string }>(
      `SELECT we_owe::text AS we_owe FROM supplier_payables WHERE party_id = $1`,
      [supplierId],
    );
    assert.equal(Number(owed.rows[0]?.we_owe), 4900);

    await expectDbError(
      `SELECT save_expense(CURRENT_DATE, 'PRINTING_EXTRA', 10, 'CASH', NULL, 'Mill', NULL, NULL, 999999, NULL, true, $1)`,
      [accountant],
      /that production lot does not exist/,
    );
    await client.query(`SELECT set_production_lot_status($1::bigint, 'cancelled'::lot_status, 'stop', $2::bigint)`, [
      lotId,
      manager,
    ]);
    await expectDbError(
      `SELECT save_expense(CURRENT_DATE, 'PRINTING_EXTRA', 10, 'CASH', NULL, 'Mill', NULL, NULL, $1::bigint, NULL, true, $2)`,
      [lotId, accountant],
      /cancelled/,
    );
  });

  it("stocks the warehouse only after packing is done and keeps typed cost off the SKU until the owner approves", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const manager = await userId("manager.placeholder@selection.pk");
    const owner = await userId("owner.placeholder@selection.pk");
    const wh = await client.query<{ id: string }>(`SELECT id::text AS id FROM stock_locations WHERE code = 'WH'`);
    const whId = wh.rows[0]?.id;
    assert.ok(whId);

    const product = await client.query<{ id: string }>(
      `INSERT INTO products (product_code, design_code, name) VALUES ('SEL-9199A', 'SEL-9199', 'test pack') RETURNING id::text AS id`,
    );
    const sku = await client.query<{ id: string }>(
      `INSERT INTO skus (product_id, sku_code) VALUES ($1::bigint, 'SEL-9199A') RETURNING id::text AS id`,
      [product.rows[0]?.id],
    );
    const skuId = sku.rows[0]?.id;
    assert.ok(skuId);

    const lot = await client.query<{ id: string }>(
      `SELECT save_production_lot(NULL, 'Pack test', NULL, NULL, 10, NULL, $1, 'L-T-002')::text AS id`,
      [manager],
    );
    const lotId = lot.rows[0]?.id;
    assert.ok(lotId);
    const batch = await client.query<{ id: string }>(
      `SELECT save_packing_batch(NULL::bigint, $1::bigint, 1::smallint, CURRENT_DATE, false, NULL, $2::bigint)::text AS id`,
      [lotId, manager],
    );
    const batchId = batch.rows[0]?.id;
    assert.ok(batchId);
    const line = await client.query<{ id: string }>(
      `SELECT add_packing_line($1::bigint, $2::bigint, 2, $3::bigint)::text AS id`,
      [batchId, skuId, manager],
    );
    const lineId = line.rows[0]?.id;
    assert.ok(lineId);

    await expectDbError(`SELECT stock_packing_batch($1::bigint, $2::bigint)`, [batchId, manager], /packing stage is done/);
    await expectDbError(
      `SELECT stock_packing_batch($1::bigint, $2::bigint)`,
      [batchId, accountant],
      /only a manager or the owner/,
    );
    await client.query(`SELECT complete_packing_stage($1::bigint, $2::bigint)`, [batchId, manager]);
    await client.query(`SELECT set_packing_line_cost($1::bigint, 100, true, $2::bigint)`, [lineId, accountant]);
    await expectDbError(
      `SELECT approve_packing_line_cost($1::bigint, $2::bigint)`,
      [lineId, owner],
      /stock the batch/,
    );

    await client.query(`SELECT stock_packing_batch($1::bigint, $2::bigint)`, [batchId, manager]);
    await client.query(`SELECT stock_packing_batch($1::bigint, $2::bigint)`, [batchId, manager]);
    const posted = await client.query<{ n: number; qty: number }>(
      `SELECT count(*)::int AS n, coalesce(sum(qty), 0)::int AS qty
       FROM stock_movements
       WHERE production_lot_id = $1 AND location_id = $2 AND movement_type = 'production_lot_receipt'`,
      [lotId, whId],
    );
    assert.equal(posted.rows[0]?.n, 1);
    assert.equal(posted.rows[0]?.qty, 2);
    const key = await client.query<{ source_key: string }>(
      `SELECT source_key FROM stock_movements WHERE production_lot_id = $1`,
      [lotId],
    );
    assert.equal(key.rows[0]?.source_key, `lot:${lotId}:b1:${skuId}`);

    const waiting = await client.query<{ lines_awaiting_approval: string }>(
      `SELECT lines_awaiting_approval::text AS lines_awaiting_approval FROM lot_cost_vs_typed_sku_cost WHERE lot_id = $1`,
      [lotId],
    );
    assert.equal(waiting.rows[0]?.lines_awaiting_approval, "1");
    await expectDbError(
      `SELECT approve_packing_line_cost($1::bigint, $2::bigint)`,
      [lineId, manager],
      /only the owner can approve a typed SKU cost/,
    );
    await client.query(`SELECT approve_packing_line_cost($1::bigint, $2::bigint)`, [lineId, owner]);
    const history = await client.query<{ source: string; unit_cost: string }>(
      `SELECT source, unit_cost::text AS unit_cost
       FROM sku_cost_history
       WHERE sku_id = $1 AND source = 'production_lot'`,
      [skuId],
    );
    assert.equal(Number(history.rows[0]?.unit_cost), 100);
    const compared = await client.query<{ difference: string }>(
      `SELECT difference::text AS difference FROM lot_cost_vs_typed_sku_cost WHERE lot_id = $1`,
      [lotId],
    );
    assert.equal(Number(compared.rows[0]?.difference), -200);

    const wastage = await client.query<{ wastage_pct: string }>(
      `SELECT wastage_pct::text AS wastage_pct FROM lot_wastage WHERE lot_id = $1`,
      [lotId],
    );
    assert.equal(Number(wastage.rows[0]?.wastage_pct), 80);

    const historyLot = await client.query<{ id: string }>(
      `SELECT save_production_lot(NULL, 'History pack', NULL, NULL, NULL, NULL, $1, 'L-T-003')::text AS id`,
      [manager],
    );
    const historyBatch = await client.query<{ id: string }>(
      `SELECT save_packing_batch(NULL::bigint, $1::bigint, 1::smallint, CURRENT_DATE, true, NULL, $2::bigint)::text AS id`,
      [historyLot.rows[0]?.id, manager],
    );
    await client.query(`SELECT add_packing_line($1::bigint, $2::bigint, 3, $3::bigint)`, [
      historyBatch.rows[0]?.id,
      skuId,
      manager,
    ]);
    await client.query(`SELECT complete_packing_stage($1::bigint, $2::bigint)`, [historyBatch.rows[0]?.id, manager]);
    await client.query(`SELECT stock_packing_batch($1::bigint, $2::bigint)`, [historyBatch.rows[0]?.id, manager]);
    const historyMoves = await client.query(
      `SELECT 1 FROM stock_movements WHERE production_lot_id = $1`,
      [historyLot.rows[0]?.id],
    );
    assert.equal(historyMoves.rowCount, 0);
    const historyStatus = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM lot_packing_batches WHERE id = $1`,
      [historyBatch.rows[0]?.id],
    );
    assert.equal(historyStatus.rows[0]?.status, "stocked");

    await client.query(
      `SELECT post_stock_movement(
         $1::bigint, $2::bigint, 'sale_dispatch', -2, 'manual', 'pack-test-out', p_actor => $3::bigint
       )`,
      [skuId, whId, manager],
    );
    await expectDbError(
      `SELECT void_packing_batch($1::bigint, 'undo', false, NULL, $2::bigint)`,
      [batchId, manager],
      /stock would go below 0/,
    );
    await client.query(
      `SELECT void_packing_batch($1::bigint, 'undo', true, 'counted short', $2::bigint)`,
      [batchId, manager],
    );
    const onHand = await client.query<{ qty: number }>(
      `SELECT coalesce(sum(qty), 0)::int AS qty
       FROM stock_movements
       WHERE sku_id = $1 AND location_id = $2
         AND (approval_status IS NULL OR approval_status = 'approved')`,
      [skuId, whId],
    );
    assert.equal(onHand.rows[0]?.qty, -2);

    await expectDbError(`DELETE FROM production_lots WHERE id = $1`, [lotId], /stays in the database/);
  });
});
