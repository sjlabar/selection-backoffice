import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { parseSettlementImportArgs, runSettlementImport } from "../src/lib/import-settlements";
import { readLocalExport } from "../src/lib/spreadsheet";
import {
  bankCheck,
  codAmountsDiffer,
  detectStatementFormat,
  expectedBank,
  lineNet,
  normalizeSettlementCn,
  planSettlementLines,
} from "../src/lib/settlement-sheet";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("courier statement sheet", () => {
  it("strips a spreadsheet .0 and a leading apostrophe from a CN", () => {
    assert.equal(normalizeSettlementCn("  '564152690000061.0 "), "564152690000061");
    assert.equal(normalizeSettlementCn("mx7590000002"), "MX7590000002");
    assert.equal(normalizeSettlementCn(" .0 "), null);
  });

  it("detects each courier file from its headers", async () => {
    const files = [
      ["examples/courier-mp.example.csv", "mnp"],
      ["examples/courier-leopards.example.csv", "leopards"],
      ["examples/courier-tcs.example.csv", "tcs"],
      ["examples/courier-postex.example.csv", "postex"],
      ["examples/courier-trax.example.csv", "trax"],
    ] as const;
    for (const [file, format] of files) {
      const sheet = await readLocalExport(path.join(process.cwd(), file));
      assert.equal(detectStatementFormat(sheet.headers), format, file);
    }
  });

  it("keeps a Leopards cheque as COD, billed charges, and a return charge", async () => {
    const sheet = await readLocalExport(path.join(process.cwd(), "examples/courier-leopards.example.csv"));
    const planned = planSettlementLines({
      headers: sheet.headers,
      rows: sheet.rows,
      format: "leopards",
      statementRef: "IBOS9001",
      existingCodPaid: new Set(),
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    assert.deepEqual(
      planned.lines.map((line) => line.lineType),
      ["cod_payment", "charge_only", "return_charge"],
    );
    assert.equal(planned.lines[0]?.amounts.cod, "4700.00");
    assert.equal(planned.lines[0]?.amounts.whtIncome, "94.00");
    assert.equal(planned.lines[1]?.amounts.delivery, "180.00");
    assert.equal(planned.lines[1]?.amounts.fuel, "20.00");
    assert.equal(planned.lines[2]?.amounts.returnCharge, "150.00");
    assert.equal(planned.lines[2]?.amounts.cod, "0.00");
  });

  it("does not import a second COD payment for the same CN", () => {
    const headers = ["Consignment Number", "COD Amount", "Shipping Charges"];
    const row = (cn: string, cod: string) => ({
      sheetRow: 2,
      cells: { "Consignment Number": cn, "COD Amount": cod, "Shipping Charges": "100" },
    });
    const planned = planSettlementLines({
      headers,
      rows: [row("564152690000061", "4500"), { ...row("564152690000061", "1000"), sheetRow: 3 }],
      format: "mnp",
      statementRef: "EX-1",
      existingCodPaid: new Set(["564152690000062"]),
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    assert.equal(planned.lines[0]?.outcome, "imported");
    assert.equal(planned.lines[1]?.issueCodes[0], "duplicate_line_in_file");
    const again = planSettlementLines({
      headers,
      rows: [row("564152690000062", "800")],
      format: "mnp",
      statementRef: "EX-2",
      existingCodPaid: new Set(["564152690000062"]),
    });
    assert.equal(again.ok, true);
    if (!again.ok) return;
    assert.equal(again.lines[0]?.issueCodes[0], "duplicate_cod_paid");
    assert.equal(again.lines[0]?.outcome, "review");
  });

  it("flags COD above PKR 1 and requires an exact bank amount", () => {
    assert.equal(codAmountsDiffer("4500.00", "4501.00"), false);
    assert.equal(codAmountsDiffer("4500.00", "4501.01"), true);
    assert.equal(expectedBank("2833.00", "-100.00"), "2733.00");
    assert.equal(bankCheck("2833.00", "-100.00", "2733.00", true), "bank_matched");
    assert.equal(bankCheck("2833.00", "-100.00", "2732.99", true), "bank_difference_flagged");
    assert.equal(bankCheck("2833.00", "-100.00", "0.00", false), "not_linked");
    assert.equal(
      lineNet({
        cod: "2100.00",
        delivery: "150.00",
        fuel: "0.00",
        gst: "27.00",
        whtIncome: "0.00",
        whtSales: "0.00",
        codFee: "84.00",
        returnCharge: "0.00",
        other: "0.00",
        net: null,
      }),
      "1839.00",
    );
  });

  it("defaults to a dry run and refuses replace without apply", () => {
    const dry = parseSettlementImportArgs([
      "--file",
      "examples/courier-mp.example.csv",
      "--courier",
      "mnp",
      "--account",
      "18A675",
      "--statement-ref",
      "EX-1",
    ]);
    assert.equal(dry.ok, true);
    if (dry.ok) assert.equal(dry.args.mode, "dry_run");
    const sonic = parseSettlementImportArgs([
      "--file",
      "examples/courier-trax.example.csv",
      "--courier",
      "sonic",
      "--account",
      "002272",
      "--statement-ref",
      "EX-SONIC",
    ]);
    assert.equal(sonic.ok, true);
    if (sonic.ok) assert.equal(sonic.args.courier, "trax");
    const replaced = parseSettlementImportArgs([
      "--file",
      "examples/courier-mp.example.csv",
      "--courier",
      "mnp",
      "--account",
      "18A675",
      "--statement-ref",
      "EX-1",
      "--replace",
    ]);
    assert.equal(replaced.ok, false);
  });
});

describe("courier statement import", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-settlement-test" });
  let dir = "";

  before(async () => {
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
    await deliver("564152690000071", "4500.00", "#9901", 90019901, "03009901001", 12);
    await deliver("564152690000072", "3200.00", "#9902", 90019902, "03009901002", 18);
    await client.query("SAVEPOINT clean");
    dir = await mkdtemp(path.join(tmpdir(), "selection-settlement-"));
  });

  afterEach(async () => {
    await client.query("ROLLBACK TO SAVEPOINT clean");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  async function deliver(
    cn: string,
    sale: string,
    orderNo: string,
    shopifyId: number,
    phone: string,
    ageDays: number,
  ): Promise<void> {
    await client.query(
      `INSERT INTO customers (phone_norm, name, city, notes)
       VALUES ($1, 'Settlement Example', 'Lahore', 'EXAMPLE: settlement test')
       ON CONFLICT (phone_norm) DO NOTHING`,
      [phone],
    );
    const order = await client.query<{ id: string }>(
      `INSERT INTO orders (
         order_no, channel, shopify_order_id, customer_id, ship_name, ship_city,
         order_date, status, sale_amount, payment_mode, payment_status, notes
       )
       SELECT $1, 'shopify', $2, c.id, 'Settlement Example', 'Lahore',
              (now() AT TIME ZONE 'Asia/Karachi')::date - $3::integer, 'delivered', $4, 'cod', 'pending',
              'EXAMPLE: settlement test'
       FROM customers AS c
       WHERE c.phone_norm = $5
       RETURNING id::text AS id`,
      [orderNo, shopifyId, ageDays, sale, phone],
    );
    const orderId = order.rows[0]?.id;
    assert.ok(orderId);
    const sku = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = 'SEL-9001A'`);
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, sku_id, product_title, qty, unit_price)
       VALUES ($1, 1, $2, 'EXAMPLE: settlement test', 1, $3)`,
      [orderId, sku.rows[0]?.id, sale],
    );
    const at = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString();
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_at)
       VALUES ($1, NULL, 'delivered', 'import', 'EXAMPLE: settlement test', $2)`,
      [orderId, at],
    );
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const courier = await client.query<{ id: string; account_id: string }>(
      `SELECT c.id::text AS id, a.id::text AS account_id
       FROM couriers AS c
       JOIN courier_accounts AS a ON a.courier_id = c.id AND a.account_no = '18A675'
       WHERE c.code = 'mnp'`,
    );
    await client.query(
      `SELECT import_history_shipment(
         $1::bigint, 'courier', $2::bigint, $3::bigint, $4, 'DELIVERED', 'delivered',
         false, NULL, $5::bigint, $6::timestamptz, 'Lahore'
       )`,
      [orderId, courier.rows[0]?.id, courier.rows[0]?.account_id, cn, actor.rows[0]?.id, at],
    );
  }

  async function writeCsv(name: string, body: string): Promise<string> {
    const filePath = path.join(dir, name);
    await writeFile(filePath, body);
    return filePath;
  }

  it("dry run writes no statement and apply matches the CN", async () => {
    const filePath = await writeCsv(
      "mp.csv",
      "Consignment Number,Order Ref No,COD Amount,Shipping Charges\n564152690000071,#9901,4500,200\n564152690000081,#9910,1500,100\n",
    );
    const dry = await runSettlementImport(client, {
      filePath,
      mode: "dry_run",
      courier: "mnp",
      accountNo: "18A675",
      statementRef: "EX-TEST-1",
      statementDate: null,
      periodFrom: null,
      periodTo: null,
      invoiceNo: null,
      courierStatus: null,
      net: null,
      grossCod: null,
      charges: null,
      taxes: null,
      adjustments: null,
      ibftFee: "100",
      adjustment: null,
      adjustmentNote: null,
      fileKind: "statement_detail",
      replace: false,
      received: false,
      manageTransaction: false,
    });
    assert.equal(dry.status, "finished");
    assert.equal(dry.report?.checks.unmatched, 1);
    assert.equal(dry.rowsImported, 2);
    const none = await client.query(`SELECT 1 FROM courier_settlements WHERE statement_ref = 'EX-TEST-1'`);
    assert.equal(none.rowCount, 0);

    const applied = await runSettlementImport(client, {
      ...args(filePath, "EX-TEST-1"),
      mode: "apply",
      ibftFee: "100",
    });
    assert.equal(applied.status, "finished");
    const statement = await client.query<{ net: string; status: string }>(
      `SELECT net_payable::text AS net, status::text AS status
       FROM courier_settlements WHERE statement_ref = 'EX-TEST-1'`,
    );
    assert.equal(statement.rows[0]?.net, "5700.00");
    assert.equal(statement.rows[0]?.status, "imported");
    const matched = await client.query<{ match_status: string; expected: string }>(
      `SELECT match_status::text AS match_status, expected_cod::text AS expected
       FROM settlement_lines WHERE cn_norm = '564152690000071' AND NOT is_void`,
    );
    assert.equal(matched.rows[0]?.match_status, "matched");
    assert.equal(matched.rows[0]?.expected, "4500.00");
    const queue = await client.query(
      `SELECT reason FROM settlement_unmatched_queue WHERE cn_norm = '564152690000081'`,
    );
    assert.equal(queue.rows[0]?.reason, "no_shipment_for_cn");
    const fee = await client.query<{ amount: string }>(
      `SELECT a.amount::text AS amount
       FROM settlement_adjustments AS a
       JOIN courier_settlements AS st ON st.id = a.settlement_id
       WHERE st.statement_ref = 'EX-TEST-1' AND a.component = 'ibft_fee'`,
    );
    assert.equal(fee.rows[0]?.amount, "-100.00");

    const again = await runSettlementImport(client, { ...args(filePath, "EX-TEST-1"), mode: "apply" });
    assert.equal(again.status, "failed");
    assert.match(again.errorSummary ?? "", /pehle import ho chuki hai/);
  });

  it("does not remit a COD difference, and remits an exact match when the statement is received", async () => {
    const filePath = await writeCsv(
      "diff.csv",
      "Consignment Number,COD Amount,Shipping Charges\n564152690000071,4400,200\n564152690000072,3200,180\n",
    );
    const applied = await runSettlementImport(client, { ...args(filePath, "EX-TEST-2"), mode: "apply", received: true });
    assert.equal(applied.status, "finished");
    assert.equal(applied.report?.checks.cod_mismatch, 1);
    const payments = await client.query<{ order_no: string; payment_status: string }>(
      `SELECT order_no, payment_status::text AS payment_status
       FROM orders WHERE order_no IN ('#9901', '#9902') ORDER BY order_no`,
    );
    assert.deepEqual(payments.rows, [
      { order_no: "#9901", payment_status: "pending" },
      { order_no: "#9902", payment_status: "remitted" },
    ]);
    const pending = await client.query(
      `SELECT 1 FROM settlements_delivered_not_paid WHERE cn = '564152690000072'`,
    );
    assert.equal(pending.rowCount, 0);
    const stillWaiting = await client.query<{ is_late: boolean }>(
      `SELECT is_late FROM settlements_delivered_not_paid WHERE cn = '564152690000071'`,
    );
    assert.equal(stillWaiting.rowCount, 0);
  });

  it("lists a delivered parcel with no COD line, and flags a bank amount that is not exact", async () => {
    const waiting = await client.query<{ is_late: boolean; days: number }>(
      `SELECT is_late, days_waiting AS days FROM settlements_delivered_not_paid WHERE cn = '564152690000072'`,
    );
    assert.equal(waiting.rows[0]?.is_late, true);
    assert.ok((waiting.rows[0]?.days ?? 0) > 10);

    const filePath = await writeCsv(
      "bank.csv",
      "Consignment Number,COD Amount,Shipping Charges\n564152690000071,4500,0\n",
    );
    const applied = await runSettlementImport(client, { ...args(filePath, "EX-TEST-3"), mode: "apply", received: true });
    assert.equal(applied.status, "finished");
    const id = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM courier_settlements WHERE statement_ref = 'EX-TEST-3'`,
    );
    const statementId = id.rows[0]?.id;
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'accountant.placeholder@selection.pk'`,
    );
    const bankAccount = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM money_accounts WHERE code = 'BANK'`,
    );
    await client.query(
      `SELECT link_settlement_bank_receipt($1::bigint, 'Faysal Bank', CURRENT_DATE, 4499.99, 'TEST-BANK-1', 'test', 4499.99, $2::bigint, $3::bigint)`,
      [statementId, actor.rows[0]?.id, bankAccount.rows[0]?.id],
    );
    const flagged = await client.query<{ bank_check: string }>(
      `SELECT bank_check FROM settlement_bank_difference WHERE settlement_id = $1`,
      [statementId],
    );
    assert.equal(flagged.rows[0]?.bank_check, "bank_difference_flagged");
    await client.query(
      `SELECT link_settlement_bank_receipt($1::bigint, 'Faysal Bank', CURRENT_DATE, 0.01, 'TEST-BANK-2', 'test', 0.01, $2::bigint, $3::bigint)`,
      [statementId, actor.rows[0]?.id, bankAccount.rows[0]?.id],
    );
    const matched = await client.query<{ bank_check: string; status: string }>(
      `SELECT d.bank_check, st.status::text AS status
       FROM settlement_bank_difference AS d
       JOIN courier_settlements AS st ON st.id = d.settlement_id
       WHERE d.settlement_id = $1`,
      [statementId],
    );
    assert.equal(matched.rows[0]?.bank_check, "bank_matched");
    assert.equal(matched.rows[0]?.status, "bank_matched");
  });

  function args(filePath: string, statementRef: string) {
    return {
      filePath,
      mode: "dry_run" as const,
      courier: "mnp" as const,
      accountNo: "18A675",
      statementRef,
      statementDate: null,
      periodFrom: null,
      periodTo: null,
      invoiceNo: null,
      courierStatus: null,
      net: null,
      grossCod: null,
      charges: null,
      taxes: null,
      adjustments: null,
      ibftFee: null,
      adjustment: null,
      adjustmentNote: null,
      fileKind: "statement_detail" as const,
      replace: false,
      received: false,
      manageTransaction: false,
    };
  }
});
