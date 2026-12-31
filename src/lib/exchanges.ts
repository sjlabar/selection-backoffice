import { query, withTransaction } from "@/lib/db";
import {
  classifyExchangeOrder,
  createCustomerOrder,
  createExchangeOrder,
  ExchangeError,
  type ClassifyExchangeInput,
  type CreateExchangeInput,
} from "@/lib/exchange-write";

export { ExchangeError };

export type ExchangeSkuOption = {
  id: string;
  sku_code: string;
  name: string | null;
};

export type OriginalOrderChoice = {
  id: string;
  order_no: string;
  customer_name: string | null;
  ship_phone: string | null;
  lines: {
    id: string;
    sku_code: string | null;
    sku_text_raw: string | null;
    qty: number;
    unit_price: string;
  }[];
};

export type LinkedReplacement = {
  original_order_id: string;
  replacement_order_id: string;
  replacement_order_no: string;
};

export function listExchangeSkuOptions(): Promise<ExchangeSkuOption[]> {
  return query<ExchangeSkuOption>(`
    SELECT s.id::text AS id, s.sku_code, p.name
    FROM skus AS s
    JOIN products AS p ON p.id = s.product_id
    WHERE s.status = 'active'
    ORDER BY s.sku_code
  `);
}

export async function loadOriginalOrderChoice(orderNo: string): Promise<OriginalOrderChoice | null> {
  const orders = await query<{ id: string; order_no: string; customer_name: string | null; ship_phone: string | null }>(
    `
    SELECT o.id::text AS id, o.order_no, coalesce(o.ship_name, c.name) AS customer_name,
           coalesce(o.ship_phone, c.phone_norm) AS ship_phone
    FROM orders AS o
    LEFT JOIN customers AS c ON c.id = o.customer_id
    WHERE o.deleted_at IS NULL
      AND o.order_no IN ($1, '#' || regexp_replace($1, '^#', ''))
    ORDER BY CASE WHEN o.order_no = $1 THEN 0 ELSE 1 END, o.id
    LIMIT 1
    `,
    [orderNo],
  );
  const order = orders[0];
  if (!order) return null;
  const lines = await query<OriginalOrderChoice["lines"][number]>(
    `
    SELECT ol.id::text AS id, s.sku_code, ol.sku_text_raw, ol.qty, ol.unit_price::text AS unit_price
    FROM order_lines AS ol
    LEFT JOIN skus AS s ON s.id = ol.sku_id
    WHERE ol.order_id = $1::bigint AND ol.removed_at IS NULL
    ORDER BY ol.line_no
    `,
    [order.id],
  );
  return { ...order, lines };
}

export async function listLinkedReplacements(originalOrderId: string): Promise<LinkedReplacement[]> {
  return query<LinkedReplacement>(
    `
    SELECT original_order_id::text AS original_order_id,
           id::text AS replacement_order_id,
           order_no AS replacement_order_no
    FROM orders
    WHERE deleted_at IS NULL
      AND original_order_id = $1::bigint
    ORDER BY id
    `,
    [originalOrderId],
  );
}

export async function replacementNoForOriginalOrders(orderIds: string[]): Promise<string | null> {
  if (orderIds.length === 0) return null;
  const rows = await query<{ order_no: string }>(
    `
    SELECT order_no
    FROM orders
    WHERE deleted_at IS NULL
      AND original_order_id = ANY ($1::bigint[])
    ORDER BY id DESC
    LIMIT 1
    `,
    [orderIds],
  );
  return rows[0]?.order_no ?? null;
}

export async function saveNewExchange(input: CreateExchangeInput): Promise<{ id: string; orderNo: string }> {
  return withTransaction((client) => createExchangeOrder(client, input));
}

export async function saveClassifiedExchange(input: ClassifyExchangeInput): Promise<void> {
  await withTransaction((client) => classifyExchangeOrder(client, input));
}

export async function saveCustomerOrder(input: {
  originalOrderNo: string;
  skuId: string;
  qty: number;
  unitPrice: string;
  paymentMode: string;
  actorId: string | null;
  orderDate: string;
}): Promise<{ id: string; orderNo: string }> {
  return withTransaction((client) => createCustomerOrder(client, input));
}
