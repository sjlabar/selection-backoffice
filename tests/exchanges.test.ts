import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadLocalEnv } from "../scripts/load-env";
import {
  exchangeItemCountsAsCogs,
  parseOriginalOrderNo,
} from "../src/lib/exchange-format";
import { classifyExchangeOrder, createExchangeOrder } from "../src/lib/exchange-write";
import { runOrderImport } from "../src/lib/import-orders";

loadLocalEnv();
const databaseUrl = process.env.DATABASE_URL;

describe("exchange notes and cost flags", () => {
  it("reads one clear original order number and does not guess a type", () => {
    assert.equal(parseOriginalOrderNo("Exchange #11126"), "#11126");
    assert.equal(parseOriginalOrderNo("old order #10004"), "#10004");
    assert.equal(parseOriginalOrderNo("replace against M-9001"), "M-9001");
    assert.equal(parseOriginalOrderNo("Exchange #11126 and old order #10004"), null);
    assert.equal(parseOriginalOrderNo("customer changed mind"), null);
    assert.equal(parseOriginalOrderNo("order 11126"), null);
    assert.equal(exchangeItemCountsAsCogs("customer_choice", true), false);
    assert.equal(exchangeItemCountsAsCogs("price_difference", true), false);
    assert.equal(exchangeItemCountsAsCogs("exchange_plus_items", true), false);
    assert.equal(exchangeItemCountsAsCogs("exchange_plus_items", false), true);
    assert.equal(exchangeItemCountsAsCogs("defective_or_wrong", true), true);
    assert.equal(exchangeItemCountsAsCogs("unknown", true), false);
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

  async function addDelivered(orderNo: string, sale: string, sku: string, at: string): Promise<string> {
    const customer = await client.query<{ id: string }>(
      `INSERT INTO customers (phone_norm, name, city, notes)
       VALUES ($1, 'EXAMPLE Exchange', 'Lahore', 'EXAMPLE: exchange test')
       ON CONFLICT (phone_norm) DO UPDATE SET name = customers.name
       RETURNING id::text AS id`,
      [`03009${orderNo.replace(/\D/g, "").slice(-6).padStart(6, "0")}`],
    );
    const customerId = customer.rows[0]?.id;
    assert.ok(customerId);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO orders (
         order_no, channel, customer_id, ship_name, ship_phone, ship_city, order_date, status,
         sale_amount, payment_mode, payment_status, notes
       ) VALUES ($1, 'whatsapp', $2::bigint, 'EXAMPLE Exchange', '03009001999', 'Lahore', $3::date,
         'delivered', $4::numeric, 'cod', 'pending', 'EXAMPLE: original')
       RETURNING id::text AS id`,
      [orderNo, customerId, at, sale],
    );
    const orderId = inserted.rows[0]?.id;
    assert.ok(orderId);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, changed_at)
       VALUES ($1::bigint, NULL, 'delivered', 'user', $2::timestamptz)`,
      [orderId, `${at}T10:00:00+05:00`],
    );
    const lineSku = await skuId(sku);
    await client.query(
      `INSERT INTO order_lines (order_id, line_no, sku_id, qty, unit_price, unit_cost_snapshot)
       VALUES ($1::bigint, 1, $2::bigint, 1, $3::numeric, 1650)`,
      [orderId, lineSku, sale],
    );
    return orderId;
  }

  async function deliver(orderId: string): Promise<void> {
    const actor = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = 'dispatch.placeholder@selection.pk'`,
    );
    const actorId = actor.rows[0]?.id;
    assert.ok(actorId);
    const booked = await client.query<{ id: string }>(
      `SELECT book_shipment(ARRAY[$1::bigint], 'hand_delivered', NULL, NULL, NULL, false, 'EXAMPLE: exchange test', $2::bigint)::text AS id`,
      [orderId, actorId],
    );
    const shipmentId = booked.rows[0]?.id;
    assert.ok(shipmentId);
    await client.query(`SELECT hand_over_hand_delivery($1::bigint, NULL, $2::bigint)`, [shipmentId, actorId]);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source)
       VALUES ($1::bigint, 'dispatched', 'delivered', 'user')`,
      [orderId],
    );
  }

  async function monthSales(): Promise<{ sales: string; cogs: string }> {
    const row = await client.query<{ net_sales: string; cogs: string }>(
      `SELECT net_sales::text, cogs::text FROM pnl_month WHERE month = DATE '2026-12-01'`,
    );
    return { sales: row.rows[0]?.net_sales ?? "0.00", cogs: row.rows[0]?.cogs ?? "0.00" };
  }

  it("saves each type with the matching COD and P&L effect", async () => {
    const replacementSku = await skuId("SEL-9001A");
    const addedSku = await skuId("SEL-9002B-1");
    const before = await monthSales();

    const original1 = await addDelivered("#9811", "3000", "SEL-9001A", "2026-12-02");
    const type1 = await createExchangeOrder(client, {
      originalOrderNo: "#9811",
      exchangeType: "customer_choice",
      paymentMode: "cod",
      saleAmount: "250",
      replacementSkuId: replacementSku,
      replacementQty: 1,
      addedLines: [],
      notes: "",
      actorId: null,
      orderDate: "2026-12-03",
    });
    const stored1 = await client.query<{ sale_amount: string; cod_amount: string; payment_mode: string; original_order_id: string; channel: string }>(
      `SELECT sale_amount::text, cod_amount::text, payment_mode::text, original_order_id::text, channel::text AS channel
       FROM orders WHERE id = $1::bigint`,
      [type1.id],
    );
    assert.equal(stored1.rows[0]?.sale_amount, "250.00");
    assert.equal(stored1.rows[0]?.cod_amount, "250.00");
    assert.equal(stored1.rows[0]?.original_order_id, original1);
    assert.equal(stored1.rows[0]?.channel, "manual");
    await deliver(type1.id);

    await addDelivered("#9812", "3000", "SEL-9001A", "2026-12-04");
    const type2 = await createExchangeOrder(client, {
      originalOrderNo: "9812",
      exchangeType: "price_difference",
      paymentMode: "bank_prepaid",
      saleAmount: "400",
      replacementSkuId: replacementSku,
      replacementQty: 1,
      addedLines: [],
      notes: "",
      actorId: null,
      orderDate: "2026-12-05",
    });
    const stored2 = await client.query<{ sale_amount: string; cod_amount: string }>(
      `SELECT sale_amount::text, cod_amount::text FROM orders WHERE id = $1::bigint`,
      [type2.id],
    );
    assert.equal(stored2.rows[0]?.sale_amount, "400.00");
    assert.equal(stored2.rows[0]?.cod_amount, "0.00");
    await deliver(type2.id);

    await addDelivered("#9813", "3000", "SEL-9001A", "2026-12-06");
    const type3 = await createExchangeOrder(client, {
      originalOrderNo: "#9813",
      exchangeType: "exchange_plus_items",
      paymentMode: "cod",
      saleAmount: "2800",
      replacementSkuId: replacementSku,
      replacementQty: 1,
      addedLines: [{ skuId: addedSku, qty: 1, unitPrice: "2800", exchangeItem: false }],
      notes: "",
      actorId: null,
      orderDate: "2026-12-07",
    });
    const lines3 = await client.query<{ is_exchange_item: boolean; unit_price: string }>(
      `SELECT is_exchange_item, unit_price::text FROM order_lines WHERE order_id = $1::bigint ORDER BY line_no`,
      [type3.id],
    );
    assert.deepEqual(
      lines3.rows.map((line) => [line.is_exchange_item, line.unit_price]),
      [
        [true, "0.00"],
        [false, "2800.00"],
      ],
    );
    await deliver(type3.id);

    await addDelivered("#9814", "3000", "SEL-9001A", "2026-12-08");
    const type4 = await createExchangeOrder(client, {
      originalOrderNo: "#9814",
      exchangeType: "defective_or_wrong",
      paymentMode: "bank_prepaid",
      saleAmount: "999",
      replacementSkuId: replacementSku,
      replacementQty: 1,
      addedLines: [],
      notes: "",
      actorId: null,
      orderDate: "2026-12-09",
    });
    const stored4 = await client.query<{ sale_amount: string; cod_amount: string }>(
      `SELECT sale_amount::text, cod_amount::text FROM orders WHERE id = $1::bigint`,
      [type4.id],
    );
    assert.equal(stored4.rows[0]?.sale_amount, "0.00");
    assert.equal(stored4.rows[0]?.cod_amount, "0.00");
    await deliver(type4.id);

    const after = await monthSales();
    assert.equal(Number(after.sales) - Number(before.sales), 3000 + 250 + 3000 + 400 + 3000 + 2800 + 3000);
    // Originals keep their cost. Types 1-3 do not add the replacement piece.
    // Type 3 adds the new item cost 1750. Type 4 adds the replacement cost 1650.
    assert.equal(Number(after.cogs) - Number(before.cogs), 1650 * 4 + 1750 + 1650);

    const gap = await client.query(
      `SELECT 1 FROM pnl_data_gaps WHERE month = DATE '2026-12-01' AND kind = 'exchange_type_unknown'`,
    );
    assert.equal(gap.rowCount, 0);
  });

  it("classifies an imported unknown exchange without guessing the type on import", async () => {
    await addDelivered("#9815", "3000", "SEL-9001A", "2026-12-10");
    const directory = await mkdtemp(path.join(tmpdir(), "exchange-import-"));
    const filePath = path.join(directory, "replacement.example.csv");
    const header =
      "Date,Source,Order #,Customer Name,Phone,SKU,Qty,Sale Amount,Advance Received,COD Amount,Payment Mode,Payment Received,Order Stage,Product Cost,Notes\n";
    const body = [
      "2026-12-11,WhatsApp,#9816,EXAMPLE Exchange,03009816001,SEL-9001A,1,,0,0,Replacement,Paid,Delivered,1650,EXAMPLE: Exchange #9815",
      "2026-12-11,WhatsApp,#9817,EXAMPLE Unclear,03009817001,SEL-9001A,1,,0,0,Replacement,Paid,Delivered,1650,EXAMPLE: see previous chat",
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
        exchange_type: string;
        original_order_no_raw: string | null;
        original_no: string | null;
        sale_amount: string;
        payment_mode: string;
      }>(`
        SELECT o.order_no, o.exchange_type::text AS exchange_type, o.original_order_no_raw,
               orig.order_no AS original_no, o.sale_amount::text AS sale_amount, o.payment_mode::text AS payment_mode
        FROM orders AS o
        LEFT JOIN orders AS orig ON orig.id = o.original_order_id
        WHERE o.order_no IN ('#9816', '#9817')
        ORDER BY o.order_no
      `);
      assert.equal(stored.rows[0]?.exchange_type, "unknown");
      assert.equal(stored.rows[0]?.original_order_no_raw, "#9815");
      assert.equal(stored.rows[0]?.original_no, "#9815");
      assert.equal(stored.rows[0]?.sale_amount, "0.00");
      assert.equal(stored.rows[0]?.payment_mode, "bank_prepaid");
      assert.equal(stored.rows[1]?.exchange_type, "unknown");
      assert.equal(stored.rows[1]?.original_order_no_raw, null);

      const gaps = await client.query<{ label: string }>(
        `SELECT label FROM pnl_data_gaps
         WHERE month = DATE '2026-12-01' AND kind = 'exchange_type_unknown'
         ORDER BY label`,
      );
      assert.equal(gaps.rowCount, 2);

      const unknownId = await client.query<{ id: string }>(`SELECT id::text AS id FROM orders WHERE order_no = '#9816'`);
      const id = unknownId.rows[0]?.id;
      assert.ok(id);
      await classifyExchangeOrder(client, {
        orderId: id,
        originalOrderNo: "#9815",
        exchangeType: "customer_choice",
        paymentMode: "cod",
        saleAmount: "250",
        addedLineIds: [],
        actorId: null,
      });
      const classified = await client.query<{ exchange_type: string; sale_amount: string; cod_amount: string }>(
        `SELECT exchange_type::text, sale_amount::text, cod_amount::text FROM orders WHERE id = $1::bigint`,
        [id],
      );
      assert.equal(classified.rows[0]?.exchange_type, "customer_choice");
      assert.equal(classified.rows[0]?.sale_amount, "250.00");
      assert.equal(classified.rows[0]?.cod_amount, "250.00");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
