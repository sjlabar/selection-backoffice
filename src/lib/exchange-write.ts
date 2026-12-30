import {
  exchangeMoney,
  isStaffExchangeReason,
  normalizeOrderNoInput,
  paisaFromMoney,
  moneyFromPaisa,
  type StaffExchangeReason,
} from "@/lib/exchange-format";
import { parseMoney } from "@/lib/import-skus";
import type { SqlClient } from "@/lib/import-run";
import { formatManualOrderNo, manualOrderSerial } from "@/lib/sheet-status";

export class ExchangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExchangeError";
  }
}

export type ReturnPick = {
  lineId: string;
  qty: number;
  unitPrice: string;
};

export type ReplacementPick = {
  skuId: string;
  qty: number;
  unitPrice: string;
};

export type CreateExchangeInput = {
  originalOrderNo: string;
  reason: string;
  paymentMode: string;
  courierCharge: string;
  returns: ReturnPick[];
  replacements: ReplacementPick[];
  notes: string;
  actorId: string | null;
  orderDate: string;
};

export type ClassifyExchangeInput = {
  orderId: string;
  originalOrderNo: string;
  reason: string;
  paymentMode: string;
  courierCharge: string;
  returnedValue: string;
  replacementValue: string;
  actorId: string | null;
};

type OriginalOrder = {
  id: string;
  order_no: string;
  customer_id: string | null;
  ship_name: string | null;
  ship_phone: string | null;
  ship_city: string | null;
  ship_address: string | null;
};

function requireReason(value: string): StaffExchangeReason {
  if (!isStaffExchangeReason(value)) throw new ExchangeError("Pick Customer choice or Our mistake / defective.");
  return value;
}

function requirePaymentMode(value: string): "cod" | "bank_prepaid" {
  if (value === "cod" || value === "bank_prepaid") return value;
  throw new ExchangeError("Payment is COD or bank prepaid.");
}

function requireMoney(raw: string, label: string): string {
  const parsed = parseMoney(raw.trim() === "" ? "0" : raw);
  if (!parsed.ok) throw new ExchangeError(label);
  return parsed.amount;
}

async function findOriginal(client: SqlClient, raw: string): Promise<OriginalOrder> {
  const orderNo = normalizeOrderNoInput(raw);
  if (!orderNo) throw new ExchangeError("Enter the original order number.");
  const found = await client.query<OriginalOrder>(
    `
    SELECT id::text AS id, order_no, customer_id::text AS customer_id,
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
  const rows = await client.query<{ order_no: string }>(`SELECT order_no FROM orders WHERE order_no ~ '^M-[0-9]+$'`);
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

async function requireActiveSku(
  client: SqlClient,
  skuId: string,
): Promise<{ id: string; sku_code: string; name: string | null }> {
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

function lineTotal(qty: number, unitPrice: string): number {
  return qty * paisaFromMoney(unitPrice);
}

export async function createExchangeOrder(
  client: SqlClient,
  input: CreateExchangeInput,
): Promise<{ id: string; orderNo: string }> {
  const reason = requireReason(input.reason);
  const paymentMode = reason === "our_mistake" ? "bank_prepaid" : requirePaymentMode(input.paymentMode);
  const courier = reason === "our_mistake" ? "0.00" : requireMoney(input.courierCharge, "Courier charges must be a PKR amount.");
  const original = await findOriginal(client, input.originalOrderNo);
  if (input.returns.length === 0) throw new ExchangeError("Pick the item coming back.");
  if (input.replacements.length === 0) throw new ExchangeError("Pick the replacement going out.");

  let returnedPaisa = 0;
  for (const pick of input.returns) {
    if (!Number.isInteger(pick.qty) || pick.qty < 1) throw new ExchangeError("Returned quantity is a whole number of 1 or more.");
    const price = requireMoney(pick.unitPrice, "Enter the price of the returned item.");
    const line = await client.query<{ id: string; qty: number; order_id: string }>(
      `SELECT id::text AS id, qty, order_id::text AS order_id
       FROM order_lines WHERE id = $1::bigint AND removed_at IS NULL`,
      [pick.lineId],
    );
    const row = line.rows[0];
    if (!row || row.order_id !== original.id) throw new ExchangeError("The returned item is not on the original order.");
    if (pick.qty > row.qty) throw new ExchangeError("Returned quantity cannot exceed the original line.");
    returnedPaisa += lineTotal(pick.qty, price);
  }

  let replacementPaisa = 0;
  const replacementRows: { skuId: string; skuCode: string; title: string | null; qty: number; unitPrice: string }[] = [];
  for (const pick of input.replacements) {
    if (!Number.isInteger(pick.qty) || pick.qty < 1) throw new ExchangeError("Replacement quantity is a whole number of 1 or more.");
    const price = requireMoney(pick.unitPrice, "Enter the price of the replacement.");
    const sku = await requireActiveSku(client, pick.skuId);
    replacementPaisa += lineTotal(pick.qty, price);
    replacementRows.push({ skuId: sku.id, skuCode: sku.sku_code, title: sku.name, qty: pick.qty, unitPrice: price });
  }

  const money = exchangeMoney({
    reason,
    returnedValue: moneyFromPaisa(returnedPaisa),
    replacementValue: moneyFromPaisa(replacementPaisa),
    courierCharge: courier,
  });

  const orderNo = await nextManualOrderNo(client);
  const notes = input.notes.trim() === "" ? `Exchange ${original.order_no}` : input.notes.trim();
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO orders (
       order_no, channel, customer_id, ship_name, ship_phone, ship_city, ship_address,
       order_date, status, sale_amount, discount_amount, advance_received, payment_mode, payment_status,
       notes, created_by, exchange_reason, original_order_id, original_order_no_raw,
       exchange_returned_value, exchange_replacement_value, exchange_price_difference,
       exchange_courier_charge, exchange_amount_owed
     ) VALUES (
       $1, 'manual', $2::bigint, $3, $4, $5, $6,
       $7::date, 'confirmed', $8::numeric, 0, 0, $9::payment_mode, 'pending',
       $10, $11::bigint, $12::exchange_reason, $13::bigint, $14,
       $15::numeric, $16::numeric, $17::numeric, $18::numeric, $19::numeric
     )
     RETURNING id::text AS id`,
    [
      orderNo,
      original.customer_id,
      original.ship_name,
      original.ship_phone,
      original.ship_city,
      original.ship_address,
      input.orderDate,
      money.amountToCollect,
      paymentMode,
      notes,
      input.actorId,
      reason,
      original.id,
      original.order_no,
      money.returnedValue,
      money.replacementValue,
      money.priceDifference,
      money.courierCharge,
      money.amountOwed,
    ],
  );
  const orderId = inserted.rows[0]?.id;
  if (!orderId) throw new ExchangeError("The exchange order was not created.");

  await client.query(
    `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_by)
     VALUES ($1::bigint, NULL, 'confirmed', 'user', 'exchange', $2::bigint)`,
    [orderId, input.actorId],
  );

  for (const pick of input.returns) {
    const price = requireMoney(pick.unitPrice, "Enter the price of the returned item.");
    await client.query(
      `INSERT INTO exchange_return_lines (exchange_order_id, original_order_line_id, qty, unit_price)
       VALUES ($1::bigint, $2::bigint, $3, $4::numeric)`,
      [orderId, pick.lineId, pick.qty, price],
    );
  }

  let lineNo = 1;
  for (const line of replacementRows) {
    const snapshot = await costOn(client, line.skuId, input.orderDate);
    await client.query(
      `INSERT INTO order_lines (
         order_id, line_no, sku_id, sku_text_raw, product_title, qty, unit_price, line_discount, unit_cost_snapshot
       ) VALUES ($1::bigint, $2, $3::bigint, $4, $5, $6, $7::numeric, 0, $8::numeric)`,
      [orderId, lineNo, line.skuId, line.skuCode, line.title, line.qty, line.unitPrice, snapshot],
    );
    lineNo += 1;
  }

  await writeAudit(
    client,
    orderId,
    "insert",
    {
      order_no: orderNo,
      exchange_reason: reason,
      original_order_no: original.order_no,
      price_difference: money.priceDifference,
      amount_to_collect: money.amountToCollect,
      amount_owed: money.amountOwed,
    },
    input.actorId,
  );
  return { id: orderId, orderNo };
}

export async function classifyExchangeOrder(client: SqlClient, input: ClassifyExchangeInput): Promise<void> {
  const reason = requireReason(input.reason);
  const paymentMode = reason === "our_mistake" ? "bank_prepaid" : requirePaymentMode(input.paymentMode);
  const courier = reason === "our_mistake" ? "0.00" : requireMoney(input.courierCharge, "Courier charges must be a PKR amount.");
  const returnedValue = requireMoney(input.returnedValue, "Enter the value of the returned item.");
  const replacementValue = requireMoney(input.replacementValue, "Enter the value of the replacement.");
  const original = await findOriginal(client, input.originalOrderNo);
  const current = await client.query<{ id: string; exchange_reason: string | null }>(
    `SELECT id::text AS id, exchange_reason::text AS exchange_reason
     FROM orders WHERE id = $1::bigint AND deleted_at IS NULL`,
    [input.orderId],
  );
  const order = current.rows[0];
  if (!order) throw new ExchangeError("Order was not found.");
  if (!order.exchange_reason) throw new ExchangeError("This order is not an exchange.");
  if (original.id === order.id) throw new ExchangeError("The original order is a different order.");

  const money = exchangeMoney({
    reason,
    returnedValue,
    replacementValue,
    courierCharge: courier,
  });

  await client.query(
    `UPDATE orders
     SET exchange_reason = $2::exchange_reason,
         original_order_id = $3::bigint,
         original_order_no_raw = $4,
         sale_amount = $5::numeric,
         payment_mode = $6::payment_mode,
         sale_amount_unknown = false,
         exchange_returned_value = $7::numeric,
         exchange_replacement_value = $8::numeric,
         exchange_price_difference = $9::numeric,
         exchange_courier_charge = $10::numeric,
         exchange_amount_owed = $11::numeric
     WHERE id = $1::bigint`,
    [
      order.id,
      reason,
      original.id,
      original.order_no,
      money.amountToCollect,
      paymentMode,
      money.returnedValue,
      money.replacementValue,
      money.priceDifference,
      money.courierCharge,
      money.amountOwed,
    ],
  );

  await writeAudit(
    client,
    order.id,
    "update",
    { exchange_reason: reason, original_order_no: original.order_no, price_difference: money.priceDifference },
    input.actorId,
  );
}

export async function createCustomerOrder(
  client: SqlClient,
  input: {
    originalOrderNo: string;
    skuId: string;
    qty: number;
    unitPrice: string;
    paymentMode: string;
    actorId: string | null;
    orderDate: string;
  },
): Promise<{ id: string; orderNo: string }> {
  const original = await findOriginal(client, input.originalOrderNo);
  const paymentMode = requirePaymentMode(input.paymentMode);
  if (!Number.isInteger(input.qty) || input.qty < 1) throw new ExchangeError("Quantity is a whole number of 1 or more.");
  const price = requireMoney(input.unitPrice, "Enter the price of the new item.");
  const sku = await requireActiveSku(client, input.skuId);
  const sale = moneyFromPaisa(lineTotal(input.qty, price));
  const orderNo = await nextManualOrderNo(client);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO orders (
       order_no, channel, customer_id, ship_name, ship_phone, ship_city, ship_address,
       order_date, status, sale_amount, payment_mode, payment_status, notes, created_by
     ) VALUES (
       $1, 'manual', $2::bigint, $3, $4, $5, $6,
       $7::date, 'confirmed', $8::numeric, $9::payment_mode, 'pending', $10, $11::bigint
     )
     RETURNING id::text AS id`,
    [
      orderNo,
      original.customer_id,
      original.ship_name,
      original.ship_phone,
      original.ship_city,
      original.ship_address,
      input.orderDate,
      sale,
      paymentMode,
      `New order for the same customer as ${original.order_no}`,
      input.actorId,
    ],
  );
  const orderId = inserted.rows[0]?.id;
  if (!orderId) throw new ExchangeError("The new order was not created.");
  await client.query(
    `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_by)
     VALUES ($1::bigint, NULL, 'confirmed', 'user', 'new order', $2::bigint)`,
    [orderId, input.actorId],
  );
  const snapshot = await costOn(client, sku.id, input.orderDate);
  await client.query(
    `INSERT INTO order_lines (order_id, line_no, sku_id, sku_text_raw, product_title, qty, unit_price, unit_cost_snapshot)
     VALUES ($1::bigint, 1, $2::bigint, $3, $4, $5, $6::numeric, $7::numeric)`,
    [orderId, sku.id, sku.sku_code, sku.name, input.qty, price, snapshot],
  );
  return { id: orderId, orderNo };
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
