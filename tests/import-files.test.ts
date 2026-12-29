import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { describe, it } from "node:test";
import { parseSkuImportArgs } from "../src/lib/import-run";
import { parseSettlementMoney, planSettlementLines } from "../src/lib/settlement-sheet";
import { mapPartyHeaders, planPartySheet } from "../src/lib/import-parties";
import { mapExpenseHeaders, parseExpenseImportArgs, planExpenseSheet } from "../src/lib/import-expenses";
import { parseTabularBytes } from "../src/lib/spreadsheet";
import { parseSheetDate as parseOrderSheetDate } from "../src/lib/sheet-status";

function crc32(buf: Buffer): number {
  let crc = ~0;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function buildXlsx(entries: { name: string; data: string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const raw = Buffer.from(entry.data);
    const compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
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
    central.writeUInt16LE(8, 10);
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

function namespacedWorkbook(): Buffer {
  const sheet = `<?xml version="1.0"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>Consginment Number</x:t></x:is></x:c><x:c r="B1" t="inlineStr"><x:is><x:t>COD Amount</x:t></x:is></x:c><x:c r="C1" t="inlineStr"><x:is><x:t>Shipping Chg</x:t></x:is></x:c><x:c r="D1" t="inlineStr"><x:is><x:t>WHGST</x:t></x:is></x:c><x:c r="E1" t="inlineStr"><x:is><x:t>WHIT</x:t></x:is></x:c><x:c r="F1" t="inlineStr"><x:is><x:t>BALANCE_PAYABLE</x:t></x:is></x:c></x:row><x:row r="2"><x:c r="A2" t="inlineStr"><x:is><x:t>173045900099</x:t></x:is></x:c><x:c r="B2"><x:v>800</x:v></x:c><x:c r="C2"><x:v>120</x:v></x:c><x:c r="D2"><x:v>16</x:v></x:c><x:c r="E2"><x:v>16</x:v></x:c><x:c r="F2"><x:v>648</x:v></x:c></x:row></x:sheetData></x:worksheet>`;
  const workbook = `<?xml version="1.0"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="Payment" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`;
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  return buildXlsx([
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: rels },
    { name: "xl/worksheets/sheet1.xml", data: sheet },
  ]);
}

function twoTabWorkbook(): Buffer {
  const orders = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Selection.pk Accounts</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>Do not edit</t></is></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>Date</t></is></c><c r="B3" t="inlineStr"><is><t>Order #</t></is></c><c r="C3" t="inlineStr"><is><t>SKU</t></is></c><c r="D3" t="inlineStr"><is><t>Qty</t></is></c><c r="E3" t="inlineStr"><is><t>Sale Amount</t></is></c></row>
    <row r="4"><c r="A4" t="inlineStr"><is><t>2026-11-02</t></is></c><c r="B4" t="inlineStr"><is><t>#9101</t></is></c><c r="C4" t="inlineStr"><is><t>SEL-9001A</t></is></c><c r="D4"><v>1</v></c><c r="E4"><v>4500</v></c></row>
  </sheetData></worksheet>`;
  const other = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>SKU</t></is></c><c r="B1" t="inlineStr"><is><t>Quantity</t></is></c><c r="C1" t="inlineStr"><is><t>Cost Price</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>SEL-9109K</t></is></c><c r="B2"><v>1</v></c><c r="C2"><v>1500</v></c></row>
  </sheetData></worksheet>`;
  const workbook = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Cover" sheetId="1" r:id="rId1"/><sheet name="Orders" sheetId="2" r:id="rId2"/></sheets></workbook>`;
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`;
  return buildXlsx([
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: rels },
    { name: "xl/worksheets/sheet1.xml", data: other },
    { name: "xl/worksheets/sheet2.xml", data: orders },
  ]);
}

const LEOPARDS_HTML = `<html><body>
<p>COD collected</p>
<table>
<tr><th>CN</th><th>Order Ref</th><th>Status</th><th>COD Amount</th><th>WHT IT 2%</th><th>WHT ST 2%</th><th>Total</th></tr>
<tr><td>MX7590000099</td><td>#9108</td><td>DELIVERED</td><td>4700</td><td>94</td><td>94</td><td>4512</td></tr>
</table>
<p>Billed charges</p>
<table>
<tr><th>CN</th><th>Net Charges</th><th>Fuel</th><th>GST</th><th>Total</th></tr>
<tr><td>MX7590000099</td><td>180</td><td>20</td><td>36</td><td>236</td></tr>
</table>
<p>Adjustments</p>
<table>
<tr><th>CN</th><th>Total</th><th>Reason</th></tr>
<tr><td>MX7590000098</td><td>-156.00</td><td>Weight difference</td></tr>
</table>
</body></html>`;

const LEOPARDS_CHEQUE_HTML = `<html><body>
<p>COD collected</p>
<table>
<tr><th>CN#</th><th>Booking Date</th><th>Order Id</th><th>Destination</th><th>COD Amount (PKR)</th><th>WHT.IT 2%</th><th>WHT.ST 2%</th><th>Gross Collected Amount</th></tr>
<tr><td>MX7590000199</td><td>2026-11-02</td><td>#9108</td><td>Lahore</td><td>4700</td><td>94</td><td>94</td><td>4512</td></tr>
<tr><td>Grand Total</td><td></td><td></td><td></td><td>4700</td><td>94</td><td>94</td><td>4512</td></tr>
</table>
<p>Billed charges</p>
<table>
<tr><th>CN#</th><th>Billed Weight</th><th>Zone</th><th>Service Type</th><th>Net Charges</th><th>Fuel</th><th>Gst</th><th>Total</th></tr>
<tr><td>MX7590000199</td><td>0.5</td><td>A</td><td>Overnight</td><td>180</td><td>20</td><td>36</td><td>236</td></tr>
<tr><td>Grand Total</td><td></td><td></td><td></td><td>180</td><td>20</td><td>36</td><td>236</td></tr>
</table>
<p>Adjustments</p>
<table>
<tr><th>CN#</th><th>Weight</th><th>Charges (PKR)</th><th>Fuel</th><th>Gst</th><th>Total</th><th>Reason</th><th>Ref No #</th></tr>
<tr><td>MX7590000198</td><td>1</td><td>0</td><td>0</td><td>0</td><td>-156.00</td><td>Weight difference</td><td>ADJ-1</td></tr>
<tr><td>Grand Total</td><td></td><td></td><td></td><td></td><td>-156.00</td><td></td><td></td></tr>
</table>
</body></html>`;

function googleSheetsLikeWorkbook(): Buffer {
  const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Date</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Order #</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Qty</t></is></c>
      <c r="D1" t="inlineStr"><is><t>Sale Amount</t></is></c>
      <c r="E1" t="inlineStr"><is><t>CN</t></is></c>
      <c r="F1" t="inlineStr"><is><t>Phone</t></is></c>
      <c r="G1" t="inlineStr"><is><t>When</t></is></c>
    </row>
    <row r="2">
      <c r="A2" s="1"><v>46328</v></c>
      <c r="B2" t="inlineStr"><is><t>#9101</t></is></c>
      <c r="C2"><v>1.0</v></c>
      <c r="D2"><v>4500.0</v></c>
      <c r="E2"><v>173045900099</v></c>
      <c r="F2"><v>3001234567</v></c>
      <c r="G2" s="2"><v>46362.791666666664</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>2026-11-03</t></is></c>
      <c r="B3" t="inlineStr"><is><t>#9102</t></is></c>
      <c r="C3" t="inlineStr"><is><t>2</t></is></c>
      <c r="D3" t="inlineStr"><is><t>1500</t></is></c>
      <c r="E3" t="inlineStr"><is><t>MX7590000199</t></is></c>
      <c r="F3" t="inlineStr"><is><t>03001234567</t></is></c>
      <c r="G3" t="inlineStr"><is><t>kept as text</t></is></c>
    </row>
  </sheetData></worksheet>`;
  const styles = `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts>
    <cellXfs count="3">
      <xf numFmtId="0"/>
      <xf numFmtId="14" applyNumberFormat="1"/>
      <xf numFmtId="164" applyNumberFormat="1"/>
    </cellXfs>
  </styleSheet>`;
  const workbook = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  return buildXlsx([
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: rels },
    { name: "xl/styles.xml", data: styles },
    { name: "xl/worksheets/sheet1.xml", data: sheet },
  ]);
}

describe("shared spreadsheet reader", () => {
  it("reads a namespaced TCS workbook", () => {
    const parsed = parseTabularBytes("tcs-payment.xlsx", namespacedWorkbook());
    assert.equal(parsed.headers.includes("Consginment Number"), true);
    assert.equal(parsed.rows[0]?.cells["COD Amount"], "800");
    assert.equal(parsed.rows[0]?.sheetRow, 2);
  });

  it("chooses a tab and finds the header under title rows", () => {
    const parsed = parseTabularBytes("master.xlsx", twoTabWorkbook(), { sheet: "Orders" });
    assert.deepEqual(parsed.headers, ["Date", "Order #", "SKU", "Qty", "Sale Amount"]);
    assert.equal(parsed.rows[0]?.sheetRow, 4);
    assert.equal(parsed.rows[0]?.cells["Order #"], "#9101");
    const first = parseTabularBytes("master.xlsx", twoTabWorkbook());
    assert.equal(first.headers[0], "SKU");
  });

  it("reads a Leopards HTML cheque saved as .xls", () => {
    const parsed = parseTabularBytes("cheque-3415934.xls", Buffer.from(LEOPARDS_HTML));
    assert.equal(parsed.headers[0], "Section");
    assert.deepEqual(
      parsed.rows.map((row) => row.cells.Section),
      ["cod", "billed", "adjustment"],
    );
    assert.equal(parsed.rows[2]?.cells.Total, "-156.00");
    assert.equal(parsed.rows[0]?.sheetRow, 2);
  });

  it("reads a Google Sheets numeric and date xlsx without dropping digits", () => {
    const parsed = parseTabularBytes("master.xlsx", googleSheetsLikeWorkbook(), { sheet: "Orders" });
    assert.equal(parsed.rows[0]?.cells.Date, "2026-11-02");
    assert.equal(parsed.rows[0]?.cells.Qty, "1");
    assert.equal(parsed.rows[0]?.cells["Sale Amount"], "4500");
    assert.equal(parsed.rows[0]?.cells.CN, "173045900099");
    assert.equal(parsed.rows[0]?.cells.Phone, "3001234567");
    assert.equal(parsed.rows[0]?.cells.When, "2026-12-06T19:00:00");
    assert.equal(parsed.rows[1]?.cells.CN, "MX7590000199");
    assert.equal(parsed.rows[1]?.cells.Phone, "03001234567");
    assert.equal(parsed.rows[1]?.cells.When, "kept as text");
    assert.equal(parseOrderSheetDate(parsed.rows[0]?.cells.Date ?? ""), "2026-11-02");
  });

  it("reads a Leopards cheque whose header is CN# and skips Grand Total", () => {
    const parsed = parseTabularBytes("cheque-cn.xls", Buffer.from(LEOPARDS_CHEQUE_HTML));
    assert.equal(parsed.headers.includes("CN"), true);
    assert.deepEqual(
      parsed.rows.map((row) => row.cells.CN),
      ["MX7590000199", "MX7590000199", "MX7590000198"],
    );
    assert.equal(parsed.rows.some((row) => /grand total/i.test(row.cells.CN ?? "")), false);
    const planned = planSettlementLines({
      headers: parsed.headers,
      rows: parsed.rows,
      format: "leopards",
      statementRef: "EX-CNHASH",
      existingCodPaid: new Set(),
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    assert.equal(planned.lines.length, 3);
    assert.equal(planned.lines[0]?.amounts.cod, "4700.00");
    assert.equal(planned.lines[1]?.amounts.delivery, "180.00");
    assert.equal(planned.lines[2]?.amounts.other, "-156.00");
  });

  it("accepts --sheet on the shared CLI parser", () => {
    const parsed = parseSkuImportArgs(["--file", "master.xlsx", "--sheet", "Orders"]);
    assert.equal(parsed.ok && parsed.args.sheetName, "Orders");
  });
});

describe("courier statement amounts", () => {
  it("accepts 3-decimal M&P tax and keeps the line net from the original figures", () => {
    const parsed = parseSettlementMoney("70.216");
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.amount, "70.22");
      assert.equal(parsed.exact, "70.216");
    }
    const planned = planSettlementLines({
      headers: ["Consignment Number", "COD Amount", "Shipping Charges", "Income Tax", "Sales Tax", "WTH Tax"],
      rows: [
        {
          sheetRow: 2,
          cells: {
            "Consignment Number": "564152690000061",
            "COD Amount": "3150",
            "Shipping Charges": "200",
            "Income Tax": "70.216",
            "Sales Tax": "140.432",
            "WTH Tax": "0",
          },
        },
      ],
      format: "mnp",
      statementRef: "EX-TAX",
      existingCodPaid: new Set(),
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    assert.equal(planned.lines[0]?.outcome, "imported");
    assert.equal(planned.lines[0]?.amounts.whtIncome, "70.22");
    assert.equal(planned.lines[0]?.amounts.whtSales, "140.43");
    assert.equal(planned.lines[0]?.amounts.net, "2739.35");
  });

  it("accepts a negative Leopards adjustment", () => {
    const planned = planSettlementLines({
      headers: ["Section", "CN", "Total", "Reason"],
      rows: [{ sheetRow: 4, cells: { Section: "adjustment", CN: "MX7590000098", Total: "-156.00", Reason: "Weight difference" } }],
      format: "leopards",
      statementRef: "EX-LEO",
      existingCodPaid: new Set(),
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    assert.equal(planned.lines[0]?.outcome, "imported");
    assert.equal(planned.lines[0]?.lineType, "adjustment");
    assert.equal(planned.lines[0]?.amounts.other, "-156.00");
  });
});

describe("party sheet planning", () => {
  it("treats a blank Party ID cash sale as a walk-in and skips a zero received amount", () => {
    const plan = planPartySheet(
      [
        {
          sheetRow: 4,
          cells: {
            bill_no: "W-TEST-CASH",
            bill_date: "2026-11-16",
            bill_type: "Cash Sale",
            party_code: "",
            party_name: "Cash customer",
            sku: "SEL-9001A",
            qty: "1",
            rate: "2000",
            account: "Cash",
            amount: "2000",
          },
        },
        {
          sheetRow: 5,
          cells: {
            bill_no: "W-TEST-ZERO",
            bill_date: "2026-12-02",
            bill_type: "Credit Sale",
            party_code: "P-EX-010",
            sku: "SEL-9001A",
            qty: "1",
            rate: "2450",
            account: "Cash",
            amount: "0",
          },
        },
      ],
      { links: new Map() },
    );
    const cash = plan.bills.find((bill) => bill.billNo === "W-TEST-CASH");
    const credit = plan.bills.find((bill) => bill.billNo === "W-TEST-ZERO");
    assert.equal(cash?.walkInName, "Cash customer");
    assert.equal(cash?.partyCode, null);
    assert.equal(cash?.outcome, "imported");
    assert.equal(credit?.payments.length, 0);
    assert.equal(credit?.outcome, "imported");
  });

  it("reads OPENING rows and a CreditCash tab with no Bill No", () => {
    const opening = planPartySheet(
      [
        {
          sheetRow: 3,
          cells: {
            bill_no: "OPENING",
            bill_date: "2026-08-01",
            party_code: "P001",
            party_name: "Example House",
            net_amount: "1233.00",
          },
        },
      ],
      { links: new Map() },
    );
    assert.equal(opening.openings.length, 1);
    assert.equal(opening.openings[0]?.openingBalance, "1233.00");
    assert.equal(opening.bills.length, 0);

    const mapped = mapPartyHeaders(["Date", "Customer", "SKU", "Qty", "Rate", "Payment Method", "Received Now"]);
    assert.equal(mapped.ok, true);
    const creditCash = planPartySheet(
      [
        {
          sheetRow: 2,
          cells: {
            bill_date: "2026-11-16",
            walk_in_name: "Cash customer",
            sku: "SEL-9001A",
            qty: "1",
            rate: "2000",
            account: "Cash",
            amount: "2000",
          },
        },
      ],
      { links: new Map() },
    );
    assert.equal(creditCash.bills.length, 1);
    assert.equal(creditCash.bills[0]?.reviewStatus, "possible_duplicate");
    assert.match(creditCash.bills[0]?.billNo ?? "", /^CCS-/);

    const unpaid = planPartySheet(
      [
        {
          sheetRow: 2,
          cells: {
            bill_date: "2026-11-16",
            walk_in_name: "Cash customer",
            sku: "SEL-9001A",
            qty: "1",
            rate: "2000",
            amount: "2000",
          },
        },
      ],
      { links: new Map() },
    );
    assert.equal(unpaid.bills[0]?.outcome, "imported");
    assert.equal(unpaid.bills[0]?.reviewStatus, "possible_duplicate");
    assert.equal(unpaid.bills[0]?.payments.length, 0);
    assert.match(unpaid.bills[0]?.detail ?? "", /payment is left for a person to confirm/);
    assert.doesNotMatch(unpaid.bills[0]?.detail ?? "", /Imported as/);
  });

  it("reads Party/Customer as the CreditCash walk-in name", () => {
    for (const header of ["Party/Customer", "Party / Customer", "Customer"]) {
      const headers = ["Date", header, "SKU", "Qty", "Rate", "Received Now"];
      const mapped = mapPartyHeaders(headers);
      assert.equal(mapped.ok, true, header);
      if (!mapped.ok) return;
      assert.equal(mapped.keys.includes("walk_in_name"), true, header);
      const values = ["2026-11-16", "Cash customer", "SEL-9001A", "1", "2000", "2000"];
      const cells: Record<string, string> = {};
      mapped.keys.forEach((key, index) => {
        if (key) cells[key] = values[index] ?? "";
      });
      const plan = planPartySheet([{ sheetRow: 2, cells }], { links: new Map() });
      assert.equal(plan.bills[0]?.walkInName, "Cash customer", header);
      assert.equal(plan.bills[0]?.outcome, "imported", header);
      assert.equal(plan.bills[0]?.reviewStatus, "possible_duplicate", header);
      assert.equal(plan.bills[0]?.payments.length, 0, header);
      assert.match(plan.bills[0]?.detail ?? "", /payment is left for a person to confirm/);
    }
  });
});

describe("expense sheet planning", () => {
  it("flags a blank paid-from, reviews the PKR 1 test row, and keeps dry run as default", () => {
    const parsed = parseExpenseImportArgs(["--file", "examples/expenses.example.csv"]);
    assert.equal(parsed.ok && parsed.args.mode, "dry_run");
    const plan = planExpenseSheet(
      [
        {
          sheetRow: 2,
          cells: {
            expense_date: "2026-08-31",
            category: "Meta Ads",
            amount: "100.00",
            vendor: "Meta",
            paid_from: "",
          },
        },
        {
          sheetRow: 5,
          cells: {
            expense_date: "2026-12-07",
            category: "Misc",
            amount: "1.00",
            vendor: "Test",
            paid_from: "Cash",
          },
        },
      ],
      { links: new Map(), storedKeys: new Set() },
    );
    assert.equal(plan[0]?.outcome, "imported_with_flag");
    assert.equal(plan[0]?.issueCodes[0], "paid_from_blank");
    assert.equal(plan[1]?.outcome, "review");
    assert.equal(plan[1]?.issueCodes[0], "test_row");
  });

  it("accepts Amount (PKR) and a date written with a time", () => {
    const mapped = mapExpenseHeaders(["Date", "Category", "Amount (PKR)", "Vendor"]);
    assert.equal(mapped.ok, true);
    const plan = planExpenseSheet(
      [
        {
          sheetRow: 2,
          cells: {
            expense_date: "2026-12-06 19:00:00",
            category: "Misc",
            amount: "50.00",
            vendor: "Shop",
            paid_from: "Cash",
          },
        },
        {
          sheetRow: 3,
          cells: {
            expense_date: "2026-12-06T19:00:00",
            category: "Misc",
            amount: "1.00",
            vendor: "Test",
            paid_from: "Cash",
          },
        },
      ],
      { links: new Map(), storedKeys: new Set() },
    );
    assert.equal(plan[0]?.outcome, "imported");
    assert.equal(plan[0]?.expenseDate, "2026-12-06");
    assert.equal(plan[1]?.outcome, "review");
    assert.equal(plan[1]?.issueCodes[0], "test_row");
  });
});
