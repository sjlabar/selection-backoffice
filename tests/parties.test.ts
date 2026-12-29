import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { mapBillType, mapPartyHeaders, parsePartyImportArgs, planPartySheet, runPartyImport } from "../src/lib/import-parties";
import { parseCsv, type SheetRow } from "../src/lib/spreadsheet";
import {
  ageingBucket,
  balanceAfterCredit,
  creditLimitWarning,
  parsePartyFilters,
  qtyRateProblem,
  signedEffect,
} from "../src/lib/party-format";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("party formatting", () => {
  it("warns only when a credit sale would pass the limit", () => {
    assert.equal(creditLimitWarning(2100, 2000), "Credit limit se zyada ho raha hai");
    assert.equal(creditLimitWarning(2000, 2000), null);
    assert.equal(creditLimitWarning(9000, null), null);
    assert.equal(
      balanceAfterCredit({ currentBalance: 3450, net: 100, previousNet: 2450, editing: true }),
      1100,
    );
    assert.equal(signedEffect("cash_sale", 500), 0);
    assert.equal(signedEffect("credit_sale", 500), 500);
    assert.equal(signedEffect("payment", 500), -500);
  });

  it("ages open amounts and blocks a swapped qty and rate", () => {
    assert.equal(ageingBucket(0, 10), "not_due");
    assert.equal(ageingBucket(15, 10), "d1_15");
    assert.equal(ageingBucket(31, 10), "d31_60");
    assert.equal(ageingBucket(90, 10), "d61");
    assert.equal(ageingBucket(90, 0), null);
    assert.match(qtyRateProblem(2450, 1, 100, 100) ?? "", /above the limit/);
    assert.match(qtyRateProblem(50, 40, 1000, 10) ?? "", /swapped/);
    assert.match(qtyRateProblem(2, 50, 100, 100) ?? "", /below the minimum/);
    assert.equal(qtyRateProblem(2, 2450, 100, 100), null);
    assert.deepEqual(parsePartyFilters({ q: " cloth ", role: "supplier" }), { q: "cloth", role: "supplier" });
    assert.equal(parsePartyFilters({ role: "owner" }).role, null);
  });

  it("plans a local parties file and keeps dry run as the default", () => {
    const parsed = parsePartyImportArgs(["--file", "examples/parties.example.csv"]);
    assert.equal(parsed.ok && parsed.args.mode, "dry_run");
    assert.equal(mapBillType("Credit Sale"), "credit_sale");
    assert.equal(mapBillType("Cash"), "cash_sale");

    const text = readFileSync(path.join(process.cwd(), "examples/parties.example.csv"), "utf8");
    const matrix = parseCsv(text);
    const headers = matrix[0] ?? [];
    const mapped = mapPartyHeaders(headers);
    assert.equal(mapped.ok, true);
    if (!mapped.ok) return;
    const rows: SheetRow[] = matrix.slice(1).map((values, index) => {
      const cells: Record<string, string> = {};
      mapped.keys.forEach((key, cell) => {
        if (key) cells[key] = values[cell] ?? "";
      });
      return { sheetRow: index + 2, cells };
    });
    const plan = planPartySheet(rows.map((row) => ({ sheetRow: row.sheetRow, cells: row.cells })), { links: new Map() });
    assert.equal(plan.parties.length, 2);
    assert.equal(plan.bills.length, 4);
    assert.equal(plan.bills.filter((bill) => bill.reviewStatus === "possible_duplicate").length, 1);
    assert.equal(plan.parties.every((party) => party.outcome === "imported"), true);
    assert.equal(plan.bills.every((bill) => bill.outcome === "imported"), true);

    const swapped = planPartySheet(
      [
        {
          sheetRow: 2,
          cells: {
            kind: "bill",
            bill_no: "W-EX-swap",
            bill_date: "2026-11-18",
            bill_type: "credit_sale",
            party_code: "P-EX-010",
            sku: "SEL-9001A",
            qty: "2450",
            rate: "1",
          },
        },
      ],
      { links: new Map() },
    );
    assert.equal(swapped.bills[0]?.outcome, "review");
    assert.match(swapped.bills[0]?.detail ?? "", /above the limit|swapped/);
  });
});

describe("parties", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-party-test" });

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

  async function skuId(code: string): Promise<string> {
    const found = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = $1`, [code]);
    const id = found.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function accountId(code: string): Promise<string> {
    const found = await client.query<{ id: string }>(`SELECT id::text AS id FROM money_accounts WHERE code = $1`, [code]);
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

  async function saveBill(args: {
    type: string;
    date: string;
    partyId: string | null;
    walkIn?: string | null;
    amount?: string | null;
    lines?: unknown[];
    payments?: unknown[];
    actor: string;
    billNo?: string | null;
    postStock?: boolean;
    sourceKey?: string | null;
    review?: string;
    duplicateOf?: string | null;
    override?: boolean;
    reason?: string | null;
  }): Promise<string> {
    const saved = await client.query<{ id: string }>(
      `SELECT save_party_bill(
         NULL, $1::party_bill_type, $2::date, $3::bigint, $4, NULL,
         0, $5::numeric, 'test bill', $6::jsonb, $7::jsonb, $8::bigint,
         $9, $10, $11, $12::party_bill_review_status, $13::bigint, NULL, $14, $15
       )::text AS id`,
      [
        args.type,
        args.date,
        args.partyId,
        args.walkIn ?? null,
        args.amount ?? null,
        JSON.stringify(args.lines ?? []),
        JSON.stringify(args.payments ?? []),
        args.actor,
        args.billNo ?? null,
        args.sourceKey ?? null,
        args.postStock ?? true,
        args.review ?? "none",
        args.duplicateOf ?? null,
        args.override ?? false,
        args.reason ?? null,
      ],
    );
    const id = saved.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  it("derives the balance, keeps cash sales out, and ages the oldest amount first", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const sku = await skuId("SEL-9002B-1");
    const cash = await accountId("CASH");
    const party = await client.query<{ id: string }>(
      `SELECT save_party(
         NULL, 'P-TEST-1', 'Test Cloth', NULL, NULL, NULL, NULL, true, false,
         10000, NULL, 1000, DATE '2026-11-15', NULL, true, $1::bigint
       )::text AS id`,
      [accountant],
    );
    const partyId = party.rows[0]?.id;
    assert.ok(partyId);
    const line = [{ sku_id: sku, qty: 1, rate: "2000.00", below_cost_confirmed: false, rate_confirmed: true }];
    await saveBill({
      type: "credit_sale",
      date: "2026-11-20",
      partyId,
      lines: line,
      actor: accountant,
      billNo: "W-TEST-001",
    });
    await saveBill({
      type: "cash_sale",
      date: "2026-11-21",
      partyId,
      lines: [{ ...line[0], rate: "2100.00" }],
      payments: [{ money_account_id: cash, amount: "2100.00", is_offset: false }],
      actor: accountant,
      billNo: "W-TEST-002",
    });
    await saveBill({
      type: "return",
      date: "2026-11-22",
      partyId,
      lines: [{ ...line[0], rate: "2000.00", qty: 1 }],
      actor: accountant,
      billNo: "W-TEST-003",
    });
    // Return qty 1 at rate 2000. The sale was qty 1. Return of the whole sale.
    // Wait, return line qty 1 rate 2000 net 2000, credit was 2000. Then payment.
    await saveBill({
      type: "payment",
      date: "2026-11-23",
      partyId,
      amount: "300.00",
      payments: [{ money_account_id: cash, amount: "300.00", is_offset: false }],
      actor: accountant,
      billNo: "W-TEST-004",
    });

    const balance = await client.query<{ balance: string }>(
      `SELECT balance::text AS balance FROM party_balances WHERE party_id = $1`,
      [partyId],
    );
    // 1000 opening + 2000 credit − 2000 return − 300 payment. Cash sale is zero.
    assert.equal(balance.rows[0]?.balance, "700.00");

    const due = await client.query<{ due_date: string }>(
      `SELECT due_date::text AS due_date FROM party_bills WHERE bill_no = 'W-TEST-001'`,
    );
    assert.equal(due.rows[0]?.due_date, "2026-12-05");

    const open = await client.query<{ ref: string; open_amount: string }>(
      `SELECT ref, open_amount::text AS open_amount
       FROM party_open_items
       WHERE party_id = $1 AND open_amount > 0
       ORDER BY entry_date, ref`,
      [partyId],
    );
    // Payment and return (2300) clear the opening 1000 and 1300 of the credit. Credit open = 700.
    assert.deepEqual(
      open.rows.map((row) => row.ref),
      ["W-TEST-001"],
    );
    assert.equal(open.rows[0]?.open_amount, "700.00");

    const running = await client.query<{ running_balance: string }>(
      `SELECT running_balance::text AS running_balance
       FROM party_ledger WHERE party_id = $1 ORDER BY entry_date, entry_ts, ref`,
      [partyId],
    );
    assert.equal(running.rows.at(-1)?.running_balance, "700.00");
  });

  it("posts only the stock difference, blocks a swap, and voids back to zero", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const manager = await userId("manager.placeholder@selection.pk");
    const warehouse = await userId("dispatch.placeholder@selection.pk");
    const sku = await skuId("SEL-9002B-2");
    const wh = await client.query<{ id: string }>(`SELECT id::text AS id FROM stock_locations WHERE code = 'WH'`);
    await client.query(
      `SELECT post_stock_movement(
         p_sku_id => $1::bigint,
         p_location_id => $2::bigint,
         p_movement_type => 'purchase',
         p_qty => 10,
         p_source_type => 'manual',
         p_source_key => 'test:party:sel-9002b-2',
         p_actor => $3::bigint
       )`,
      [sku, wh.rows[0]?.id, accountant],
    );
    const party = await client.query<{ id: string }>(
      `SELECT save_party(
         NULL, 'P-TEST-2', 'Test Reseller', NULL, NULL, NULL, NULL, true, false,
         NULL, NULL, 0, NULL, NULL, true, $1::bigint
       )::text AS id`,
      [accountant],
    );
    const partyId = party.rows[0]?.id;
    assert.ok(partyId);
    const line = (qty: number, rate = "1800.00") => [
      { sku_id: sku, qty, rate, below_cost_confirmed: false, rate_confirmed: true },
    ];

    await expectDbError(
      `SELECT save_party_bill(
         NULL, 'credit_sale', DATE '2026-11-20', $1::bigint, NULL, NULL,
         0, NULL, NULL, $2::jsonb, '[]'::jsonb, $3::bigint
       )`,
      [partyId, JSON.stringify([{ sku_id: sku, qty: 2450, rate: "1" }]), accountant],
      /above the limit|swapped|below the minimum/,
    );
    await expectDbError(
      `SELECT save_party_bill(
         NULL, 'credit_sale', DATE '2026-11-20', $1::bigint, NULL, NULL,
         0, NULL, NULL, $2::jsonb, '[]'::jsonb, $3::bigint
       )`,
      [partyId, JSON.stringify(line(1, "900.00")), accountant],
      /below the SKU cost/,
    );
    await expectDbError(
      `SELECT save_party_bill(
         NULL, 'credit_sale', DATE '2026-11-20', $1::bigint, NULL, NULL,
         0, NULL, NULL, $2::jsonb, '[]'::jsonb, $3::bigint
       )`,
      [partyId, JSON.stringify(line(1)), warehouse],
      /only an accountant/,
    );

    const billId = await saveBill({
      type: "credit_sale",
      date: "2026-11-20",
      partyId,
      lines: line(1),
      actor: accountant,
      billNo: "W-TEST-010",
    });
    const posted = async () => {
      const rows = await client.query<{ qty: string }>(
        `SELECT coalesce(sum(m.qty), 0)::text AS qty
         FROM stock_movements AS m
         JOIN party_bill_lines AS l ON l.id = m.party_bill_line_id
         WHERE l.bill_id = $1`,
        [billId],
      );
      return rows.rows[0]?.qty;
    };
    assert.equal(await posted(), "-1");

    await client.query(
      `SELECT save_party_bill(
         $1::bigint, 'credit_sale', DATE '2026-11-20', $2::bigint, NULL, NULL,
         0, NULL, 'edited', $3::jsonb, '[]'::jsonb, $4::bigint
       )`,
      [billId, partyId, JSON.stringify([{ id: await lineId(billId), sku_id: sku, qty: 2, rate: "1800.00", below_cost_confirmed: false, rate_confirmed: true }]), manager],
    );
    assert.equal(await posted(), "-2");
    const versions = await client.query<{ keys: string }>(
      `SELECT count(DISTINCT m.source_key)::text AS keys
       FROM stock_movements AS m
       JOIN party_bill_lines AS l ON l.id = m.party_bill_line_id
       WHERE l.bill_id = $1`,
      [billId],
    );
    assert.equal(versions.rows[0]?.keys, "2");

    await expectDbError(
      `SELECT void_party_bill($1::bigint, 'no', $2::bigint)`,
      [billId, accountant],
      /only a manager or the owner/,
    );
    await client.query(`SELECT void_party_bill($1::bigint, 'wrong bill', $2::bigint)`, [billId, manager]);
    assert.equal(await posted(), "0");
    const audit = await client.query(
      `SELECT 1 FROM audit_log WHERE table_name = 'party_bills' AND row_id = $1 AND action = 'void'`,
      [billId],
    );
    assert.equal(audit.rowCount, 1);
  });

  async function lineId(billId: string): Promise<string> {
    const rows = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM party_bill_lines WHERE bill_id = $1 AND is_active`,
      [billId],
    );
    const id = rows.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  it("keeps a flagged bill out of the balance and does not post history stock", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const manager = await userId("manager.placeholder@selection.pk");
    const sku = await skuId("S10-9001C-1");
    const cash = await accountId("CASH");
    const before = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM stock_movements`);
    const original = await saveBill({
      type: "cash_sale",
      date: "2026-11-16",
      partyId: null,
      walkIn: "Walk in",
      lines: [{ sku_id: sku, qty: 1, rate: "2300.00", below_cost_confirmed: false, rate_confirmed: true }],
      payments: [{ money_account_id: cash, amount: "2300.00", is_offset: false }],
      actor: accountant,
      billNo: "W-TEST-020",
      postStock: false,
      sourceKey: "sheet_wholesale:W-TEST-020",
    });
    const flagged = await saveBill({
      type: "cash_sale",
      date: "2026-11-16",
      partyId: null,
      walkIn: "Walk in",
      lines: [{ sku_id: sku, qty: 1, rate: "2300.00", below_cost_confirmed: false, rate_confirmed: true }],
      payments: [{ money_account_id: cash, amount: "2300.00", is_offset: false }],
      actor: accountant,
      billNo: "CCS-TEST-020",
      postStock: false,
      sourceKey: "sheet_creditcash:CCS-TEST-020",
      review: "possible_duplicate",
      duplicateOf: original,
    });
    const after = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM stock_movements`);
    assert.equal(after.rows[0]?.count, before.rows[0]?.count);
    const review = await client.query(`SELECT 1 FROM party_bills_import_review WHERE flagged_bill_id = $1`, [flagged]);
    assert.equal(review.rowCount, 1);
    const diff = await client.query<{ diff: string }>(
      `SELECT diff_qty::text AS diff FROM party_bill_line_stock_diff WHERE bill_id = $1`,
      [flagged],
    );
    assert.equal(diff.rows[0]?.diff, "0");

    await client.query(`SELECT confirm_party_bill_distinct($1::bigint, 'separate sale', $2::bigint)`, [flagged, manager]);
    const still = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM stock_movements`);
    assert.equal(still.rows[0]?.count, before.rows[0]?.count);
    const status = await client.query<{ review_status: string }>(
      `SELECT review_status::text AS review_status FROM party_bills WHERE id = $1`,
      [flagged],
    );
    assert.equal(status.rows[0]?.review_status, "confirmed_distinct");
  });

  it("lets only the owner change an opening balance and links a supplier on an expense", async () => {
    const accountant = await userId("accountant.placeholder@selection.pk");
    const owner = await userId("owner.placeholder@selection.pk");
    const party = await client.query<{ id: string }>(
      `SELECT save_party(
         NULL, 'P-TEST-3', 'Test Mill', NULL, NULL, NULL, NULL, false, true,
         NULL, NULL, 0, NULL, NULL, true, $1::bigint
       )::text AS id`,
      [accountant],
    );
    const partyId = party.rows[0]?.id;
    assert.ok(partyId);
    await expectDbError(
      `SELECT set_party_opening($1::bigint, 50, DATE '2026-11-01', 'because', $2::bigint)`,
      [partyId, accountant],
      /only the owner/,
    );
    await client.query(`SELECT set_party_opening($1::bigint, -80, DATE '2026-11-01', 'we owe them', $2::bigint)`, [
      partyId,
      owner,
    ]);
    const balance = await client.query<{ balance: string }>(
      `SELECT balance::text AS balance FROM party_balances WHERE party_id = $1`,
      [partyId],
    );
    assert.equal(balance.rows[0]?.balance, "-80.00");

    const expense = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM expenses WHERE coalesce(notes, '') LIKE 'EXAMPLE:%' ORDER BY id LIMIT 1`,
    );
    const expenseId = expense.rows[0]?.id;
    assert.ok(expenseId);
    await client.query(`SELECT set_expense_vendor($1::bigint, $2::bigint, $3::bigint)`, [expenseId, partyId, accountant]);
    const linked = await client.query<{ vendor_id: string }>(
      `SELECT vendor_id::text AS vendor_id FROM expenses WHERE id = $1`,
      [expenseId],
    );
    assert.equal(linked.rows[0]?.vendor_id, partyId);

    const buyer = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM parties WHERE party_code = 'P-EX-001'`,
    );
    if (buyer.rows[0]?.id) {
      await expectDbError(
        `SELECT set_expense_vendor($1::bigint, $2::bigint, $3::bigint)`,
        [expenseId, buyer.rows[0].id, accountant],
        /supplier party/,
      );
    }
    await expectDbError(`DELETE FROM parties WHERE id = $1`, [partyId], /not deleted/);
  });

  it("imports the example parties file without stock, then leaves a second run unchanged", async () => {
    const before = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM stock_movements`);
    const filePath = path.join(process.cwd(), "examples/parties.example.csv");
    const first = await runPartyImport(client, { filePath, mode: "dry_run", manageTransaction: false });
    assert.equal(first.status, "finished");
    assert.equal(first.mode, "dry_run");
    const none = await client.query(`SELECT 1 FROM parties WHERE party_code = 'P-EX-010'`);
    assert.equal(none.rowCount, 0);

    const applied = await runPartyImport(client, { filePath, mode: "apply", manageTransaction: false });
    assert.equal(applied.rowsImported, 6);
    const balance = await client.query<{ balance: string }>(
      `SELECT balance::text AS balance FROM party_balances WHERE party_code = 'P-EX-010'`,
    );
    assert.equal(balance.rows[0]?.balance, "2950.00");
    const flagged = await client.query(
      `SELECT 1 FROM party_bills_import_review WHERE flagged_bill_no = 'CCS-EX-9103'`,
    );
    assert.equal(flagged.rowCount, 1);
    const after = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM stock_movements`);
    assert.equal(after.rows[0]?.count, before.rows[0]?.count);

    const again = await runPartyImport(client, { filePath, mode: "apply", manageTransaction: false });
    assert.equal(again.rowsUnchanged, 6);
    assert.equal(again.rowsImported, 0);
  });

  it("applies walk-in cash sales, skips a zero received amount, and sets OPENING balances", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "selection-party-"));
    const partiesPath = path.join(dir, "parties.example.csv");
    await writeFile(
      partiesPath,
      "Party ID,Party Name\nP-WALK-1,Walk House\n",
    );
    const parties = await runPartyImport(client, {
      filePath: partiesPath,
      mode: "apply",
      manageTransaction: false,
      sourceName: "EXAMPLE: walk parties",
    });
    assert.equal(parties.status, "finished");

    const wholesalePath = path.join(dir, "wholesale.example.csv");
    await writeFile(
      wholesalePath,
      [
        "Bill No,Bill Date,Bill Type,Party ID,Party Name,SKU,Qty,Rate,Payment Method,Received Now,Net Amount",
        "OPENING,2026-08-01,Opening,P-WALK-1,Walk House,,,,,,1500",
        "W-WALK-001,2026-11-16,Cash Sale,,Cash customer,SEL-9001A,1,2000,Cash,2000,2000",
        "W-WALK-002,2026-12-02,Credit Sale,P-WALK-1,Walk House,SEL-9001A,1,2450,Cash,0,2450",
      ].join("\n") + "\n",
    );

    const dry = await runPartyImport(client, {
      filePath: wholesalePath,
      mode: "dry_run",
      manageTransaction: false,
      sourceName: "EXAMPLE: walk wholesale",
    });
    assert.equal(dry.status, "finished");
    assert.equal(dry.rowsToReview, 0);
    const none = await client.query(`SELECT 1 FROM party_bills WHERE bill_no = 'W-WALK-001'`);
    assert.equal(none.rowCount, 0);

    const applied = await runPartyImport(client, {
      filePath: wholesalePath,
      mode: "apply",
      manageTransaction: false,
      sourceName: "EXAMPLE: walk wholesale",
    });
    assert.equal(applied.status, "finished");
    const walkIn = await client.query<{ walk_in_name: string; party_id: string | null }>(
      `SELECT walk_in_name, party_id::text AS party_id FROM party_bills WHERE bill_no = 'W-WALK-001'`,
    );
    assert.equal(walkIn.rows[0]?.walk_in_name, "Cash customer");
    assert.equal(walkIn.rows[0]?.party_id, null);
    const pays = await client.query(`SELECT 1 FROM party_bill_payments WHERE bill_id = (SELECT id FROM party_bills WHERE bill_no = 'W-WALK-002')`);
    assert.equal(pays.rowCount, 0);
    const opening = await client.query<{ opening_balance: string }>(
      `SELECT opening_balance::text AS opening_balance FROM parties WHERE party_code = 'P-WALK-1'`,
    );
    assert.equal(opening.rows[0]?.opening_balance, "1500.00");
  });

  it("stores a CreditCash bill with no payment method as possible_duplicate", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "selection-ccs-"));
    const originalPath = path.join(dir, "cash.example.csv");
    await writeFile(
      originalPath,
      [
        "Bill No,Bill Date,Bill Type,Party ID,Party Name,SKU,Qty,Rate,Payment Method,Received Now,Net Amount",
        "W-CCS-001,2026-11-16,Cash Sale,,Cash customer,SEL-9001A,1,2000,Cash,2000,2000",
      ].join("\n") + "\n",
    );
    const original = await runPartyImport(client, {
      filePath: originalPath,
      mode: "apply",
      manageTransaction: false,
      sourceName: "EXAMPLE: ccs original",
    });
    assert.equal(original.status, "finished");

    const creditPath = path.join(dir, "creditcash.example.csv");
    await writeFile(
      creditPath,
      ["Date,Customer,SKU,Qty,Rate,Received Now", "2026-11-16,Cash customer,SEL-9001A,1,2000,2000"].join("\n") + "\n",
    );
    const dry = await runPartyImport(client, {
      filePath: creditPath,
      mode: "dry_run",
      manageTransaction: false,
      sourceName: "EXAMPLE: ccs unpaid",
    });
    assert.equal(dry.status, "finished");
    const none = await client.query(`SELECT 1 FROM party_bills WHERE bill_no LIKE 'CCS-%' AND source_key LIKE 'sheet_creditcash:%' AND walk_in_name = 'Cash customer' AND bill_date = DATE '2026-11-16' AND net_amount = 2000`);
    assert.equal(none.rowCount, 0);

    const applied = await runPartyImport(client, {
      filePath: creditPath,
      mode: "apply",
      manageTransaction: false,
      sourceName: "EXAMPLE: ccs unpaid",
    });
    assert.equal(applied.status, "finished");
    const stored = await client.query<{ bill_no: string; review_status: string; pays: string }>(
      `SELECT b.bill_no, b.review_status::text AS review_status,
              (SELECT count(*)::text FROM party_bill_payments AS p WHERE p.bill_id = b.id) AS pays
       FROM party_bills AS b
       WHERE b.source_key LIKE 'sheet_creditcash:%' AND b.walk_in_name = 'Cash customer' AND b.bill_date = DATE '2026-11-16'`,
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0]?.review_status, "possible_duplicate");
    assert.equal(stored.rows[0]?.pays, "0");
    const review = await client.query<{ detail: string }>(
      `SELECT detail FROM import_review_items WHERE source_name = 'EXAMPLE: ccs unpaid' AND issue_code = 'possible_duplicate'`,
    );
    assert.match(review.rows[0]?.detail ?? "", /Stored as CCS-/);
    assert.match(review.rows[0]?.detail ?? "", /payment is left for a person to confirm/);

    const again = await runPartyImport(client, {
      filePath: creditPath,
      mode: "apply",
      manageTransaction: false,
      sourceName: "EXAMPLE: ccs unpaid",
    });
    assert.equal(again.rowsUnchanged, 1);
  });
});
