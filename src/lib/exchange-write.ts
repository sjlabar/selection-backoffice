import {
  isStaffExchangeType,
  normalizeOrderNoInput,
  saleAmountForExchange,
  type StaffExchangeType,
} from "@/lib/exchange-format";
import { parseMoney } from "@/lib/import-skus";
import type { SqlClient } from "@/lib/import-run";
import { formatManualOrderNo, manualOrderSerial } from "@/lib/sheet-status";

export type ExchangeLineInput = {
  skuId: string;
  qty: number;
  unitPrice: string;
  exchangeItem: boolean;
};

export type CreateExchangeInput = {
  originalOrderNo: string;
  exchangeType: string;
  paymentMode: string;
  saleAmount: string;
  replacementSkuId: string;
  replacementQty: number;
  addedLines: ExchangeLineInput[];
  notes: string;
  actorId: string | null;
  orderDate: string;
};

export type ClassifyExchangeInput = {
  orderId: string;
  originalOrderNo: string;
  exchangeType: string;
  paymentMode: string;
  saleAmount: string;
  addedLineIds: string[];
  actorId: string | null;
};

export class ExchangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExchangeError";
  }
}

type OriginalOrder = {
  id: string;
  order_no: string;
  channel: string;
  customer_id: string | null;
  ship_name: string | null;
  ship_phone: string | null;
  ship_city: string | null;
  ship_address: string | null;
};

function requireStaffType(value: string): StaffExchangeType {
  if (!isStaffExchangeType(value)) throw new ExchangeError("Pick one of the four exchange types.");
  return value;
}

function requirePaymentMode(value: string): "cod" | "bank_prepaid" {
  if (value === "cod" || value === "bank_prepaid") return value;
  throw new ExchangeError("Payment is COD or bank prepaid.");
}

function requireAmount(type: StaffExchangeType, raw: string): string {
  if (type === "defective_or_wrong") return "0.00";
  const parsed = parseMoney(raw);
  if (!parsed.ok) throw new ExchangeError("Enter the amount the customer pays.");
  if (type !== "exchange_plus_items" && parsed.amount === "0.00") {
    throw new ExchangeError("Enter the courier charges or the price difference.");
  }
  return saleAmountForExchange(type, parsed.amount);
}

async function findOriginal(client: SqlClient, raw: string): Promise<OriginalOrder> {
  const orderNo = normalizeOrderNoInput(raw);
  if (!orderNo) throw new ExchangeError("Enter the original order number.");
  const found = await client.query<OriginalOrder>(
    `
    SELECT id::text AS id, order_no, channel::text AS channel, customer_id::text AS customer_id,
           ship_name, ship_phone, ship_city, ship_address
    FROM orders
    WHERE deleted_at IS NULL
      AND order_no IN ($1, '#' || regexp_replace($1, '^#', ''))
    ORDER BY CASE WHEN order_no = $1 THEN 0 ELSE 1 END, id
    LIMIT 1
    `,
    [orderNo],
  );
  const row = found.rows[0];
  if (!row) throw new ExchangeError("Original order was not found.");
  return row;
}

async function nextManualOrderNo(client: SqlClient): Promise<string> {
  const rows = await client.query<{ order_no: string }>(
    `SELECT order_no FROM orders WHERE order_no ~ '^M-[0-9]+$'`,
  );
  let next = 1;
  const taken = new Set<string>();
  for (const row of rows.rows) {
    taken.add(row.order_no);
    const serial = manualOrderSerial(row.order_no);
    if (serial !== null && serial >= next) next = serial + 1;
  }
  while (taken.has(formatManualOrderNo(next))) next += 1;
  return formatManualOrderNo(next);
}

async function costOn(client: SqlClient, skuId: string, orderDate: string): Promise<string | null> {
  const cost = await client.query<{ unit_cost: string }>(
    `SELECT unit_cost::text AS unit_cost
     FROM sku_cost_history
     WHERE sku_id = $1::bigint AND effective_from <= $2::date
     ORDER BY effective_from DESC
     LIMIT 1`,
    [skuId, orderDate],
  );
  return cost.rows[0]?.unit_cost ?? null;
}

async function requireActiveSku(client: SqlClient, skuId: string): Promise<{ id: string; sku_code: string; name: string | null }> {
  const found = await client.query<{ id: string; sku_code: string; name: string | null; status: string }>(
    `
    SELECT s.id::text AS id, s.sku_code, p.name, s.status::text AS status
    FROM skus AS s
    JOIN products AS p ON p.id = s.product_id
    WHERE s.id = $1::bigint
    `,
    [skuId],
  );
  const row = found.rows[0];
  if (!row || row.status !== "active") throw new ExchangeError("Pick an active SKU.");
  return row;
}

async function writeAudit(
  client: SqlClient,
  orderId: string,
  action: "insert" | "update",
  values: Record<string, unknown>,
  actorId: string | null,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
     VALUES ('orders', $1::bigint, $2, $3::jsonb, $4, $5::bigint)`,
    [orderId, action, JSON.stringify(values), "exchange", actorId],
  );
}

export async function createExchangeOrder(client: SqlClient, input: CreateExchangeInput): Promise<{ id: string; orderNo: string }> {
  const type = requireStaffType(input.exchangeType);
  const paymentMode = requirePaymentMode(input.paymentMode);
  const saleAmount = requireAmount(type, input.saleAmount);
  if (type === "defective_or_wrong" && paymentMode === "cod") {
    throw new ExchangeError("A defective or wrong replacement is not collected as COD.");
  }
  const original = await findOriginal(client, input.originalOrderNo);
  if (!Number.isInteger(input.replacementQty) || input.replacementQty < 1) {
    throw new ExchangeError("Replacement quantity is a whole number of 1 or more.");
  }
  const replacementSku = await requireActiveSku(client, input.replacementSkuId);
  const added = type === "exchange_plus_items" ? input.addedLines : [];
  if (type === "exchange_plus_items" && (added.length < 1 || added.length > 2)) {
    throw new ExchangeError("Add one or two new items on this exchange.");
  }
  for (const line of added) {
    if (!Number.isInteger(line.qty) || line.qty < 1) throw new ExchangeError("New item quantity is a whole number of 1 or more.");
    const price = parseMoney(line.unitPrice);
    if (!price.ok) throw new ExchangeError("Enter the price of each new item.");
    await requireActiveSku(client, line.skuId);
  }

  const orderNo = await nextManualOrderNo(client);
  const notes = input.notes.trim() === "" ? `Exchange ${original.order_no}` : input.notes.trim();
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO orders (
       order_no, channel, customer_id, ship_name, ship_phone, ship_city, ship_address,
       order_date, status, sale_amount, discount_amount, advance_received, payment_mode, payment_status,
       notes, created_by, exchange_type, original_order_id, original_order_no_raw
     ) VALUES (
       $1, $2::order_channel, $3::bigint, $4, $5, $6, $7,
       $8::date, 'confirmed', $9::numeric, 0, 0, $10::payment_mode, 'pending',
       $11, $12::bigint, $13::exchange_type, $14::bigint, $15
     )
     RETURNING id::text AS id`,
    [
      orderNo,
      "manual",
      original.customer_id,
      original.ship_name,
      original.ship_phone,
      original.ship_city,
      original.ship_address,
      input.orderDate,
      saleAmount,
      paymentMode,
      notes,
      input.actorId,
      type,
      original.id,
      original.order_no,
    ],
  );
  const orderId = inserted.rows[0]?.id;
  if (!orderId) throw new ExchangeError("The exchange order was not created.");

  await client.query(
    `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_by)
     VALUES ($1::bigint, NULL, 'confirmed', 'user', 'exchange', $2::bigint)`,
    [orderId, input.actorId],
  );

  const lines: { skuId: string; skuCode: string; title: string | null; qty: number; unitPrice: string; exchangeItem: boolean }[] = [
    {
      skuId: replacementSku.id,
      skuCode: replacementSku.sku_code,
      title: replacementSku.name,
      qty: input.replacementQty,
      unitPrice: "0.00",
      exchangeItem: true,
    },
  ];
  for (const line of added) {
    const sku = await requireActiveSku(client, line.skuId);
    const price = parseMoney(line.unitPrice);
    lines.push({
      skuId: sku.id,
      skuCode: sku.sku_code,
      title: sku.name,
      qty: line.qty,
      unitPrice: price.ok ? price.amount : "0.00",
      exchangeItem: false,
    });
  }

  let lineNo = 1;
  for (const line of lines) {
    const snapshot = await costOn(client, line.skuId, input.orderDate);
    await client.query(
      `INSERT INTO order_lines (
         order_id, line_no, sku_id, sku_text_raw, product_title, qty, unit_price, line_discount,
         unit_cost_snapshot, is_exchange_item
       ) VALUES ($1::bigint, $2, $3::bigint, $4, $5, $6, $7::numeric, 0, $8::numeric, $9)`,
      [orderId, lineNo, line.skuId, line.skuCode, line.title, line.qty, line.unitPrice, snapshot, line.exchangeItem],
    );
    lineNo += 1;
  }

  await writeAudit(
    client,
    orderId,
    "insert",
    { order_no: orderNo, exchange_type: type, original_order_no: original.order_no, sale_amount: saleAmount },
    input.actorId,
  );
  return { id: orderId, orderNo };
}

export async function classifyExchangeOrder(client: SqlClient, input: ClassifyExchangeInput): Promise<void> {
  const type = requireStaffType(input.exchangeType);
  const paymentMode = requirePaymentMode(input.paymentMode);
  const saleAmount = requireAmount(type, input.saleAmount);
  if (type === "defective_or_wrong" && paymentMode === "cod") {
    throw new ExchangeError("A defective or wrong replacement is not collected as COD.");
  }
  const original = await findOriginal(client, input.originalOrderNo);
  const current = await client.query<{ id: string; exchange_type: string | null }>(
    `SELECT id::text AS id, exchange_type::text AS exchange_type
     FROM orders WHERE id = $1::bigint AND deleted_at IS NULL`,
    [input.orderId],
  );
  const order = current.rows[0];
  if (!order) throw new ExchangeError("Order was not found.");
  if (!order.exchange_type) throw new ExchangeError("This order is not an exchange.");
  if (original.id === order.id) throw new ExchangeError("The original order is a different order.");

  const lines = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM order_lines WHERE order_id = $1::bigint AND removed_at IS NULL`,
    [order.id],
  );
  const added = new Set(type === "exchange_plus_items" ? input.addedLineIds : []);
  if (type === "exchange_plus_items") {
    if (added.size < 1) throw new ExchangeError("Mark the newly added items.");
    for (const id of added) {
      if (!lines.rows.some((line) => line.id === id)) throw new ExchangeError("A marked line is not on this order.");
    }
    if (added.size === lines.rows.length) throw new ExchangeError("Keep the exchanged item separate from the new items.");
  }

  await client.query(
    `UPDATE orders
     SET exchange_type = $2::exchange_type,
         original_order_id = $3::bigint,
         original_order_no_raw = $4,
         sale_amount = $5::numeric,
         payment_mode = $6::payment_mode,
         sale_amount_unknown = false
     WHERE id = $1::bigint`,
    [order.id, type, original.id, original.order_no, saleAmount, paymentMode],
  );

  for (const line of lines.rows) {
    await client.query(`UPDATE order_lines SET is_exchange_item = $2 WHERE id = $1::bigint`, [
      line.id,
      !added.has(line.id),
    ]);
  }

  await writeAudit(
    client,
    order.id,
    "update",
    { exchange_type: type, original_order_no: original.order_no, sale_amount: saleAmount, payment_mode: paymentMode },
    input.actorId,
  );
}

export async function linkImportedOriginal(client: SqlClient, orderId: string, originalOrderNo: string | null): Promise<void> {
  if (!originalOrderNo) return;
  const found = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM orders WHERE deleted_at IS NULL AND order_no = $1 AND id <> $2::bigint`,
    [originalOrderNo, orderId],
  );
  await client.query(
    `UPDATE orders
     SET original_order_no_raw = $2,
         original_order_id = $3::bigint
     WHERE id = $1::bigint`,
    [orderId, originalOrderNo, found.rows[0]?.id ?? null],
  );
}
