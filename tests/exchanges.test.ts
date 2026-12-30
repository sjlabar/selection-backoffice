import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import { exchangeMoney, parseOriginalOrderNo } from "../src/lib/exchange-format";
import { classifyExchangeOrder, createExchangeOrder } from "../src/lib/exchange-write";
import { runOrderImport } from "../src/lib/import-orders";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

function pktMonth(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
  }).format(new Date());
}

describe("exchange notes and money", () => {
  it("reads one clear original order number and calculates the difference", () => {
    assert.equal(parseOriginalOrderNo("Exchange #11126"), "#11126");
    assert.equal(parseOriginalOrderNo("old order #10004"), "#10004");
    assert.equal(parseOriginalOrderNo("replace against M-9001"), "M-9001");
    assert.equal(parseOriginalOrderNo("Exchange #11126 and old order #10004"), null);
    assert.equal(parseOriginalOrderNo("order 11126"), null);

    const equal = exchangeMoney({
      reason: "customer_choice",
      returnedValue: "3000.00",
      replacementValue: "3000.00",
      courierCharge: "0",
    });
    assert.equal(equal.priceDifference, "0.00");
    assert.equal(equal.amountToCollect, "0.00");
    assert.equal(equal.amountOwed, "0.00");

    const dearer = exchangeMoney({
      reason: "customer_choice",
      returnedValue: "3000.00",
      replacementValue: "3500.00",
      courierCharge: "250",
    });
    assert.equal(dearer.priceDifference, "500.00");
    assert.equal(dearer.amountToCollect, "750.00");
    assert.equal(dearer.amountOwed, "0.00");

    const cheaper = exchangeMoney({
      reason: "customer_choice",
      returnedValue: "3000.00",
      replacementValue: "2400.00",
      courierCharge: "200",
    });
    assert.equal(cheaper.priceDifference, "-600.00");
    assert.equal(cheaper.amountToCollect, "200.00");
    assert.equal(cheaper.amountOwed, "600.00");

    const mistake = exchangeMoney({
      reason: "our_mistake",
      returnedValue: "3000.00",
      replacementValue: "3500.00",
      courierCharge: "250",
    });
    assert.equal(mistake.amountToCollect, "0.00");
    assert.equal(mistake.courierCharge, "0.00");
    assert.equal(mistake.amountOwed, "0.00");
  });
});

describe("exchange orders", { skip: databaseUrl ? false : "DATABASE_URL is not set", concurrency: false }, () => {
  const client = new Client({ connectionString: databaseUrl, application_name: "selection-exchange-test" });

  before(async () => {
    await client.connect();
    await client.query("BEGIN");
  });

  after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  async function skuId(code: string): Promise<string> {
    const found = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = $1`, [code]);
    const id = found.rows[0]?.id;
    assert.ok(id, code);
    return id;
  }

  async function actorId(): Promise<string> {
    const found = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const id = found.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  async function onHand(code: string): Promise<number> {
    const row = await client.query<{ qty: string }>(
      `SELECT coalesce(sum(h.qty_on_hand), 0)::text AS qty
       FROM stock_on_hand_by_location AS h
       JOIN skus AS s ON s.id = h.sku_id
       JOIN stock_locations AS l ON l.id = h.location_id
       WHERE s.sku_code = $1 AND l.code = 'WH'`,
      [code],
    );
    return Number(row.rows[0]?.qty ?? "0");
  }

  async function monthFigures(): Promise<{
    net_sales: string;
    cogs: string;
    exchange_difference: string;
    exchange_courier_income: string;
    replacement_warranty: string;
  }> {
    const row = await client.query<{
      net_sales: string;
      cogs: string;
      exchange_difference: string;
      exchange_courier_income: string;
      replacement_warranty: string;
    }>(
      `SELECT net_sales::text, cogs::text, exchange_difference::text,
              exchange_courier_income::text, replacement_warranty::text
       FROM pnl_month WHERE month = $1::date`,
      [`${pktMonth()}-01`],
    );
    return (
      row.rows[0] ?? {
        net_sales: "0.00",
        cogs: "0.00",
        exchange_difference: "0.00",
        exchange_courier_income: "0.00",
        replacement_warranty: "0.00",
      }
    );
  }

  async function addDelivered(orderNo: string, sale: string, sku: string, cost: string): Promise<{ orderId: string; lineId: string }> {
    const digits = orderNo.replace(/\D/g, "").slice(-6).padStart(6, "0");
    const customer = await client.query<{ id: string }>(
      `INSERT INTO customers (phone_norm, name, city, notes)
       VALUES ($1, 'EXAMPLE Exchange', 'Lahore', 'EXAMPLE: exchange test')
       ON CONFLICT (phone_norm) DO UPDATE SET name = customers.name
       RETURNING id::text AS id`,
      [`03009${digits}`],
    );
    const customerId = customer.rows[0]?.id;
    assert.ok(customerId);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO orders (
         order_no, channel, customer_id, ship_name, ship_phone, ship_city, order_date, status,
         sale_amount, payment_mode, payment_status, notes
       ) VALUES ($1, 'whatsapp', $2::bigint, 'EXAMPLE Exchange', $3, 'Lahore', (now() AT TIME ZONE 'Asia/Karachi')::date,
         'delivered', $4::numeric, 'cod', 'pending', 'EXAMPLE: original')
       RETURNING id::text AS id`,
      [orderNo, customerId, `03009${digits}`, sale],
    );
    const orderId = inserted.rows[0]?.id;
    assert.ok(orderId);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1::bigint, NULL, 'delivered', 'user')`,
      [orderId],
    );
    const lineSku = await skuId(sku);
    const line = await client.query<{ id: string }>(
      `INSERT INTO order_lines (order_id, line_no, sku_id, qty, unit_price, unit_cost_snapshot)
       VALUES ($1::bigint, 1, $2::bigint, 1, $3::numeric, $4::numeric)
       RETURNING id::text AS id`,
      [orderId, lineSku, sale, cost],
    );
    const lineId = line.rows[0]?.id;
    assert.ok(lineId);
    return { orderId, lineId };
  }

  async function deliver(orderId: string): Promise<void> {
    const actor = await actorId();
    const booked = await client.query<{ id: string }>(
      `SELECT book_shipment(ARRAY[$1::bigint], 'hand_delivered', NULL, NULL, NULL, false, 'EXAMPLE: exchange test', $2::bigint)::text AS id`,
      [orderId, actor],
    );
    const shipmentId = booked.rows[0]?.id;
    assert.ok(shipmentId);
    await client.query(`SELECT hand_over_hand_delivery($1::bigint, NULL, $2::bigint)`, [shipmentId, actor]);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1::bigint, 'dispatched', 'delivered', 'user')`,
      [orderId],
    );
  }

  async function receiveExchange(originalOrderId: string, replacementOrderId: string, lineId: string, sellable: number, damaged: number): Promise<void> {
    const actor = await actorId();
    const batch = await client.query<{ id: string }>(`SELECT current_return_batch($1::bigint)::text AS id`, [actor]);
    const batchId = batch.rows[0]?.id;
    assert.ok(batchId);
    await client.query(
      `SELECT receive_return_receipt(
         NULL, $1::bigint, $2::bigint, $3, 'exchange', 'exchange', NULL, $4::bigint, $5::jsonb, $6::bigint, NULL, NULL
       )`,
      [
        originalOrderId,
        batchId,
        `EXAMPLE-${originalOrderId}`,
        replacementOrderId,
        JSON.stringify([{ order_line_id: Number(lineId), qty_sellable: sellable, qty_damaged: damaged, qty_missing: 0 }]),
        actor,
      ],
    );
  }

  it("records equal, dearer, cheaper, courier, and our-mistake exchanges with P&L and stock", async () => {
    const originalSku = "SEL-9001A";
    const replacementSku = "SEL-9002B-1";
    const replacementId = await skuId(replacementSku);
    const before = await monthFigures();
    const stockBeforeOriginal = await onHand(originalSku);
    const stockBeforeReplacement = await onHand(replacementSku);

    const equalOriginal = await addDelivered("#9821", "3000", originalSku, "1650");
    const equal = await createExchangeOrder(client, {
      originalOrderNo: "#9821",
      reason: "customer_choice",
      paymentMode: "cod",
      courierCharge: "0",
      returns: [{ lineId: equalOriginal.lineId, qty: 1, unitPrice: "3000" }],
      replacements: [{ skuId: replacementId, qty: 1, unitPrice: "3000" }],
      notes: "",
      actorId: null,
      orderDate: `${pktMonth()}-15`,
    });
    const equalRow = await client.query<{ sale_amount: string; cod_amount: string; exchange_price_difference: string; exchange_amount_owed: string }>(
      `SELECT sale_amount::text, cod_amount::text, exchange_price_difference::text, exchange_amount_owed::text
       FROM orders WHERE id = $1::bigint`,
      [equal.id],
    );
    assert.equal(equalRow.rows[0]?.sale_amount, "0.00");
    assert.equal(equalRow.rows[0]?.cod_amount, "0.00");
    assert.equal(equalRow.rows[0]?.exchange_price_difference, "0.00");
    await deliver(equal.id);
    await receiveExchange(equalOriginal.orderId, equal.id, equalOriginal.lineId, 1, 0);

    const dearOriginal = await addDelivered("#9822", "3000", originalSku, "1650");
    const dear = await createExchangeOrder(client, {
      originalOrderNo: "#9822",
      reason: "customer_choice",
      paymentMode: "cod",
      courierCharge: "250",
      returns: [{ lineId: dearOriginal.lineId, qty: 1, unitPrice: "3000" }],
      replacements: [{ skuId: replacementId, qty: 1, unitPrice: "3500" }],
      notes: "",
      actorId: null,
      orderDate: `${pktMonth()}-15`,
    });
    const dearRow = await client.query<{ sale_amount: string; cod_amount: string; exchange_price_difference: string }>(
      `SELECT sale_amount::text, cod_amount::text, exchange_price_difference::text FROM orders WHERE id = $1::bigint`,
      [dear.id],
    );
    assert.equal(dearRow.rows[0]?.exchange_price_difference, "500.00");
    assert.equal(dearRow.rows[0]?.sale_amount, "750.00");
    assert.equal(dearRow.rows[0]?.cod_amount, "750.00");
    await deliver(dear.id);
    await receiveExchange(dearOriginal.orderId, dear.id, dearOriginal.lineId, 1, 0);

    const cheapOriginal = await addDelivered("#9823", "3000", originalSku, "1650");
    const cheap = await createExchangeOrder(client, {
      originalOrderNo: "#9823",
      reason: "customer_choice",
      paymentMode: "bank_prepaid",
      courierCharge: "200",
      returns: [{ lineId: cheapOriginal.lineId, qty: 1, unitPrice: "3000" }],
      replacements: [{ skuId: replacementId, qty: 1, unitPrice: "2400" }],
      notes: "",
      actorId: null,
      orderDate: `${pktMonth()}-15`,
    });
    const cheapRow = await client.query<{ sale_amount: string; cod_amount: string; exchange_amount_owed: string; exchange_price_difference: string }>(
      `SELECT sale_amount::text, cod_amount::text, exchange_amount_owed::text, exchange_price_difference::text
       FROM orders WHERE id = $1::bigint`,
      [cheap.id],
    );
    assert.equal(cheapRow.rows[0]?.exchange_price_difference, "-600.00");
    assert.equal(cheapRow.rows[0]?.exchange_amount_owed, "600.00");
    assert.equal(cheapRow.rows[0]?.sale_amount, "200.00");
    assert.equal(cheapRow.rows[0]?.cod_amount, "0.00");
    await deliver(cheap.id);
    await receiveExchange(cheapOriginal.orderId, cheap.id, cheapOriginal.lineId, 1, 0);

    const mistakeOriginal = await addDelivered("#9824", "3000", originalSku, "1650");
    const mistake = await createExchangeOrder(client, {
      originalOrderNo: "#9824",
      reason: "our_mistake",
      paymentMode: "cod",
      courierCharge: "250",
      returns: [{ lineId: mistakeOriginal.lineId, qty: 1, unitPrice: "3000" }],
      replacements: [{ skuId: replacementId, qty: 1, unitPrice: "3500" }],
      notes: "",
      actorId: null,
      orderDate: `${pktMonth()}-15`,
    });
    const mistakeRow = await client.query<{ sale_amount: string; payment_mode: string; exchange_courier_charge: string }>(
      `SELECT sale_amount::text, payment_mode::text, exchange_courier_charge::text FROM orders WHERE id = $1::bigint`,
      [mistake.id],
    );
    assert.equal(mistakeRow.rows[0]?.sale_amount, "0.00");
    assert.equal(mistakeRow.rows[0]?.payment_mode, "bank_prepaid");
    assert.equal(mistakeRow.rows[0]?.exchange_courier_charge, "0.00");
    await deliver(mistake.id);
    await receiveExchange(mistakeOriginal.orderId, mistake.id, mistakeOriginal.lineId, 1, 0);

    const after = await monthFigures();
    // Four original sales of 3000 stay. Difference: 0 + 500 - 600 + 0. Courier income: 250 + 200.
    assert.equal(Number(after.net_sales) - Number(before.net_sales), 12000 + 500 - 600 + 450);
    assert.equal(Number(after.exchange_difference) - Number(before.exchange_difference), -100);
    assert.equal(Number(after.exchange_courier_income) - Number(before.exchange_courier_income), 450);
    // Original cost 1650 stays, then sellable return reverses 1650. Customer-choice replacements add 1750 each.
    // Our-mistake replacement cost 1750 is warranty, not COGS.
    assert.equal(Number(after.cogs) - Number(before.cogs), 1750 * 3);
    assert.equal(Number(after.replacement_warranty) - Number(before.replacement_warranty), 1750);

    // Four originals were inserted already delivered, so they did not leave stock in this test.
    // Four replacements left the warehouse. Four sellable returns put SEL-9001A back.
    assert.equal(await onHand(replacementSku), stockBeforeReplacement - 4);
    assert.equal(await onHand(originalSku), stockBeforeOriginal + 4);

    const dispatchMoves = await client.query(
      `SELECT 1 FROM stock_movements WHERE source_key LIKE 'order_line:%:dispatch' AND sku_id = $1::bigint`,
      [replacementId],
    );
    assert.ok((dispatchMoves.rowCount ?? 0) >= 4);
    const returnMoves = await client.query(
      `SELECT 1 FROM stock_movements WHERE movement_type = 'return_receipt' AND sku_id = $1::bigint`,
      [await skuId(originalSku)],
    );
    assert.ok((returnMoves.rowCount ?? 0) >= 4);
  });

  it("imports a Replacement row with an unknown reason and classifies it later", async () => {
    await addDelivered("#9825", "3000", "SEL-9001A", "1650");
    const directory = await mkdtemp(path.join(tmpdir(), "exchange-import-"));
    const filePath = path.join(directory, "replacement.example.csv");
    const header =
      "Date,Source,Order #,Customer Name,Phone,SKU,Qty,Sale Amount,Advance Received,COD Amount,Payment Mode,Payment Received,Order Stage,Product Cost,Notes\n";
    const body = [
      "2026-12-11,WhatsApp,#9826,EXAMPLE Exchange,03009826001,SEL-9001A,1,,0,0,Replacement,Paid,Delivered,1650,EXAMPLE: Exchange #9825",
      "2026-12-11,WhatsApp,#9827,EXAMPLE Unclear,03009827001,SEL-9001A,1,,0,0,Replacement,Paid,Delivered,1650,EXAMPLE: see previous chat",
    ].join("\n");
    await writeFile(filePath, `${header}${body}\n`);
    try {
      const applied = await runOrderImport(client, {
        filePath,
        kind: "orders",
        mode: "apply",
        sourceName: "EXAMPLE: exchange replacements",
        example: true,
        manageTransaction: false,
      });
      assert.equal(applied.rowsImported, 2);
      const stored = await client.query<{
        order_no: string;
        exchange_reason: string;
        original_order_no_raw: string | null;
        original_no: string | null;
        sale_amount: string;
      }>(`
        SELECT o.order_no, o.exchange_reason::text AS exchange_reason, o.original_order_no_raw,
               orig.order_no AS original_no, o.sale_amount::text AS sale_amount
        FROM orders AS o
        LEFT JOIN orders AS orig ON orig.id = o.original_order_id
        WHERE o.order_no IN ('#9826', '#9827')
        ORDER BY o.order_no
      `);
      assert.equal(stored.rows[0]?.exchange_reason, "unknown");
      assert.equal(stored.rows[0]?.original_order_no_raw, "#9825");
      assert.equal(stored.rows[0]?.original_no, "#9825");
      assert.equal(stored.rows[0]?.sale_amount, "0.00");
      assert.equal(stored.rows[1]?.exchange_reason, "unknown");
      assert.equal(stored.rows[1]?.original_order_no_raw, null);

      const unknownId = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9826'`);
      const id = unknownId.rows[0]?.id;
      assert.ok(id);
      await classifyExchangeOrder(client, {
        orderId: id,
        originalOrderNo: "#9825",
        reason: "customer_choice",
        paymentMode: "cod",
        courierCharge: "250",
        returnedValue: "3000",
        replacementValue: "3000",
        actorId: null,
      });
      const classified = await client.query<{ exchange_reason: string; sale_amount: string; cod_amount: string }>(
        `SELECT exchange_reason::text, sale_amount::text, cod_amount::text FROM orders WHERE id = $1::bigint`,
        [id],
      );
      assert.equal(classified.rows[0]?.exchange_reason, "customer_choice");
      assert.equal(classified.rows[0]?.sale_amount, "250.00");
      assert.equal(classified.rows[0]?.cod_amount, "250.00");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
