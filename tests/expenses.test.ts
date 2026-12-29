import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { expenseMetadataSha256, parseExpenseFilters, pnlGroupLabel } from "../src/lib/expense-format";
import { runExpenseImport } from "../src/lib/import-expenses";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("expense formatting", () => {
  it("hashes receipt metadata and ignores the P&L label for an unknown group", () => {
    const hash = expenseMetadataSha256("bill.jpg", "R-1");
    assert.equal(hash.length, 64);
    assert.equal(hash, expenseMetadataSha256("bill.jpg", "R-1"));
    assert.notEqual(hash, expenseMetadataSha256("bill.jpg", "R-2"));
    assert.equal(pnlGroupLabel("office_misc"), "Office and misc");
    assert.equal(pnlGroupLabel("nope"), "nope");
  });

  it("keeps only a real status, category code, and month", () => {
    assert.deepEqual(parseExpenseFilters({ status: "approved", category: "rent", month: "2026-12", q: " meta " }), {
      q: "meta",
      status: "approved",
      category: "RENT",
      month: "2026-12",
    });
    assert.deepEqual(parseExpenseFilters({ status: "posted", category: "bad code", month: "12-2026" }), {
      q: null,
      status: null,
      category: null,
      month: null,
    });
  });
});

describe("expenses", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-expense-test" });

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

  it("seeds the 16 categories, the money accounts, and the 10 Dec courier accounts", async () => {
    const categories = await client.query<{ code: string; is_production: boolean; is_auto_only: boolean }>(`
      SELECT code, is_production, is_auto_only
      FROM expense_categories
      ORDER BY sort_order
    `);
    assert.equal(categories.rowCount, 16);
    assert.equal(categories.rows[4]?.code, "META_ADS");
    assert.equal(categories.rows[8]?.is_production, true);
    assert.equal(categories.rows[15]?.code, "SADAPAY_TAX");
    assert.equal(categories.rows[15]?.is_auto_only, true);

    const salary = await client.query<{ code: string }>(`
      SELECT c.code
      FROM expense_category_aliases AS a
      JOIN expense_categories AS c ON c.id = a.category_id
      WHERE a.alias_name = 'Staff Salary'
    `);
    assert.equal(salary.rows[0]?.code, "SALARY");

    const accounts = await client.query<{ code: string }>(`SELECT code FROM money_accounts ORDER BY code`);
    assert.deepEqual(
      accounts.rows.map((row) => row.code),
      ["BANK", "CASH", "EASYPAISA", "JAZZCASH", "SADAPAY"],
    );
    const personal = await client.query(`SELECT 1 FROM money_accounts WHERE code = 'OWNER_PERSONAL'`);
    assert.equal(personal.rowCount, 0);

    const couriers = await client.query<{ code: string; account_no: string; account_type: string }>(`
      SELECT c.code, a.account_no, a.account_type::text AS account_type
      FROM courier_accounts AS a
      JOIN couriers AS c ON c.id = a.courier_id
      WHERE (c.code = 'trax' AND a.account_no = '002272')
         OR (c.code = 'leopards' AND a.account_no IN ('203628', '7001'))
      ORDER BY c.code, a.account_no
    `);
    assert.deepEqual(couriers.rows, [
      { code: "leopards", account_no: "203628", account_type: "cod" },
      { code: "leopards", account_no: "7001", account_type: "non_cod" },
      { code: "trax", account_no: "002272", account_type: "cod" },
    ]);
  });

  it("requires approval, follows the Meta row with 9% tax, and refuses a second source", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const owner = await userId("owner.placeholder@selection.pk");
    const manager = await userId("manager.placeholder@selection.pk");

    const rounds = await client.query<{ amount: string; tax: string }>(`
      SELECT amount::text AS amount,
             round(amount * (SELECT value::numeric FROM app_settings WHERE key = 'sadapay_tax_rate'), 2)::text AS tax
      FROM (VALUES (57422.21), (165204.73), (332791.50), (275442.05)) AS v(amount)
    `);
    assert.deepEqual(
      rounds.rows.map((row) => row.tax),
      ["5168.00", "14868.43", "29951.24", "24789.78"],
    );

    const own = await client.query<{ id: string }>(
      `SELECT save_expense(CURRENT_DATE, 'MISC', 10, 'CASH', NULL, 'Self', NULL, NULL, NULL, NULL, true, $1)::text AS id`,
      [manager],
    );
    await expectDbError(
      `SELECT approve_expense($1::bigint, $2::bigint)`,
      [own.rows[0]?.id, manager],
      /different person/,
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [own.rows[0]?.id, owner]);

    const ownerBill = await client.query<{ id: string }>(
      `SELECT save_expense(CURRENT_DATE, 'MISC', 11, 'CASH', NULL, 'Owner bill', NULL, NULL, NULL, NULL, true, $1)::text AS id`,
      [owner],
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [ownerBill.rows[0]?.id, owner]);

    await expectDbError(
      `SELECT save_expense(CURRENT_DATE, 'SADAPAY_TAX', 9, 'SADAPAY', NULL, 'SadaPay', NULL, NULL, NULL, NULL, true, $1)`,
      [accountant],
      /SadaPay tax is created/,
    );

    const meta = await client.query<{ id: string }>(
      `SELECT record_meta_daily_spend(CURRENT_DATE, 'act', 1000, NULL, $1)::text AS id`,
      [accountant],
    );
    const tax = await client.query<{ amount: string; status: string }>(
      `SELECT amount::text AS amount, status::text AS status
       FROM expenses WHERE parent_expense_id = $1 AND source = 'auto_tax'`,
      [meta.rows[0]?.id],
    );
    assert.equal(tax.rows[0]?.amount, "90.00");
    assert.equal(tax.rows[0]?.status, "submitted");
    const taxId = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM expenses WHERE parent_expense_id = $1`,
      [meta.rows[0]?.id],
    );
    await expectDbError(
      `SELECT void_expense($1::bigint, 'no', $2::bigint)`,
      [taxId.rows[0]?.id, owner],
      /follows its Meta/,
    );

    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [meta.rows[0]?.id, owner]);
    const approvedTax = await client.query<{ status: string }>(
      `SELECT status::text AS status FROM expenses WHERE parent_expense_id = $1`,
      [meta.rows[0]?.id],
    );
    assert.equal(approvedTax.rows[0]?.status, "approved");

    await client.query(
      `SELECT edit_expense($1::bigint, CURRENT_DATE, 'META_ADS', 2000, 'SADAPAY', NULL, 'Meta', 'Meta daily spend', NULL, NULL, $2::bigint)`,
      [meta.rows[0]?.id, accountant],
    );
    const edited = await client.query<{ meta_status: string; tax_amount: string; tax_status: string }>(`
      SELECT m.status::text AS meta_status, t.amount::text AS tax_amount, t.status::text AS tax_status
      FROM expenses AS m
      JOIN expenses AS t ON t.parent_expense_id = m.id AND t.status <> 'voided'
      WHERE m.id = $1
    `, [meta.rows[0]?.id]);
    assert.equal(edited.rows[0]?.meta_status, "submitted");
    assert.equal(edited.rows[0]?.tax_amount, "180.00");
    assert.equal(edited.rows[0]?.tax_status, "submitted");

    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [meta.rows[0]?.id, owner]);
    const reversal = await client.query<{ id: string }>(
      `SELECT reverse_expense($1::bigint, CURRENT_DATE, 'refund', $2::bigint)::text AS id`,
      [meta.rows[0]?.id, accountant],
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [reversal.rows[0]?.id, owner]);
    const signed = await client.query<{ signed_amount: string }>(
      `SELECT signed_amount::text AS signed_amount FROM expenses_signed WHERE id = $1`,
      [reversal.rows[0]?.id],
    );
    assert.equal(signed.rows[0]?.signed_amount, "-2000.00");

    await client.query(`SELECT void_expense($1::bigint, 'wrong day', $2::bigint)`, [meta.rows[0]?.id, owner]);
    const voided = await client.query(
      `SELECT 1 FROM expenses WHERE (id = $1 OR parent_expense_id = $1) AND status = 'voided'`,
      [meta.rows[0]?.id],
    );
    assert.equal(voided.rowCount, 2);
    await client.query(`SELECT restore_expense($1::bigint, $2::bigint)`, [meta.rows[0]?.id, owner]);
    await expectDbError(
      `SELECT record_meta_daily_spend(CURRENT_DATE, 'act', 1000, NULL, $1)`,
      [accountant],
      /already entered/,
    );
    await expectDbError(`DELETE FROM expenses WHERE id = $1`, [meta.rows[0]?.id], /not deleted/);
  });

  it("keeps COD charges out of expenses and posts a non-COD invoice once", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const cod = await client.query<{ id: string }>(`
      INSERT INTO courier_settlements (courier_id, courier_account_id, statement_ref, net_payable, created_by)
      SELECT c.id, a.id, 'EX-COD-TEST', 10, $1
      FROM couriers AS c
      JOIN courier_accounts AS a ON a.courier_id = c.id
      WHERE c.code = 'leopards' AND a.account_no = '203628'
      RETURNING id::text AS id
    `, [accountant]);
    await expectDbError(
      `SELECT post_courier_noncod_expense($1::bigint, 50, 'BANK', NULL, $2::bigint)`,
      [cod.rows[0]?.id, accountant],
      /COD settlement/,
    );

    const noncod = await client.query<{ id: string }>(`
      INSERT INTO courier_settlements (courier_id, courier_account_id, statement_ref, net_payable, created_by)
      SELECT c.id, a.id, 'EX-NONCOD-TEST', 80, $1
      FROM couriers AS c
      JOIN courier_accounts AS a ON a.courier_id = c.id
      WHERE c.code = 'leopards' AND a.account_no = '7001'
      RETURNING id::text AS id
    `, [accountant]);
    await client.query(`SELECT post_courier_noncod_expense($1::bigint, 80, 'BANK', NULL, $2::bigint)`, [
      noncod.rows[0]?.id,
      accountant,
    ]);
    await expectDbError(
      `SELECT post_courier_noncod_expense($1::bigint, 80, 'BANK', NULL, $2::bigint)`,
      [noncod.rows[0]?.id, accountant],
      /already stored/,
    );
  });

  it("splits lot cost from production extra and maps an old category name", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const owner = await userId("owner.placeholder@selection.pk");
    const manager = await userId("manager.placeholder@selection.pk");
    const createdLot = await client.query<{ id: string }>(
      `SELECT save_production_lot(NULL, 'Expense link', NULL, NULL, NULL, NULL, $1, 'L-TEST-EXP')::text AS id`,
      [manager],
    );
    const lot = await client.query<{ id: string }>(
      `SELECT save_expense(CURRENT_DATE, 'PRINTING_EXTRA', 300, 'CASH', NULL, 'Printer', NULL, NULL, $2::bigint, NULL, true, $1)::text AS id`,
      [accountant, createdLot.rows[0]?.id],
    );
    const extra = await client.query<{ id: string }>(
      `SELECT save_expense(CURRENT_DATE, 'PRINTING_EXTRA', 40, 'CASH', NULL, 'Printer extra', NULL, NULL, NULL, NULL, true, $1)::text AS id`,
      [accountant],
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [lot.rows[0]?.id, owner]);
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [extra.rows[0]?.id, owner]);

    const lotGroup = await client.query<{ pnl_group: string }>(
      `SELECT pnl_group FROM expenses_signed WHERE id = $1`,
      [lot.rows[0]?.id],
    );
    assert.equal(lotGroup.rows[0]?.pnl_group, "production_lot_cost");
    const listed = await client.query(`SELECT 1 FROM expenses_production_extra_no_lot WHERE id = $1`, [
      extra.rows[0]?.id,
    ]);
    assert.equal(listed.rowCount, 1);
    const notListed = await client.query(`SELECT 1 FROM expenses_production_extra_no_lot WHERE id = $1`, [
      lot.rows[0]?.id,
    ]);
    assert.equal(notListed.rowCount, 0);

    const sheet = await client.query<{ id: string }>(
      `SELECT import_sheet_expense_row(40, DATE '2026-08-31', 'Meta Ads', 57422.21, 'Meta', NULL, NULL, $1)::text AS id`,
      [accountant],
    );
    await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [sheet.rows[0]?.id, owner]);
    const child = await client.query(`SELECT 1 FROM expenses WHERE parent_expense_id = $1`, [sheet.rows[0]?.id]);
    assert.equal(child.rowCount, 0);
    const aliased = await client.query<{ id: string }>(
      `SELECT import_sheet_expense_row(90, DATE '2026-08-31', 'Staff Salary', 100, 'Staff', NULL, NULL, $1)::text AS id`,
      [accountant],
    );
    const code = await client.query<{ code: string }>(`
      SELECT c.code
      FROM expenses AS e
      JOIN expense_categories AS c ON c.id = e.category_id
      WHERE e.id = $1
    `, [aliased.rows[0]?.id]);
    assert.equal(code.rows[0]?.code, "SALARY");

    await client.query(
      `SELECT save_expense(CURRENT_DATE, 'TRANSPORT', 15, 'CASH', NULL, 'Same', NULL, NULL, NULL, NULL, true, $1)`,
      [accountant],
    );
    await client.query(
      `SELECT save_expense(CURRENT_DATE, 'TRANSPORT', 15, 'CASH', NULL, 'Same', NULL, NULL, NULL, NULL, true, $1)`,
      [accountant],
    );
    const duplicates = await client.query(
      `SELECT 1 FROM expenses_possible_duplicates WHERE amount = 15 AND vendor = 'same'`,
    );
    assert.equal(duplicates.rowCount, 1);

    await client.query(
      `SELECT save_recurring_template('Test rent', 'RENT', 500, 'BANK', 'Landlord', 5, CURRENT_DATE, $1)`,
      [accountant],
    );
    const first = await client.query<{ count: number }>(
      `SELECT generate_recurring_drafts(CURRENT_DATE, $1)::int AS count`,
      [accountant],
    );
    const second = await client.query<{ count: number }>(
      `SELECT generate_recurring_drafts(CURRENT_DATE, $1)::int AS count`,
      [accountant],
    );
    assert.ok((first.rows[0]?.count ?? 0) >= 1);
    assert.equal(second.rows[0]?.count, 0);
  });

  it("requires a money account on a new bank receipt", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const settlement = await client.query<{ id: string }>(`
      INSERT INTO courier_settlements (courier_id, courier_account_id, statement_ref, net_payable, created_by)
      SELECT c.id, a.id, 'EX-BANK-TEST', 10, $1
      FROM couriers AS c
      JOIN courier_accounts AS a ON a.courier_id = c.id AND a.account_no = '18A675'
      WHERE c.code = 'mnp'
      RETURNING id::text AS id
    `, [accountant]);
    await expectDbError(
      `SELECT link_settlement_bank_receipt($1::bigint, 'Faysal', CURRENT_DATE, 10, 'TEST-NO-ACCT', NULL, 10, $2::bigint, NULL)`,
      [settlement.rows[0]?.id, accountant],
      /money account/,
    );
    const bank = await client.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE code = 'BANK'`);
    await client.query(
      `SELECT link_settlement_bank_receipt($1::bigint, 'Faysal', CURRENT_DATE, 10, 'TEST-WITH-ACCT', NULL, 10, $2::bigint, $3::bigint)`,
      [settlement.rows[0]?.id, accountant, bank.rows[0]?.id],
    );
    const stored = await client.query<{ code: string }>(`
      SELECT m.code
      FROM bank_receipts AS br
      JOIN money_accounts AS m ON m.id = br.money_account_id
      WHERE br.bank_reference = 'TEST-WITH-ACCT'
    `);
    assert.equal(stored.rows[0]?.code, "BANK");
  });

  it("imports the example Expenses file, flags a blank paid-from, and leaves a second run unchanged", async () => {
    const filePath = path.join(process.cwd(), "examples/expenses.example.csv");
    const before = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM expenses WHERE source_key LIKE 'sheet_expenses:%'`,
    );
    const dry = await runExpenseImport(client, { filePath, mode: "dry_run", manageTransaction: false });
    assert.equal(dry.status, "finished");
    assert.equal(dry.mode, "dry_run");
    const none = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM expenses WHERE source_key LIKE 'sheet_expenses:%'`,
    );
    assert.equal(none.rows[0]?.count, before.rows[0]?.count);

    const applied = await runExpenseImport(client, {
      filePath,
      mode: "apply",
      manageTransaction: false,
      sourceName: "EXAMPLE: expenses file",
    });
    assert.equal(applied.status, "finished");
    assert.equal(applied.rowsImported, 3);
    assert.equal(applied.rowsToReview, 3);
    const meta = await client.query<{ source_key: string; paid: string | null }>(
      `SELECT source_key, paid_from_account_id::text AS paid
       FROM expenses WHERE source_key = 'sheet_expenses:2'`,
    );
    assert.equal(meta.rows[0]?.source_key, "sheet_expenses:2");
    assert.equal(meta.rows[0]?.paid, null);
    const taxKids = await client.query(
      `SELECT 1 FROM expenses WHERE parent_expense_id = (SELECT id FROM expenses WHERE source_key = 'sheet_expenses:2')`,
    );
    assert.equal(taxKids.rowCount, 0);
    const testRow = await client.query(`SELECT 1 FROM expenses WHERE source_key = 'sheet_expenses:5'`);
    assert.equal(testRow.rowCount, 0);
    const review = await client.query(
      `SELECT issue_code FROM import_review_items WHERE source_key IN ('sheet_expenses:2', 'sheet_expenses:4', 'sheet_expenses:5') ORDER BY source_key`,
    );
    assert.deepEqual(
      review.rows.map((row) => row.issue_code),
      ["paid_from_blank", "paid_from_blank", "test_row"],
    );

    const again = await runExpenseImport(client, {
      filePath,
      mode: "apply",
      manageTransaction: false,
      sourceName: "EXAMPLE: expenses file",
    });
    assert.equal(again.rowsUnchanged, 3);
    assert.equal(again.rowsImported, 0);
  });
});
