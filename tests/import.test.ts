import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { parseSkuImportArgs } from "../src/lib/import-run";
import { buildSkuReport, mapSkuHeaders, parseMoney, planSkuSheet, runSkuImport } from "../src/lib/import-skus";
import { ImportFileError, assertLocalExportPath, parseCsv, parseTabularBytes } from "../src/lib/spreadsheet";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

const EXAMPLE_CSV = path.join(process.cwd(), "examples", "sku-master.example.csv");

function crc32(buf: Buffer): number {
  let crc = ~0;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function buildXlsx(entries: { name: string; data: string }[], method: 0 | 8): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const raw = Buffer.from(entry.data);
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, compressed);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  return Buffer.concat([localBuf, centralBuf, eocd]);
}

function skuWorkbook(sku: string, quantity: string, cost: string): Buffer {
  const shared = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>SKU</t></si>
  <si><t>Quantity</t></si>
  <si><t>Cost Price</t></si>
  <si><t>${sku}</t></si>
</sst>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>3</v></c>
      <c r="B2" t="inlineStr"><is><t>${quantity}</t></is></c>
      <c r="C2"><v>${cost}</v></c>
    </row>
  </sheetData>
</worksheet>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;
  return buildXlsx(
    [
      { name: "xl/workbook.xml", data: workbook },
      { name: "xl/_rels/workbook.xml.rels", data: rels },
      { name: "xl/sharedStrings.xml", data: shared },
      { name: "xl/worksheets/sheet1.xml", data: sheet },
    ],
    8,
  );
}

describe("import file rules", () => {
  it("rejects a URL and accepts only a local path", () => {
    assert.throws(
      () => assertLocalExportPath("https://docs.google.com/spreadsheets/d/abc"),
      ImportFileError,
    );
    assert.throws(() => assertLocalExportPath("file:///tmp/skus.csv"), ImportFileError);
    const resolved = assertLocalExportPath("examples/sku-master.example.csv");
    assert.equal(resolved.endsWith(`${path.sep}examples${path.sep}sku-master.example.csv`), true);
  });

  it("parses quoted CSV cells and an xlsx sheet", () => {
    assert.deepEqual(parseCsv('SKU,Quantity,Cost Price\n"SEL-9101A","4","1,500.00"\n'), [
      ["SKU", "Quantity", "Cost Price"],
      ["SEL-9101A", "4", "1,500.00"],
    ]);
    const parsed = parseTabularBytes("sample.xlsx", skuWorkbook("SEL-9109K", "1", "1500"));
    assert.deepEqual(parsed.rows, [
      { sheetRow: 2, cells: { SKU: "SEL-9109K", Quantity: "1", "Cost Price": "1500" } },
    ]);
    assert.equal(parsed.sha256.length, 64);
  });

  it("reads uncompressed xlsx entries too", () => {
    const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>SKU</t></is></c><c r="B1" t="inlineStr"><is><t>Quantity</t></is></c><c r="C1" t="inlineStr"><is><t>Cost Price</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>SEL-9109K</t></is></c><c r="B2" t="inlineStr"><is><t>1</t></is></c><c r="C2" t="inlineStr"><is><t>1500</t></is></c></row></sheetData></worksheet>`;
    const workbook = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
    const bytes = buildXlsx(
      [
        { name: "xl/workbook.xml", data: workbook },
        { name: "xl/_rels/workbook.xml.rels", data: rels },
        { name: "xl/worksheets/sheet1.xml", data: sheet },
      ],
      0,
    );
    const parsed = parseTabularBytes("plain.xlsx", bytes);
    assert.equal(parsed.rows[0]?.cells.SKU, "SEL-9109K");
  });

  it("defaults to dry run and requires an explicit apply flag", () => {
    const dry = parseSkuImportArgs(["--", "--file", "examples/sku-master.example.csv"]);
    assert.equal(dry.ok && dry.args.mode, "dry_run");
    const apply = parseSkuImportArgs(["--file", "examples/sku-master.example.csv", "--apply"]);
    assert.equal(apply.ok && apply.args.mode, "apply");
    const both = parseSkuImportArgs(["--file", "a.csv", "--apply", "--dry-run"]);
    assert.equal(both.ok, false);
    assert.deepEqual(parseMoney("1,650.5"), { ok: true, amount: "1650.50" });
    assert.equal(parseMoney("").ok, false);
    assert.equal(parseMoney("-5").ok, false);
    assert.deepEqual(mapSkuHeaders(["SKU", "Quantity", "Cost Price"]).ok, true);
  });
});

describe("SKU sheet decisions", () => {
  const empty = { skuCodes: new Set<string>(), colourShapes: new Map(), links: new Map<string, string>(), example: true };

  function plan(csv: string) {
    const table = parseTabularBytes("sample.example.csv", Buffer.from(csv));
    const headers = mapSkuHeaders(table.headers);
    assert.equal(headers.ok, true);
    if (!headers.ok) throw new Error("headers");
    const rows = table.rows.map((row) => ({
      sheetRow: row.sheetRow,
      sku: row.cells[headers.sku] ?? "",
      quantity: row.cells[headers.quantity] ?? "",
      cost: row.cells[headers.cost] ?? "",
      cells: row.cells,
    }));
    return planSkuSheet(rows, empty);
  }

  it("sends blank, SKU missing, and bad text to review and does not treat them as SKUs", () => {
    const rows = plan("SKU,Quantity,Cost Price\nEXAMPLE: SKU missing,1,100\nEXAMPLE: not-a-code,1,100\n,1,100\nSEL-9101A-0,1,100\n");
    assert.deepEqual(
      rows.map((row) => [row.queueReason, row.outcome, row.parsed]),
      [
        ["blank_or_missing", "review", null],
        ["bad_format", "review", null],
        ["blank_or_missing", "review", null],
        ["bad_format", "review", null],
      ],
    );
    assert.equal(rows[2]?.queueText, "EXAMPLE: (blank)");
  });

  it("flags a single-colour SKU that shares a product with numbered colours, and keeps both", () => {
    const rows = plan("SKU,Quantity,Cost Price\nSEL-9103C,1,100\nSEL-9103C-1,1,100\n");
    assert.equal(rows.every((row) => row.outcome === "imported_with_flag"), true);
    assert.equal(rows.every((row) => row.issueCodes.includes("mixed_colour_numbering")), true);
    assert.equal(rows[0]?.parsed?.skuCode, "SEL-9103C");
    assert.equal(rows[1]?.parsed?.colourNo, 1);
  });

  it("treats a repeated source key with the same content as unchanged and a different cost as changed", () => {
    const csv = "SKU,Quantity,Cost Price\nSEL-9107H,1,1500\n";
    const first = plan(csv);
    assert.equal(first[0]?.outcome, "imported");
    const same = planSkuSheet(
      [
        {
          sheetRow: 2,
          sku: "SEL-9107H",
          quantity: "1",
          cost: "1500",
          cells: { SKU: "SEL-9107H", Quantity: "1", "Cost Price": "1500" },
        },
      ],
      { ...empty, links: new Map([[first[0]?.sourceKey ?? "", first[0]?.contentSha256 ?? ""]]) },
    );
    assert.equal(same[0]?.outcome, "unchanged");
    const changed = planSkuSheet(
      [
        {
          sheetRow: 2,
          sku: "SEL-9107H",
          quantity: "1",
          cost: "1800",
          cells: { SKU: "SEL-9107H", Quantity: "1", "Cost Price": "1800" },
        },
      ],
      { ...empty, links: new Map([["SEL-9107H", first[0]?.contentSha256 ?? ""]]) },
    );
    assert.equal(changed[0]?.outcome, "changed");
    assert.deepEqual(changed[0]?.issueCodes, ["changed_since_last_import"]);
    const report = buildSkuReport(changed);
    assert.equal(report.outcomes.changed, 1);
    assert.equal(report.totals.cost_pkr_would_import, "0.00");
  });

  it("does not import the second copy of a SKU in the same file", () => {
    const rows = plan("SKU,Quantity,Cost Price\nSEL-9101A,4,1500\nSEL-9101A,4,1500\n");
    assert.equal(rows[0]?.outcome, "imported");
    assert.equal(rows[1]?.outcome, "review");
    assert.deepEqual(rows[1]?.issueCodes, ["duplicate_sku_in_file"]);
  });
});

describe("SKU import runs", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-import-test" });
  let directory = "";

  before(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "selection-import-"));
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

  async function counts(): Promise<{
    products: number;
    skus: number;
    costs: number;
    sku_reviews: number;
    runs: number;
    links: number;
    import_reviews: number;
    movements: number;
    opening: number;
    syncs: number;
  }> {
    const result = await client.query<{
      products: number;
      skus: number;
      costs: number;
      sku_reviews: number;
      runs: number;
      links: number;
      import_reviews: number;
      movements: number;
      opening: number;
      syncs: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM products) AS products,
        (SELECT count(*)::int FROM skus) AS skus,
        (SELECT count(*)::int FROM sku_cost_history) AS costs,
        (SELECT count(*)::int FROM sku_review_queue) AS sku_reviews,
        (SELECT count(*)::int FROM import_runs) AS runs,
        (SELECT count(*)::int FROM import_row_links) AS links,
        (SELECT count(*)::int FROM import_review_items) AS import_reviews,
        (SELECT count(*)::int FROM stock_movements) AS movements,
        (SELECT count(*)::int FROM stock_opening_review) AS opening,
        (SELECT count(*)::int FROM shopify_inventory_sync) AS syncs
    `);
    const row = result.rows[0];
    if (!row) throw new Error("count query returned no row");
    return row;
  }

  it("dry run writes the run report and leaves business tables unchanged", async () => {
    const before = await counts();
    const result = await runSkuImport(client, {
      filePath: EXAMPLE_CSV,
      mode: "dry_run",
      manageTransaction: false,
    });
    const after = await counts();
    assert.equal(result.status, "finished");
    assert.equal(result.mode, "dry_run");
    assert.equal(result.rowsRead, 12);
    assert.equal(result.rowsImported, 9);
    assert.equal(result.rowsUnchanged, 0);
    assert.equal(result.rowsChanged, 0);
    assert.equal(result.rowsToReview, 7);
    assert.equal(result.rowsError, 0);
    assert.equal(result.report?.totals.cost_pkr_source, "13651.00");
    assert.equal(result.report?.totals.cost_pkr_would_import, "11151.00");
    assert.equal(result.report?.totals.quantity_pieces_source, "23.00");
    assert.equal(result.report?.checks.blank_or_missing, 1);
    assert.equal(result.report?.checks.bad_format, 1);
    assert.equal(result.report?.checks.mixed_colour_numbering, 2);
    assert.equal(result.report?.checks.duplicate_sku_in_file, 1);
    assert.equal(after.runs, before.runs + 1);
    assert.equal(after.products, before.products);
    assert.equal(after.skus, before.skus);
    assert.equal(after.costs, before.costs);
    assert.equal(after.sku_reviews, before.sku_reviews);
    assert.equal(after.links, before.links);
    assert.equal(after.import_reviews, before.import_reviews);
    assert.equal(after.movements, before.movements);
    assert.equal(after.opening, before.opening);
    assert.equal(after.syncs, before.syncs);
    const stored = await client.query<{ mode: string; status: string }>(
      "SELECT mode::text AS mode, status::text AS status FROM import_runs WHERE id = $1",
      [result.runId],
    );
    assert.equal(stored.rows[0]?.mode, "dry_run");
    assert.equal(stored.rows[0]?.status, "finished");
  });

  it("applying the same file again leaves every row unchanged and posts no stock", async () => {
    const before = await counts();
    const first = await runSkuImport(client, { filePath: EXAMPLE_CSV, mode: "apply", manageTransaction: false });
    assert.equal(first.rowsImported, 9);
    const afterFirst = await counts();
    assert.equal(afterFirst.products, before.products + 7);
    assert.equal(afterFirst.skus, before.skus + 9);
    assert.equal(afterFirst.costs, before.costs + 7);
    assert.equal(afterFirst.sku_reviews, before.sku_reviews + 2);
    assert.equal(afterFirst.import_reviews, before.import_reviews + 5);
    assert.equal(afterFirst.links, before.links + 28);
    assert.equal(afterFirst.movements, before.movements);
    assert.equal(afterFirst.opening, before.opening);
    assert.equal(afterFirst.syncs, before.syncs);

    const legacy = await client.query<{ sku_code: string; is_legacy_code: boolean }>(
      `SELECT sku_code, is_legacy_code FROM skus WHERE sku_code IN ('SEL-9101A', 'S10-9101D-1') ORDER BY sku_code`,
    );
    assert.deepEqual(legacy.rows, [
      { sku_code: "S10-9101D-1", is_legacy_code: true },
      { sku_code: "SEL-9101A", is_legacy_code: false },
    ]);
    const cost = await client.query<{ unit_cost: string; source: string }>(
      `SELECT h.unit_cost::text AS unit_cost, h.source
       FROM sku_cost_history AS h
       JOIN skus AS s ON s.id = h.sku_id
       WHERE s.sku_code = 'SEL-9101A' AND h.source = 'import_stock_sheet'`,
    );
    assert.equal(Number(cost.rows[0]?.unit_cost), 1500);
    const missingCost = await client.query(
      `SELECT 1 FROM sku_cost_history AS h JOIN skus AS s ON s.id = h.sku_id WHERE s.sku_code IN ('SEL-9104E', 'SEL-9105F')`,
    );
    assert.equal(missingCost.rowCount, 0);
    const mixed = await client.query("SELECT 1 FROM sku_mixed_colour_numbering WHERE product_code = 'SEL-9103C'");
    assert.equal(mixed.rowCount, 1);
    const queue = await client.query<{ raw_text: string; reason: string }>(
      `SELECT raw_text, reason::text AS reason
       FROM sku_review_queue
       WHERE source = 'stock_sheet' AND raw_text LIKE 'EXAMPLE:%'
       ORDER BY raw_text COLLATE "C"`,
    );
    assert.deepEqual(queue.rows, [
      { raw_text: "EXAMPLE: SKU missing", reason: "blank_or_missing" },
      { raw_text: "EXAMPLE: not-a-code", reason: "bad_format" },
    ]);

    const second = await runSkuImport(client, { filePath: EXAMPLE_CSV, mode: "apply", manageTransaction: false });
    const afterSecond = await counts();
    assert.equal(second.rowsRead, 12);
    assert.equal(second.rowsImported, 0);
    assert.equal(second.rowsUnchanged, 12);
    assert.equal(second.rowsChanged, 0);
    assert.equal(second.rowsToReview, 0);
    assert.equal(afterSecond.skus, afterFirst.skus);
    assert.equal(afterSecond.costs, afterFirst.costs);
    assert.equal(afterSecond.sku_reviews, afterFirst.sku_reviews);
    assert.equal(afterSecond.links, afterFirst.links);
    assert.equal(afterSecond.import_reviews, afterFirst.import_reviews);
    assert.equal(afterSecond.movements, before.movements);
  });

  it("treats a quantity-only SKU change as informational and does not open a review", async () => {
    const sourceName = "EXAMPLE: quantity only";
    const filePath = path.join(directory, "qty.example.csv");
    await writeFile(filePath, "SKU,Quantity,Cost Price\nSEL-9119Q,1,1500\n");
    const first = await runSkuImport(client, {
      filePath,
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(first.rowsImported, 1);
    await writeFile(filePath, "SKU,Quantity,Cost Price\nSEL-9119Q,4,1500\n");
    const second = await runSkuImport(client, {
      filePath,
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(second.rowsChanged, 0);
    assert.equal(second.report?.outcomes.applied, 1);
    const review = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM import_review_items
       WHERE source_name = $1 AND source_key = 'SEL-9119Q' AND status = 'open'`,
      [sourceName],
    );
    assert.equal(review.rows[0]?.n, 0);
    const again = await runSkuImport(client, {
      filePath,
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(again.rowsUnchanged, 1);
  });

  it("lists a changed row for review and leaves the stored cost as it was", async () => {
    const sourceName = "EXAMPLE: changed cost";
    const filePath = path.join(directory, "changed.example.csv");
    await writeFile(filePath, "SKU,Quantity,Cost Price\nSEL-9107H,1,1500\n");
    const first = await runSkuImport(client, {
      filePath,
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(first.rowsImported, 1);
    await writeFile(filePath, "SKU,Quantity,Cost Price\nSEL-9107H,1,1800\n");
    const second = await runSkuImport(client, {
      filePath,
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(second.rowsImported, 0);
    assert.equal(second.rowsChanged, 1);
    assert.equal(second.rowsToReview, 1);
    assert.equal(second.report?.reviewRows[0]?.issueCodes[0], "changed_since_last_import");
    const cost = await client.query<{ unit_cost: string; n: number }>(
      `SELECT h.unit_cost::text AS unit_cost, count(*)::int AS n
       FROM sku_cost_history AS h
       JOIN skus AS s ON s.id = h.sku_id
       WHERE s.sku_code = 'SEL-9107H'
       GROUP BY h.unit_cost`,
    );
    assert.equal(cost.rows.length, 1);
    assert.equal(Number(cost.rows[0]?.unit_cost), 1500);
    const review = await client.query<{ issue_code: string; status: string }>(
      `SELECT issue_code, status::text AS status
       FROM import_review_items
       WHERE source_name = $1 AND source_key = 'SEL-9107H'`,
      [sourceName],
    );
    assert.deepEqual(review.rows, [{ issue_code: "changed_since_last_import", status: "open" }]);
    const skus = await client.query("SELECT 1 FROM skus WHERE sku_code = 'SEL-9107H'");
    assert.equal(skus.rowCount, 1);
  });

  it("routes blank and bad SKU text to the review queue and creates no SKU for them", async () => {
    const filePath = path.join(directory, "review.example.csv");
    await writeFile(
      filePath,
      "SKU,Quantity,Cost Price\nEXAMPLE: SKU missing,1,100\nEXAMPLE: not-a-code,1,100\n,1,100\nSEL-9108J,1,900\n",
    );
    const result = await runSkuImport(client, {
      filePath,
      mode: "apply",
      sourceName: "EXAMPLE: review routing",
      example: true,
      manageTransaction: false,
    });
    assert.equal(result.rowsImported, 1);
    assert.equal(result.rowsToReview, 3);
    const queue = await client.query<{ raw_text: string; reason: string }>(
      `SELECT raw_text, reason::text AS reason
       FROM sku_review_queue
       WHERE source = 'stock_sheet'
         AND raw_text IN ('EXAMPLE: SKU missing', 'EXAMPLE: not-a-code', 'EXAMPLE: (blank)')
       ORDER BY raw_text COLLATE "C"`,
    );
    assert.deepEqual(queue.rows, [
      { raw_text: "EXAMPLE: (blank)", reason: "blank_or_missing" },
      { raw_text: "EXAMPLE: SKU missing", reason: "blank_or_missing" },
      { raw_text: "EXAMPLE: not-a-code", reason: "bad_format" },
    ]);
    const created = await client.query<{ sku_code: string }>(
      `SELECT sku_code FROM skus WHERE sku_code LIKE 'SEL-9108%' OR notes = 'EXAMPLE: not real Selection.pk data' AND sku_code = 'SEL-9108J'`,
    );
    assert.deepEqual(
      created.rows.map((row) => row.sku_code),
      ["SEL-9108J"],
    );
    const flagged = await client.query(
      `SELECT 1 FROM import_review_items
       WHERE source_name = 'EXAMPLE: review routing'
         AND issue_code IN ('blank_or_missing', 'bad_format')`,
    );
    assert.equal(flagged.rowCount, 0);
  });

  it("treats the same cells from xlsx and csv as one unchanged SKU", async () => {
    const xlsxPath = path.join(directory, "one.example.xlsx");
    const csvPath = path.join(directory, "one.example.csv");
    await writeFile(xlsxPath, skuWorkbook("SEL-9109K", "1", "1500"));
    await writeFile(csvPath, "SKU,Quantity,Cost Price\nSEL-9109K,1,1500\n");
    const sourceName = "EXAMPLE: xlsx sku";
    const applied = await runSkuImport(client, {
      filePath: xlsxPath,
      mode: "apply",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(applied.rowsImported, 1);
    const again = await runSkuImport(client, {
      filePath: csvPath,
      mode: "dry_run",
      sourceName,
      example: true,
      manageTransaction: false,
    });
    assert.equal(again.rowsUnchanged, 1);
    assert.equal(again.rowsImported, 0);
    const movements = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_movements AS m JOIN skus AS s ON s.id = m.sku_id WHERE s.sku_code = 'SEL-9109K'`,
    );
    assert.equal(movements.rows[0]?.n, 0);
  });

  it("rejects a finished run with no finish time and a negative counter", async () => {
    await client.query("SAVEPOINT expect_error");
    await assert.rejects(
      client.query(
        `INSERT INTO import_runs (area, source_name, source_sha256, snapshot_taken_at, status)
         VALUES ('skus_products', 'EXAMPLE: bad', repeat('ab', 32), now(), 'finished')`,
      ),
      /import_runs_finished/,
    );
    await client.query("ROLLBACK TO SAVEPOINT expect_error");
    await assert.rejects(
      client.query(
        `INSERT INTO import_runs (area, source_name, source_sha256, snapshot_taken_at, status, finished_at, rows_read)
         VALUES ('skus_products', 'EXAMPLE: bad', repeat('ab', 32), now(), 'failed', now(), -1)`,
      ),
      /import_runs_counts/,
    );
    await client.query("ROLLBACK TO SAVEPOINT expect_error");
  });
});
