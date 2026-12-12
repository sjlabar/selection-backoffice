import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { parseSkuImportArgs } from "../src/lib/import-run";
import {
  addDraftLine,
  approveCountSession,
  classifyCountedQty,
  createDraftSession,
  mapOpeningHeaders,
  planOpeningCount,
  submitCountSession,
  runOpeningStockImport,
  type OpeningPlanCatalog,
} from "../src/lib/opening-stock";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;
const EXAMPLE_CSV = path.join(process.cwd(), "examples", "opening-stock.example.csv");

function catalog(overrides: Partial<OpeningPlanCatalog> = {}): OpeningPlanCatalog {
  return {
    sourceName: "EXAMPLE: unit",
    skus: [
      { id: "1", skuCode: "SEL-9101A", status: "active" },
      { id: "2", skuCode: "SEL-9102B-1", status: "active" },
      { id: "3", skuCode: "SEL-9103C", status: "discontinued" },
    ],
    aliases: [{ skuId: "1", aliasNorm: "SEL 9101 A" }],
    locations: [
      { id: "10", code: "WH" },
      { id: "11", code: "DMG" },
    ],
    onHand: [{ skuId: "1", locationCode: "WH", qty: 4, movementCount: 2 }],
    links: new Map(),
    example: true,
    includeMissing: true,
    ...overrides,
  };
}

function line(partial: {
  sheetRow: number;
  skuText: string;
  locationText?: string;
  qtyText: string;
  sourceKey?: string;
}) {
  return {
    sheetRow: partial.sheetRow,
    sourceKey: partial.sourceKey ?? `sheet_opening:EXAMPLE: unit:r${partial.sheetRow}`,
    skuText: partial.skuText,
    locationText: partial.locationText ?? "WH",
    qtyText: partial.qtyText,
  };
}

describe("opening stock planning", () => {
  it("classifies counted quantities", () => {
    assert.equal(classifyCountedQty("").kind, "blank");
    assert.equal(classifyCountedQty("  ").kind, "blank");
    assert.deepEqual(classifyCountedQty("0"), { kind: "zero" });
    assert.deepEqual(classifyCountedQty("-34"), { kind: "negative" });
    assert.deepEqual(classifyCountedQty("6"), { kind: "positive", qty: 6 });
    assert.deepEqual(classifyCountedQty("+1,200"), { kind: "positive", qty: 1200 });
    assert.equal(classifyCountedQty("2 / 1 lot").kind, "mixed");
    assert.equal(classifyCountedQty("12 pcs").kind, "mixed");
    assert.equal(classifyCountedQty("abc").kind, "non_numeric");
    assert.equal(classifyCountedQty("1.5").kind, "non_numeric");
  });

  it("requires SKU and quantity columns and treats location as optional", () => {
    assert.equal(mapOpeningHeaders(["SKU", "Quantity"]).ok, true);
    assert.equal(mapOpeningHeaders(["Code", "Counted qty", "Location"]).ok, true);
    const missing = mapOpeningHeaders(["SKU"]);
    assert.equal(missing.ok, false);
  });

  it("keeps dry run as the default", () => {
    const parsed = parseSkuImportArgs(["--file", "counts.csv"]);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.args.mode, "dry_run");
    const applied = parseSkuImportArgs(["--file", "counts.csv", "--apply"]);
    assert.equal(applied.ok, true);
    if (applied.ok) assert.equal(applied.args.mode, "apply");
  });

  it("sends bad rows to review and does not invent a SKU", () => {
    const planned = planOpeningCount(
      [
        line({ sheetRow: 2, skuText: "SEL-9102B-1", qtyText: "6" }),
        line({ sheetRow: 3, skuText: "SEL-9101A", qtyText: "9" }),
        line({ sheetRow: 4, skuText: "sel 9101 a", qtyText: "1" }),
        line({ sheetRow: 5, skuText: "EXAMPLE: SEL-1032B", qtyText: "-2442" }),
        line({ sheetRow: 6, skuText: "EXAMPLE: SEL-1020D-1", qtyText: "" }),
        line({ sheetRow: 7, skuText: "EXAMPLE: not-a-code", qtyText: "2" }),
        line({ sheetRow: 8, skuText: "SEL-1032B", qtyText: "2" }),
        line({ sheetRow: 9, skuText: "SEL-9102B-1", locationText: "DMG", qtyText: "2 / 1 lot" }),
        line({ sheetRow: 10, skuText: "EXAMPLE: nope", locationText: "NO-LOC", qtyText: "3" }),
        line({ sheetRow: 11, skuText: "SEL-9101A", qtyText: "4" }),
      ],
      catalog(),
    );

    const byKey = new Map(planned.map((row) => [row.sourceKey, row]));
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r2")?.disposition, "opening");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r2")?.skuId, "2");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r3")?.issue, "duplicate_line");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r4")?.issue, "duplicate_line");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r4")?.skuId, "1");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r5")?.issue, "negative_qty");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r5")?.queueReason, "bad_format");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r6")?.issue, "blank_qty");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r7")?.issue, "sku_not_matched");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r7")?.queueReason, "bad_format");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r7")?.skuId, null);
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r8")?.issue, "sku_not_matched");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r8")?.queueReason, "not_in_sku_master");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r9")?.issue, "mixed_cell");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r10")?.issue, "unknown_location");
    assert.equal(byKey.get("sheet_opening:EXAMPLE: unit:r11")?.issue, "duplicate_line");

    const missing = planned.filter((row) => row.issue === "not_counted");
    assert.deepEqual(
      missing.map((row) => `${row.skuText}@${row.locationText}`),
      ["SEL-9101A@DMG"],
    );
    assert.equal(
      planned.some((row) => row.skuText === "SEL-9103C"),
      false,
    );
    assert.ok(planned.every((row) => row.skuId !== "created"));
  });

  it("keeps a zero count in review and matches a count that equals on hand", () => {
    const zero = planOpeningCount(
      [line({ sheetRow: 2, skuText: "SEL-9102B-1", qtyText: "0" })],
      catalog({ includeMissing: false }),
    );
    assert.equal(zero[0]?.issue, "zero_qty");
    assert.equal(zero[0]?.disposition, "review");

    const matched = planOpeningCount(
      [line({ sheetRow: 2, skuText: "SEL-9101A", qtyText: "4" })],
      catalog({ includeMissing: false }),
    );
    assert.equal(matched[0]?.disposition, "matched");
    assert.equal(matched[0]?.differenceQty, 0);
    assert.equal(matched[0]?.onHandQty, 4);
  });

  it("asks for an adjustment when the location already has movements", () => {
    const planned = planOpeningCount(
      [line({ sheetRow: 2, skuText: "SEL-9101A", qtyText: "9" })],
      catalog({ includeMissing: false }),
    );
    assert.equal(planned[0]?.disposition, "adjustment");
    assert.equal(planned[0]?.differenceQty, 5);
    assert.match(planned[0]?.detail ?? "", /second opening balance is not posted/);
  });

  it("flags an active SKU with no count at a location in the file", () => {
    const planned = planOpeningCount(
      [line({ sheetRow: 2, skuText: "SEL-9102B-1", qtyText: "3" })],
      catalog(),
    );
    const missing = planned.filter((row) => row.issue === "not_counted");
    assert.deepEqual(
      missing.map((row) => row.skuText).sort(),
      ["SEL-9101A"],
    );
    assert.equal(missing[0]?.locationText, "WH");
    assert.equal(
      planned.some((row) => row.skuText === "SEL-9103C"),
      false,
    );
  });

  it("marks a repeat of the same cells as unchanged", () => {
    const sourceKey = "sheet_opening:EXAMPLE: unit:r2";
    const first = planOpeningCount([line({ sheetRow: 2, skuText: "SEL-9102B-1", qtyText: "6" })], catalog());
    const hash = first[0]?.contentSha256 ?? "";
    const second = planOpeningCount(
      [line({ sheetRow: 2, skuText: "SEL-9102B-1", qtyText: "6" })],
      catalog({ links: new Map([[sourceKey, hash]]), includeMissing: false }),
    );
    assert.equal(second[0]?.outcome, "unchanged");
    const changed = planOpeningCount(
      [line({ sheetRow: 2, skuText: "SEL-9102B-1", qtyText: "7" })],
      catalog({ links: new Map([[sourceKey, hash]]), includeMissing: false }),
    );
    assert.equal(changed[0]?.outcome, "changed");
  });
});

describe("opening stock import", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-opening-stock-test" });
  let directory = "";

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "selection-opening-"));
    await client.connect();
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    await client.query("BEGIN");
    await client.query("SAVEPOINT clean");
  });

  afterEach(async () => {
    await client.query("ROLLBACK TO SAVEPOINT clean");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function count(table: string): Promise<number> {
    const result = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
    return result.rows[0]?.n ?? 0;
  }

  async function userId(email: string): Promise<string> {
    const result = await client.query<{ id: string }>("SELECT id::text AS id FROM users WHERE email = $1", [email]);
    const id = result.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  it("dry run writes the report and does not touch stock, reviews, or sessions", async () => {
    const sessions = await count("stock_count_sessions");
    const reviews = await count("stock_opening_review");
    const movements = await count("stock_movements");
    const skus = await count("skus");
    const syncs = await count("shopify_inventory_sync");
    const result = await runOpeningStockImport(client, {
      filePath: EXAMPLE_CSV,
      mode: "dry_run",
      manageTransaction: false,
    });
    assert.equal(result.status, "finished");
    assert.equal(result.mode, "dry_run");
    assert.equal(result.rowsRead, 15);
    assert.equal(result.rowsImported, 3);
    assert.equal(result.rowsToReview, 12);
    assert.equal(result.report?.checks.opening, 2);
    assert.equal(result.report?.checks.adjustment, 1);
    assert.equal(result.report?.checks.duplicate_line, 2);
    assert.equal(result.report?.checks.negative_qty, 1);
    assert.equal(result.report?.checks.blank_qty, 1);
    assert.equal(result.report?.checks.zero_qty, 1);
    assert.equal(result.report?.checks.mixed_cell, 1);
    assert.equal(result.report?.checks.sku_not_matched, 1);
    assert.equal(result.report?.checks.unknown_location, 1);
    assert.equal(result.report?.checks.not_counted, 4);
    assert.equal(result.report?.totals.pieces_opening, 7);
    assert.equal(result.sessionId, null);
    assert.equal(await count("stock_count_sessions"), sessions);
    assert.equal(await count("stock_opening_review"), reviews);
    assert.equal(await count("stock_movements"), movements);
    assert.equal(await count("skus"), skus);
    assert.equal(await count("shopify_inventory_sync"), syncs);
  });

  it("apply saves a submitted count and approval posts once", async () => {
    const movementsBefore = await count("stock_movements");
    const skusBefore = await count("skus");
    const syncsBefore = await count("shopify_inventory_sync");
    const onHand = await client.query<{ qty: number }>(`
      SELECT coalesce(sum(m.qty), 0)::int AS qty
      FROM stock_movements AS m
      JOIN skus AS s ON s.id = m.sku_id
      JOIN stock_locations AS l ON l.id = m.location_id
      WHERE s.sku_code = 'SEL-9002B-1'
        AND l.code = 'WH'
        AND (m.approval_status IS NULL OR m.approval_status = 'approved')
    `);
    const whBefore = onHand.rows[0]?.qty ?? 0;

    const first = await runOpeningStockImport(client, {
      filePath: EXAMPLE_CSV,
      mode: "apply",
      manageTransaction: false,
    });
    assert.equal(first.status, "finished");
    assert.ok(first.sessionId);
    assert.equal(await count("stock_movements"), movementsBefore);
    assert.equal(await count("skus"), skusBefore);
    assert.equal(await count("shopify_inventory_sync"), syncsBefore);

    const session = await client.query<{ status: string; source_name: string }>(
      `SELECT status::text, source_name FROM stock_count_sessions WHERE id = $1::bigint`,
      [first.sessionId],
    );
    assert.equal(session.rows[0]?.status, "submitted");
    assert.equal(session.rows[0]?.source_name, "EXAMPLE: Physical count");

    const issues = await client.query<{ issue: string; n: number }>(`
      SELECT issue::text, count(*)::int AS n
      FROM stock_opening_review
      WHERE source_key LIKE 'sheet_opening:EXAMPLE: Physical count:%'
         OR source_key LIKE 'opening:not-counted:EXAMPLE: Physical count:%'
      GROUP BY issue
      ORDER BY issue
    `);
    assert.deepEqual(
      issues.rows,
      [
        { issue: "blank_qty", n: 1 },
        { issue: "duplicate_line", n: 2 },
        { issue: "mixed_cell", n: 1 },
        { issue: "negative_qty", n: 1 },
        { issue: "not_counted", n: 4 },
        { issue: "sku_not_matched", n: 1 },
        { issue: "unknown_location", n: 1 },
        { issue: "zero_qty", n: 1 },
      ],
    );

    const queued = await client.query<{ raw_text: string; reason: string }>(`
      SELECT raw_text, reason::text
      FROM sku_review_queue
      WHERE raw_text IN (
        'EXAMPLE: SEL-1032B',
        'EXAMPLE: SEL-1020D-1',
        'EXAMPLE: not-a-code',
        'EXAMPLE: nope'
      )
    `);
    assert.deepEqual(
      queued.rows.sort((a, b) => (a.raw_text < b.raw_text ? -1 : a.raw_text > b.raw_text ? 1 : 0)),
      [
        { raw_text: "EXAMPLE: SEL-1020D-1", reason: "bad_format" },
        { raw_text: "EXAMPLE: SEL-1032B", reason: "bad_format" },
        { raw_text: "EXAMPLE: nope", reason: "bad_format" },
        { raw_text: "EXAMPLE: not-a-code", reason: "bad_format" },
      ],
    );

    const second = await runOpeningStockImport(client, {
      filePath: EXAMPLE_CSV,
      mode: "apply",
      manageTransaction: false,
    });
    assert.equal(second.rowsUnchanged, 15);
    assert.equal(second.rowsImported, 0);
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(await count("stock_movements"), movementsBefore);

    const warehouse = await userId("dispatch.placeholder@selection.pk");
    await client.query("SAVEPOINT expect_error");
    let blocked = false;
    try {
      await approveCountSession(client, { sessionId: first.sessionId ?? "", actorId: warehouse });
    } catch (error) {
      blocked = true;
      assert.ok(error instanceof Error);
      assert.match(error.message, /only a manager or the owner/);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT expect_error");
    }
    assert.equal(blocked, true);

    const manager = await userId("manager.placeholder@selection.pk");
    await approveCountSession(client, { sessionId: first.sessionId ?? "", actorId: manager });
    assert.equal(await count("stock_movements"), movementsBefore + 3);

    const posted = await client.query<{ sku_code: string; location: string; movement_type: string; qty: number; approval_status: string | null; source_key: string }>(`
      SELECT s.sku_code, l.code AS location, m.movement_type::text, m.qty, m.approval_status::text, m.source_key
      FROM stock_movements AS m
      JOIN skus AS s ON s.id = m.sku_id
      JOIN stock_locations AS l ON l.id = m.location_id
      WHERE m.source_ref = 'EXAMPLE: Physical count'
      ORDER BY s.sku_code, l.code, m.movement_type
    `);
    assert.deepEqual(
      posted.rows.map((row) => ({
        sku_code: row.sku_code,
        location: row.location,
        movement_type: row.movement_type,
        qty: row.qty,
        approval_status: row.approval_status,
      })),
      [
        {
          sku_code: "S10-9001C-2",
          location: "WH",
          movement_type: "opening_balance",
          qty: 6,
          approval_status: null,
        },
        {
          sku_code: "SEL-9002B-1",
          location: "DMG",
          movement_type: "opening_balance",
          qty: 1,
          approval_status: null,
        },
        {
          sku_code: "SEL-9002B-1",
          location: "WH",
          movement_type: "adjustment",
          qty: 9 - whBefore,
          approval_status: "pending",
        },
      ],
    );
    assert.ok(posted.rows.every((row) => row.source_key.startsWith("opening:count:") || row.source_key.startsWith("count:")));

    const openings = await client.query<{ n: number }>(`
      SELECT count(*)::int AS n
      FROM stock_movements AS m
      JOIN skus AS s ON s.id = m.sku_id
      JOIN stock_locations AS l ON l.id = m.location_id
      WHERE s.sku_code = 'SEL-9001A' AND l.code = 'WH' AND m.movement_type = 'opening_balance'
    `);
    assert.equal(openings.rows[0]?.n, 1);

    await approveCountSession(client, { sessionId: first.sessionId ?? "", actorId: manager });
    assert.equal(await count("stock_movements"), movementsBefore + 3);

    const again = await runOpeningStockImport(client, {
      filePath: EXAMPLE_CSV,
      mode: "apply",
      manageTransaction: false,
    });
    assert.equal(again.rowsUnchanged, 15);
    assert.equal(await count("stock_movements"), movementsBefore + 3);
    assert.equal(await count("shopify_inventory_sync"), syncsBefore);

    const sync = await client.query<{ value: string }>(
      `SELECT value FROM app_settings WHERE key = 'shopify_inventory_sync_enabled'`,
    );
    assert.equal(sync.rows[0]?.value, "false");
    await client.query("SAVEPOINT expect_error");
    let syncBlocked = false;
    try {
      await client.query(`UPDATE app_settings SET value = 'true' WHERE key = 'shopify_inventory_sync_enabled'`);
    } catch (error) {
      syncBlocked = true;
      assert.ok(error instanceof Error);
      assert.match(error.message, /opening-stock review/);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT expect_error");
    }
    assert.equal(syncBlocked, true);
  });

  it("does not post a changed file again after approval", async () => {
    const filePath = path.join(directory, "opening-changed.csv");
    await writeFile(
      filePath,
      "SKU,Location,Quantity\nS10-9001C-2,WH,6\n",
    );
    const snapshot = new Date("2026-12-10T04:00:00.000Z");
    const applied = await runOpeningStockImport(client, {
      filePath,
      mode: "apply",
      sourceName: "EXAMPLE: changed opening",
      snapshotTakenAt: snapshot,
      manageTransaction: false,
    });
    const manager = await userId("manager.placeholder@selection.pk");
    await approveCountSession(client, { sessionId: applied.sessionId ?? "", actorId: manager });
    const before = await count("stock_movements");
    await writeFile(filePath, "SKU,Location,Quantity\nS10-9001C-2,WH,8\n");
    const changed = await runOpeningStockImport(client, {
      filePath,
      mode: "apply",
      sourceName: "EXAMPLE: changed opening",
      snapshotTakenAt: snapshot,
      manageTransaction: false,
    });
    assert.equal(changed.rowsChanged, 1);
    assert.equal(await count("stock_movements"), before);
    const qty = await client.query<{ qty: number }>(`
      SELECT m.qty
      FROM stock_movements AS m
      JOIN skus AS s ON s.id = m.sku_id
      WHERE s.sku_code = 'S10-9001C-2' AND m.movement_type = 'opening_balance' AND m.source_ref = 'EXAMPLE: changed opening'
    `);
    assert.equal(qty.rows[0]?.qty, 6);
  });

  it("keeps a screen draft off stock until a manager approves it", async () => {
    const warehouse = await userId("dispatch.placeholder@selection.pk");
    const manager = await userId("manager.placeholder@selection.pk");
    const movementsBefore = await count("stock_movements");
    const reviewsBefore = await count("stock_opening_review");
    const sessionId = await createDraftSession(client, {
      actorId: warehouse,
      example: true,
      notes: "EXAMPLE: screen count",
    });
    await addDraftLine(client, { sessionId, skuText: "S10-9001C-2", locationCode: "WH", qtyText: "6" });
    await addDraftLine(client, { sessionId, skuText: "EXAMPLE: nope", locationCode: "WH", qtyText: "-3" });
    await addDraftLine(client, { sessionId, skuText: "S10-9001C-2", locationCode: "WH", qtyText: "4" });
    assert.equal(await count("stock_movements"), movementsBefore);
    assert.equal(await count("stock_opening_review"), reviewsBefore);

    const draftLines = await client.query<{ sku_text: string; issue: string | null; disposition: string }>(
      `SELECT sku_text, issue::text, disposition::text
       FROM stock_count_lines WHERE session_id = $1::bigint ORDER BY sheet_row`,
      [sessionId],
    );
    assert.equal(draftLines.rows.filter((row) => row.issue === "duplicate_line").length, 2);
    assert.equal(draftLines.rows.filter((row) => row.issue === "negative_qty").length, 1);

    await submitCountSession(client, { sessionId, actorId: warehouse });
    assert.equal(await count("stock_movements"), movementsBefore);
    const openReviews = await count("stock_opening_review");
    assert.ok(openReviews > reviewsBefore);

    await client.query("SAVEPOINT expect_error");
    let blocked = false;
    try {
      await approveCountSession(client, { sessionId, actorId: warehouse });
    } catch (error) {
      blocked = true;
      assert.ok(error instanceof Error);
      assert.match(error.message, /only a manager or the owner/);
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT expect_error");
    }
    assert.equal(blocked, true);
    assert.equal(await count("stock_movements"), movementsBefore);

    await approveCountSession(client, { sessionId, actorId: manager });
    assert.equal(await count("stock_movements"), movementsBefore);
    const status = await client.query<{ status: string }>(
      `SELECT status::text FROM stock_count_sessions WHERE id = $1::bigint`,
      [sessionId],
    );
    assert.equal(status.rows[0]?.status, "approved");
  });
});
