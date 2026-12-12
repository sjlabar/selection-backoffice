import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  REVENUE_BASIS,
  formatPktMonth,
  monthBounds,
  parsePnlMonth,
  pnlToCsv,
  shiftMonth,
  zeroPnl,
} from "../src/lib/pnl-format";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("profit and loss formatting", () => {
  it("parses a month, steps across the year, and writes the revenue basis into the CSV", () => {
    assert.equal(parsePnlMonth("2026-10", new Date("2026-12-12T00:00:00Z")), "2026-10");
    assert.equal(parsePnlMonth("2026-13", new Date("2026-12-12T10:00:00Z")), "2026-12");
    assert.equal(parsePnlMonth("October", new Date("2026-01-01T00:00:00Z")), "2026-01");
    assert.equal(shiftMonth("2026-01", -1), "2025-12");
    assert.equal(shiftMonth("2026-12", 1), "2027-01");
    assert.deepEqual(monthBounds("2026-10"), { from: "2026-10-01", to: "2026-10-31" });
    assert.equal(formatPktMonth("2026-10"), "Oct 2026");

    const current = zeroPnl("2026-10");
    current.net_profit = "10330.00";
    current.retail_shopify = "16500.00";
    const previous = zeroPnl("2026-09");
    const csv = pnlToCsv(current, previous);
    assert.match(csv, new RegExp(REVENUE_BASIS.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(csv, /"Retail sales, Shopify",16500.00,0.00/);
    assert.match(csv, /Net profit,10330.00,0.00/);
    assert.match(csv, /Oct 2026,Sept 2026/);
  });
});

describe("profit and loss", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-pnl-test" });

  before(async () => {
    await client.connect();
    await client.query("BEGIN");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  async function userId(email: string): Promise<string> {
    const found = await client.query<{ id: string }>(`SELECT id::text AS id FROM users WHERE email = $1`, [email]);
    const id = found.rows[0]?.id;
    assert.ok(id, email);
    return id;
  }

  async function money(sql: string, params: unknown[] = []): Promise<string> {
    const result = await client.query<Record<string, string>>(sql, params);
    const row = result.rows[0];
    const raw = row ? Object.values(row)[0] : "0";
    return Number(raw ?? "0").toFixed(2);
  }

  it("uses the October example month without double counting", async () => {
    const row = await client.query<{
      retail_shopify: string;
      retail_whatsapp: string;
      retail_manual_other: string;
      wholesale_sales: string;
      retail_returns: string;
      wholesale_returns: string;
      cancelled_excluded: string;
      net_sales: string;
      cogs: string;
      gross_profit: string;
      courier_settlement: string;
      courier_non_cod: string;
      courier_charges: string;
      advertising: string;
      ads_tax_charges: string;
      staff: string;
      premises_utilities: string;
      production_extra: string;
      operating_expenses: string;
      production_lot_cost: string;
      transport: string;
      office_misc: string;
      net_profit: string;
    }>(
      `
      SELECT retail_shopify::text, retail_whatsapp::text, retail_manual_other::text,
             wholesale_sales::text, retail_returns::text, wholesale_returns::text,
             cancelled_excluded::text, net_sales::text, cogs::text, gross_profit::text,
             courier_settlement::text, courier_non_cod::text, courier_charges::text,
             advertising::text, ads_tax_charges::text, staff::text, premises_utilities::text,
             production_extra::text, operating_expenses::text, production_lot_cost::text,
             transport::text, office_misc::text, net_profit::text
      FROM pnl_month
      WHERE month = DATE '2026-10-01'
      `,
    );
    const pnl = row.rows[0];
    assert.ok(pnl);
    assert.equal(Number(pnl.retail_shopify).toFixed(2), "16500.00");
    assert.equal(Number(pnl.retail_whatsapp).toFixed(2), "3000.00");
    assert.equal(Number(pnl.retail_manual_other).toFixed(2), "3800.00");
    assert.equal(Number(pnl.wholesale_sales).toFixed(2), "6900.00");
    assert.equal(Number(pnl.retail_returns).toFixed(2), "1800.00");
    assert.equal(Number(pnl.wholesale_returns).toFixed(2), "2450.00");
    assert.equal(Number(pnl.cancelled_excluded).toFixed(2), "900.00");
    assert.equal(Number(pnl.net_sales).toFixed(2), "25950.00");
    assert.equal(Number(pnl.cogs).toFixed(2), "10800.00");
    assert.equal(Number(pnl.gross_profit).toFixed(2), "15150.00");
    assert.equal(Number(pnl.courier_settlement).toFixed(2), "830.00");
    assert.equal(Number(pnl.courier_non_cod).toFixed(2), "300.00");
    assert.equal(Number(pnl.courier_charges).toFixed(2), "1130.00");
    assert.equal(Number(pnl.advertising).toFixed(2), "1000.00");
    assert.equal(Number(pnl.ads_tax_charges).toFixed(2), "90.00");
    assert.equal(Number(pnl.staff).toFixed(2), "2000.00");
    assert.equal(Number(pnl.premises_utilities).toFixed(2), "450.00");
    assert.equal(Number(pnl.production_extra).toFixed(2), "150.00");
    assert.equal(Number(pnl.operating_expenses).toFixed(2), "3690.00");
    assert.equal(Number(pnl.production_lot_cost).toFixed(2), "400.00");
    assert.equal(Number(pnl.transport).toFixed(2), "0.00");
    assert.equal(Number(pnl.office_misc).toFixed(2), "0.00");
    assert.equal(Number(pnl.net_profit).toFixed(2), "10330.00");

    const gaps = await client.query<{ kind: string; amount: string | null; units: string | null }>(
      `
      SELECT kind, amount::text AS amount, units::text AS units
      FROM pnl_data_gaps
      WHERE month = DATE '2026-10-01'
      `,
    );
    const kinds = gaps.rows.map((gap) => gap.kind).sort();
    assert.deepEqual(kinds, [
      "delivered_not_settled",
      "no_sku_cost",
      "old_business_excluded",
      "unapproved_expense",
      "unapproved_expense",
      "wholesale_unconfirmed",
    ]);
    const unsettled = gaps.rows.find((gap) => gap.kind === "delivered_not_settled");
    assert.equal(Number(unsettled?.amount).toFixed(2), "2500.00");
    const missing = gaps.rows.find((gap) => gap.kind === "no_sku_cost");
    assert.equal(missing?.units, "1");
    const oldBusiness = gaps.rows.find((gap) => gap.kind === "old_business_excluded");
    assert.equal(Number(oldBusiness?.amount).toFixed(2), "5000.00");
    const waiting = gaps.rows
      .filter((gap) => gap.kind === "unapproved_expense")
      .reduce((sum, gap) => sum + Number(gap.amount), 0);
    assert.equal(waiting.toFixed(2), "290.00");
    const duplicate = gaps.rows.find((gap) => gap.kind === "wholesale_unconfirmed");
    assert.equal(Number(duplicate?.amount).toFixed(2), "800.00");

    const linked = await client.query<{ n: string }>(
      `
      SELECT count(*)::text AS n
      FROM pnl_courier_settlement_charges AS c
      JOIN courier_settlements AS s ON s.id = c.settlement_id
      WHERE s.statement_ref = 'EX-PNL-LEO-9010'
      `,
    );
    assert.equal(linked.rows[0]?.n, "0");
  });

  it("recognizes delivery in Asia/Karachi and does not count the same cost twice", async () => {
    await client.query("SET TIME ZONE 'UTC'");
    const accountant = await userId("accountant.placeholder@selection.pk");
    const owner = await userId("owner.placeholder@selection.pk");
    const dispatch = await userId("dispatch.placeholder@selection.pk");
    const customer = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM customers WHERE phone_norm = '03009001001'`,
    );
    const customerId = customer.rows[0]?.id;
    assert.ok(customerId);
    const sku = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = 'SEL-9002B-1'`);
    const skuId = sku.rows[0]?.id;
    assert.ok(skuId);
    const lot = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM production_lots WHERE lot_no = 'L-EX-001'`,
    );
    const lotId = lot.rows[0]?.id;
    assert.ok(lotId);
    const party = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM parties WHERE party_code = 'P-EX-001'`,
    );
    const partyId = party.rows[0]?.id;
    assert.ok(partyId);
    const cash = await client.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE code = 'CASH'`);
    const cashId = cash.rows[0]?.id;
    assert.ok(cashId);
    const wh = await client.query<{ id: string }>(`SELECT id::text AS id FROM stock_locations WHERE code = 'WH'`);
    const whId = wh.rows[0]?.id;
    assert.ok(whId);
    const known = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = 'SEL-9001A'`);
    const knownSku = known.rows[0]?.id;
    assert.ok(knownSku);
    const mnp = await client.query<{ courier_id: string; account_id: string }>(
      `
      SELECT c.id::text AS courier_id, a.id::text AS account_id
      FROM couriers AS c
      JOIN courier_accounts AS a ON a.courier_id = c.id
      WHERE c.code = 'mnp' AND a.account_no = '18A675'
      `,
    );
    const courierId = mnp.rows[0]?.courier_id;
    const accountId = mnp.rows[0]?.account_id;
    assert.ok(courierId && accountId);
    const noncod = await client.query<{ courier_id: string; account_id: string }>(
      `
      SELECT c.id::text AS courier_id, a.id::text AS account_id
      FROM couriers AS c
      JOIN courier_accounts AS a ON a.courier_id = c.id
      WHERE c.code = 'leopards' AND a.account_no = '7001'
      `,
    );
    const leoId = noncod.rows[0]?.courier_id;
    const leoAccount = noncod.rows[0]?.account_id;
    assert.ok(leoId && leoAccount);

    await client.query(
      `
      INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, production_lot_id, note)
      VALUES ($1::bigint, 200, DATE '2024-06-01', 'production_lot', $2::bigint, 'PNL test lot cost per piece')
      `,
      [skuId, lotId],
    );

    async function addOrder(input: {
      orderNo: string;
      channel: string;
      status: string;
      at: string;
      sale: string;
      mode?: string;
      advance?: string;
      old?: boolean;
      skuId?: string | null;
      qty?: number;
      cost?: string | null;
      raw?: string | null;
    }): Promise<string> {
      const inserted = await client.query<{ id: string }>(
        `
        INSERT INTO orders (
          order_no, channel, customer_id, order_date, status, sale_amount, advance_received,
          payment_mode, payment_status, notes, is_old_business
        ) VALUES (
          $1, $2::order_channel, $3::bigint, ($4::timestamptz AT TIME ZONE 'Asia/Karachi')::date,
          $5::order_status, $6, $7, $8::payment_mode,
          CASE WHEN $8 = 'bank_prepaid' THEN 'paid'::payment_status ELSE 'pending'::payment_status END,
          'PNL test', $9
        )
        RETURNING id::text AS id
        `,
        [
          input.orderNo,
          input.channel,
          customerId,
          input.at,
          input.status,
          input.sale,
          input.advance ?? "0",
          input.mode ?? "cod",
          input.old ?? false,
        ],
      );
      const id = inserted.rows[0]?.id;
      assert.ok(id);
      await client.query(
        `
        INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_at)
        VALUES ($1::bigint, NULL, $2::order_status, 'import', 'PNL test', $3::timestamptz)
        `,
        [id, input.status, input.at],
      );
      if (input.skuId !== undefined || input.raw) {
        await client.query(
          `
          INSERT INTO order_lines (order_id, line_no, sku_id, sku_text_raw, qty, unit_price, unit_cost_snapshot)
          VALUES ($1::bigint, 1, $2::bigint, $3, $4, $5, $6)
          `,
          [id, input.skuId ?? null, input.raw ?? null, input.qty ?? 1, input.sale, input.cost ?? null],
        );
      }
      return id;
    }

    const delivered = await addOrder({
      orderNo: "T-PNL-01",
      channel: "shopify",
      status: "delivered",
      at: "2024-06-10 10:00:00+05",
      sale: "1000",
      skuId,
      qty: 2,
      cost: "200",
    });
    await client.query(
      `
      INSERT INTO order_lines (order_id, line_no, sku_id, qty, unit_price, unit_cost_snapshot, removed_at)
      VALUES ($1::bigint, 2, $2::bigint, 1, 1, 999, now())
      `,
      [delivered, skuId],
    );
    const shipment = await client.query<{ id: string }>(
      `
      SELECT import_history_shipment(
        $1::bigint, 'courier', $2::bigint, $3::bigint, '564152690000641', 'DELIVERED', 'delivered',
        false, NULL, $4::bigint, timestamptz '2024-06-10 10:00:00+05', 'Lahore'
      )::text AS id
      `,
      [delivered, courierId, accountId, dispatch],
    );
    const shipmentId = shipment.rows[0]?.id;
    assert.ok(shipmentId);

    await addOrder({
      orderNo: "T-PNL-02",
      channel: "whatsapp",
      status: "delivered",
      at: "2024-06-11 10:00:00+05",
      sale: "500",
      skuId,
      cost: null,
    });
    await addOrder({
      orderNo: "T-PNL-03",
      channel: "instagram",
      status: "delivered",
      at: "2024-06-12 10:00:00+05",
      sale: "300",
      mode: "bank_prepaid",
      advance: "300",
      raw: "PNL missing sku",
      cost: null,
    });
    const returnedSame = await addOrder({
      orderNo: "T-PNL-04",
      channel: "manual",
      status: "delivered",
      at: "2024-06-12 12:00:00+05",
      sale: "180",
      skuId: knownSku,
      cost: "70",
    });
    await client.query(
      `
      INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_at)
      VALUES ($1::bigint, 'delivered', 'returned', 'returns_scan', 'PNL test', timestamptz '2024-06-18 12:00:00+05')
      `,
      [returnedSame],
    );
    await addOrder({
      orderNo: "T-PNL-05",
      channel: "shopify",
      status: "delivered",
      at: "2024-05-31 20:00:00+00",
      sale: "50",
      skuId: knownSku,
      cost: "10",
    });
    const unsettledShipment = await client.query<{ id: string }>(
      `
      SELECT import_history_shipment(
        o.id, 'courier', $1::bigint, $2::bigint, '564152690000642', 'DELIVERED', 'delivered',
        false, NULL, $3::bigint, timestamptz '2024-05-31 20:00:00+00', 'Lahore'
      )::text AS id
      FROM orders AS o
      WHERE o.order_no = 'T-PNL-05'
      `,
      [courierId, accountId, dispatch],
    );
    assert.ok(unsettledShipment.rows[0]?.id);
    await addOrder({
      orderNo: "T-PNL-06",
      channel: "shopify",
      status: "delivered",
      at: "2024-06-30 19:30:00+00",
      sale: "25",
      skuId: knownSku,
      cost: "5",
    });
    const prior = await addOrder({
      orderNo: "T-PNL-07",
      channel: "shopify",
      status: "delivered",
      at: "2024-05-15 10:00:00+05",
      sale: "700",
      skuId: knownSku,
      cost: "100",
    });
    await client.query(
      `
      INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_at)
      VALUES ($1::bigint, 'delivered', 'returned', 'returns_scan', 'PNL test', timestamptz '2024-06-02 10:00:00+05')
      `,
      [prior],
    );
    await addOrder({
      orderNo: "T-PNL-08",
      channel: "manual",
      status: "returned",
      at: "2024-06-08 10:00:00+05",
      sale: "999",
      skuId: knownSku,
      cost: "10",
    });
    await addOrder({
      orderNo: "T-PNL-09",
      channel: "manual",
      status: "delivered",
      at: "2024-06-09 10:00:00+05",
      sale: "5000",
      old: true,
      skuId: knownSku,
      cost: "100",
    });
    await addOrder({
      orderNo: "T-PNL-10",
      channel: "facebook",
      status: "cancelled",
      at: "2024-06-04 10:00:00+05",
      sale: "80",
      skuId: knownSku,
      cost: "10",
    });
    const deleted = await addOrder({
      orderNo: "T-PNL-11",
      channel: "shopify",
      status: "delivered",
      at: "2024-06-06 10:00:00+05",
      sale: "9999",
      skuId: knownSku,
      cost: "10",
    });
    await client.query(`UPDATE orders SET deleted_at = now() WHERE id = $1::bigint`, [deleted]);

    const statement = await client.query<{ id: string }>(
      `
      INSERT INTO courier_settlements (
        courier_id, courier_account_id, statement_ref, statement_date,
        gross_cod_collected, total_charges, total_taxes, total_adjustments, net_payable,
        status, notes, created_by
      ) VALUES (
        $1::bigint, $2::bigint, 'T-PNL-MP', DATE '2024-06-20',
        1000, 50, 0, -15, 935, 'imported', 'PNL test', $3::bigint
      )
      RETURNING id::text AS id
      `,
      [courierId, accountId, accountant],
    );
    const statementId = statement.rows[0]?.id;
    await client.query(
      `
      INSERT INTO settlement_adjustments (settlement_id, component, amount, note)
      VALUES ($1::bigint, 'ibft_fee', -15, 'PNL test')
      `,
      [statementId],
    );
    await client.query(
      `
      INSERT INTO settlement_lines (
        settlement_id, line_no, courier_id, cn_raw, cn_norm, line_type,
        cod_collected, delivery_charge, gst, shipment_id, match_status, source_key
      ) VALUES (
        $1::bigint, 1, $2::bigint, '564152690000641', '564152690000641', 'cod_payment',
        1000, 40, 10, $3::bigint, 'matched', 'T-PNL-MP:line'
      )
      `,
      [statementId, courierId, shipmentId],
    );
    await client.query(`UPDATE orders SET payment_status = 'remitted' WHERE id = $1::bigint`, [delivered]);

    const noncodStatement = await client.query<{ id: string }>(
      `
      INSERT INTO courier_settlements (
        courier_id, courier_account_id, statement_ref, statement_date,
        total_charges, net_payable, status, notes, created_by
      ) VALUES (
        $1::bigint, $2::bigint, 'T-PNL-LEO', DATE '2024-06-18',
        300, -300, 'imported', 'PNL test', $3::bigint
      )
      RETURNING id::text AS id
      `,
      [leoId, leoAccount, accountant],
    );
    const noncodId = noncodStatement.rows[0]?.id;
    await client.query(
      `
      INSERT INTO settlement_lines (
        settlement_id, line_no, courier_id, cn_raw, cn_norm, line_type,
        delivery_charge, match_status, source_key
      ) VALUES (
        $1::bigint, 1, $2::bigint, 'MX7590000641', 'MX7590000641', 'charge_only',
        300, 'unmatched', 'T-PNL-LEO:line'
      )
      `,
      [noncodId, leoId],
    );
    const noncodExpense = await client.query<{ id: string }>(
      `
      SELECT save_expense(
        DATE '2024-06-18', 'COURIER_NONCOD', 300, 'BANK', NULL, 'PNL Leopards',
        'PNL test non-COD', 'PNL test non-COD', NULL, $1::bigint, true, $2::bigint
      )::text AS id
      `,
      [noncodId, accountant],
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [noncodExpense.rows[0]?.id, owner]);

    await client.query(
      `
      INSERT INTO courier_settlements (
        courier_id, courier_account_id, statement_ref, statement_date,
        total_charges, net_payable, status, notes, created_by
      ) VALUES (
        $1::bigint, $2::bigint, 'T-PNL-VOID', DATE '2024-06-25',
        999, -999, 'voided', 'PNL test', $3::bigint
      )
      `,
      [courierId, accountId, accountant],
    );

    const meta = await client.query<{ id: string }>(
      `
      SELECT record_meta_daily_spend(DATE '2024-06-10', 'PNL-TEST', 1000, 'PNL test meta', $1::bigint)::text AS id
      `,
      [accountant],
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [meta.rows[0]?.id, owner]);

    async function approveExpense(date: string, category: string, amount: string, lot: string | null): Promise<string> {
      const saved = await client.query<{ id: string }>(
        `
        SELECT save_expense(
          $1::date, $2, $3, 'CASH', NULL, 'PNL vendor', $2, 'PNL test', $4::bigint, NULL, true, $5::bigint
        )::text AS id
        `,
        [date, category, amount, lot, accountant],
      );
      const id = saved.rows[0]?.id;
      assert.ok(id);
      await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [id, owner]);
      return id;
    }

    await approveExpense("2024-06-01", "SALARY", "200", null);
    await approveExpense("2024-06-01", "RENT", "150", null);
    await approveExpense("2024-06-11", "PRINTING_EXTRA", "40", null);
    await approveExpense("2024-06-11", "PRINTING_EXTRA", "400", lotId);
    const office = await approveExpense("2024-06-03", "OFFICE", "30", null);
    const reversal = await client.query<{ id: string }>(
      `SELECT reverse_expense($1::bigint, DATE '2024-06-21', 'PNL test reversal', $2::bigint)::text AS id`,
      [office, accountant],
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [reversal.rows[0]?.id, owner]);
    const voided = await approveExpense("2024-06-03", "OFFICE", "75", null);
    await client.query(`SELECT void_expense($1::bigint, 'PNL test void', $2::bigint)`, [voided, owner]);
    await client.query(
      `
      SELECT save_expense(
        DATE '2024-06-19', 'TRANSPORT', 25, 'CASH', NULL, 'PNL rickshaw',
        'PNL test waiting', 'PNL test waiting', NULL, NULL, true, $1::bigint
      )
      `,
      [accountant],
    );

    const credit = await client.query<{ id: string }>(
      `
      SELECT save_party_bill(
        NULL, 'credit_sale', DATE '2024-06-07', $1::bigint, NULL, NULL, 0, NULL,
        'PNL test credit', jsonb_build_array(jsonb_build_object(
          'sku_id', $2::bigint, 'qty', 1, 'rate', 2450,
          'below_cost_confirmed', false, 'rate_confirmed', true
        )),
        '[]'::jsonb, $3::bigint, 'W-PNL-1', NULL, false
      )::text AS id
      `,
      [partyId, knownSku, accountant],
    );
    await client.query(
      `
      SELECT save_party_bill(
        NULL, 'cash_sale', DATE '2024-06-16', NULL, 'PNL walk-in', NULL, 0, NULL,
        'PNL test cash', jsonb_build_array(jsonb_build_object(
          'sku_id', $1::bigint, 'qty', 1, 'rate', 2000,
          'below_cost_confirmed', false, 'rate_confirmed', true
        )),
        jsonb_build_array(jsonb_build_object('money_account_id', $2::bigint, 'amount', 2000, 'is_offset', false)),
        $3::bigint, 'W-PNL-2', NULL, false
      )
      `,
      [knownSku, cashId, accountant],
    );
    await client.query(
      `
      SELECT save_party_bill(
        NULL, 'return', DATE '2024-06-18', $1::bigint, NULL, $2::bigint, 0, NULL,
        'PNL test return', jsonb_build_array(jsonb_build_object(
          'sku_id', $3::bigint, 'qty', 1, 'rate', 2450, 'to_location_id', $4::bigint,
          'below_cost_confirmed', false, 'rate_confirmed', true
        )),
        '[]'::jsonb, $5::bigint, 'W-PNL-3', NULL, false
      )
      `,
      [partyId, credit.rows[0]?.id, knownSku, whId, accountant],
    );
    await client.query(
      `
      SELECT save_party_bill(
        NULL, 'payment', DATE '2024-06-20', $1::bigint, NULL, NULL, 0, 100,
        'PNL test payment', '[]'::jsonb,
        jsonb_build_array(jsonb_build_object('money_account_id', $2::bigint, 'amount', 100, 'is_offset', false)),
        $3::bigint, 'W-PNL-4', NULL, false
      )
      `,
      [partyId, cashId, accountant],
    );
    await client.query(
      `
      SELECT save_party_bill(
        NULL, 'credit_sale', DATE '2024-06-09', $1::bigint, NULL, NULL, 0, NULL,
        'PNL test duplicate', jsonb_build_array(jsonb_build_object(
          'sku_id', $2::bigint, 'qty', 1, 'rate', 2450,
          'below_cost_confirmed', false, 'rate_confirmed', true
        )),
        '[]'::jsonb, $3::bigint, 'W-PNL-5', NULL, false, 'possible_duplicate', $4::bigint
      )
      `,
      [partyId, knownSku, accountant, credit.rows[0]?.id],
    );

    assert.equal(await money(`SELECT net_sales FROM pnl_month WHERE month = DATE '2024-06-01'`), "3150.00");
    assert.equal(await money(`SELECT retail_shopify FROM pnl_month WHERE month = DATE '2024-06-01'`), "1050.00");
    assert.equal(await money(`SELECT retail_whatsapp FROM pnl_month WHERE month = DATE '2024-06-01'`), "500.00");
    assert.equal(await money(`SELECT retail_manual_other FROM pnl_month WHERE month = DATE '2024-06-01'`), "480.00");
    assert.equal(await money(`SELECT retail_returns FROM pnl_month WHERE month = DATE '2024-06-01'`), "880.00");
    assert.equal(await money(`SELECT cancelled_excluded FROM pnl_month WHERE month = DATE '2024-06-01'`), "80.00");
    assert.equal(await money(`SELECT wholesale_sales FROM pnl_month WHERE month = DATE '2024-06-01'`), "4450.00");
    assert.equal(await money(`SELECT wholesale_returns FROM pnl_month WHERE month = DATE '2024-06-01'`), "2450.00");
    assert.equal(await money(`SELECT cogs FROM pnl_month WHERE month = DATE '2024-06-01'`), "2160.00");
    assert.equal(await money(`SELECT gross_profit FROM pnl_month WHERE month = DATE '2024-06-01'`), "990.00");
    assert.equal(await money(`SELECT courier_settlement FROM pnl_month WHERE month = DATE '2024-06-01'`), "65.00");
    assert.equal(await money(`SELECT courier_non_cod FROM pnl_month WHERE month = DATE '2024-06-01'`), "300.00");
    assert.equal(await money(`SELECT courier_charges FROM pnl_month WHERE month = DATE '2024-06-01'`), "365.00");
    assert.equal(await money(`SELECT advertising FROM pnl_month WHERE month = DATE '2024-06-01'`), "1000.00");
    assert.equal(await money(`SELECT ads_tax_charges FROM pnl_month WHERE month = DATE '2024-06-01'`), "90.00");
    assert.equal(await money(`SELECT operating_expenses FROM pnl_month WHERE month = DATE '2024-06-01'`), "1480.00");
    assert.equal(await money(`SELECT production_lot_cost FROM pnl_month WHERE month = DATE '2024-06-01'`), "400.00");
    assert.equal(await money(`SELECT office_misc FROM pnl_month WHERE month = DATE '2024-06-01'`), "0.00");
    assert.equal(await money(`SELECT transport FROM pnl_month WHERE month = DATE '2024-06-01'`), "0.00");
    assert.equal(await money(`SELECT net_profit FROM pnl_month WHERE month = DATE '2024-06-01'`), "-855.00");
    assert.equal(await money(`SELECT net_sales FROM pnl_month WHERE month = DATE '2024-05-01'`), "700.00");
    assert.equal(await money(`SELECT retail_returns FROM pnl_month WHERE month = DATE '2024-05-01'`), "0.00");
    assert.equal(await money(`SELECT cogs FROM pnl_month WHERE month = DATE '2024-05-01'`), "100.00");
    assert.equal(await money(`SELECT net_profit FROM pnl_month WHERE month = DATE '2024-07-01'`), "20.00");
    assert.equal(await money(`SELECT retail_shopify FROM pnl_month WHERE month = DATE '2024-07-01'`), "25.00");

    const expenseView = await client.query<{ operating: string; lot: string; tax: string }>(
      `
      SELECT operating_expenses_total::text AS operating,
             production_lot_cost::text AS lot,
             ads_tax_charges::text AS tax
      FROM expenses_monthly_pnl
      WHERE month = DATE '2024-06-01'
      `,
    );
    assert.equal(Number(expenseView.rows[0]?.operating).toFixed(2), "1780.00");
    assert.equal(Number(expenseView.rows[0]?.lot).toFixed(2), "400.00");
    assert.equal(Number(expenseView.rows[0]?.tax).toFixed(2), "90.00");

    const juneGaps = await client.query<{ kind: string }>(
      `SELECT kind FROM pnl_data_gaps WHERE month = DATE '2024-06-01' AND label LIKE 'T-PNL%' OR (month = DATE '2024-06-01' AND kind IN ('unapproved_expense', 'wholesale_unconfirmed', 'no_sku_cost', 'delivered_not_settled', 'old_business_excluded'))`,
    );
    const juneKinds = new Set(juneGaps.rows.map((gap) => gap.kind));
    assert.equal(juneKinds.has("no_sku_cost"), true);
    assert.equal(juneKinds.has("delivered_not_settled"), true);
    assert.equal(juneKinds.has("unapproved_expense"), true);
    assert.equal(juneKinds.has("wholesale_unconfirmed"), true);
    assert.equal(juneKinds.has("old_business_excluded"), true);
  });
});
