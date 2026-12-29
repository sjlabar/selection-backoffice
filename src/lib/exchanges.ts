import { withTransaction, query } from "@/lib/db";
import {
  classifyExchangeOrder,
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
