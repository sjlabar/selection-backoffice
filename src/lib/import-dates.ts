import type { SqlClient } from "@/lib/import-run";
import type { SheetOrderStatus } from "@/lib/sheet-status";

export function orderDateStamp(orderDate: string): string {
  return `${orderDate}T12:00:00+05:00`;
}

export function runDateStamp(snapshot: Date): string {
  return snapshot.toISOString();
}

/** First history stamp: delivered/returned/cancelled use the order date. Daily newly-delivered uses the run. */
export function firstImportHistoryAt(status: SheetOrderStatus, orderDate: string, snapshot: Date): string {
  if (status === "delivered" || status === "returned" || status === "cancelled") {
    return orderDateStamp(orderDate);
  }
  return runDateStamp(snapshot);
}

export async function nextImportHistoryAt(client: SqlClient, orderId: string, desired: string): Promise<string> {
  const rows = await client.query<{ at: string }>(
    `SELECT import_status_history_at($1::bigint, $2::timestamptz)::text AS at`,
    [orderId, desired],
  );
  const at = rows.rows[0]?.at;
  if (!at) throw new Error("The next status history timestamp was not computed.");
  return at;
}

export async function refreshImportedDatesForOrders(client: SqlClient, orderIds: string[]): Promise<void> {
  if (orderIds.length === 0) return;
  await client.query(`SELECT set_config('selection.import_date_repair', '1', true)`);
  try {
    await client.query(
      `UPDATE order_status_history AS h
       SET changed_at = GREATEST(
         CASE h.to_status
           WHEN 'delivered' THEN imported_delivery_at(h.order_id)
           WHEN 'returned' THEN imported_return_at(h.order_id)
           ELSE h.changed_at
         END,
         coalesce(
           (
             SELECT max(prev.changed_at) + interval '1 microsecond'
             FROM order_status_history AS prev
             WHERE prev.order_id = h.order_id AND prev.id <> h.id
           ),
           CASE h.to_status
             WHEN 'delivered' THEN imported_delivery_at(h.order_id)
             WHEN 'returned' THEN imported_return_at(h.order_id)
             ELSE h.changed_at
           END
         )
       )
       WHERE h.order_id = ANY ($1::bigint[])
         AND h.change_source = 'import'
         AND h.to_status IN ('delivered', 'returned')
         AND h.from_status IS NULL
         AND order_history_is_import_only(h.order_id)`,
      [orderIds],
    );
  } finally {
    await client.query(`SELECT set_config('selection.import_date_repair', '', true)`);
  }

  await client.query(`SELECT set_config('selection.shipment_status_write', '1', true)`);
  await client.query(
    `UPDATE shipments AS s
     SET delivered_at = h.changed_at
     FROM shipment_orders AS so
     JOIN order_status_history AS h
       ON h.order_id = so.order_id
      AND h.to_status = 'delivered'
      AND h.change_source = 'import'
      AND h.from_status IS NOT NULL
     WHERE so.shipment_id = s.id
       AND so.is_active
       AND s.booking_source = 'import'
       AND so.order_id = ANY ($1::bigint[])
       AND order_history_is_import_only(so.order_id)
       AND s.status = 'delivered'`,
    [orderIds],
  );
  await client.query(
    `UPDATE shipments AS s
     SET returned_at = h.changed_at
     FROM shipment_orders AS so
     JOIN order_status_history AS h
       ON h.order_id = so.order_id
      AND h.to_status = 'returned'
      AND h.change_source = 'import'
      AND h.from_status IS NOT NULL
     WHERE so.shipment_id = s.id
       AND so.order_id = ANY ($1::bigint[])
       AND order_history_is_import_only(so.order_id)
       AND s.status = 'returned'`,
    [orderIds],
  );
  await client.query(`SELECT set_config('selection.shipment_status_write', '', true)`);
}

export async function deliveryAtForOrder(client: SqlClient, orderId: string): Promise<string | null> {
  const rows = await client.query<{ at: string | null }>(
    `SELECT imported_delivery_at($1::bigint)::text AS at`,
    [orderId],
  );
  return rows.rows[0]?.at ?? null;
}

export async function returnAtForOrder(client: SqlClient, orderId: string): Promise<string | null> {
  const rows = await client.query<{ at: string | null }>(
    `SELECT imported_return_at($1::bigint)::text AS at`,
    [orderId],
  );
  return rows.rows[0]?.at ?? null;
}

export async function openingStockCutoverDone(client: SqlClient): Promise<boolean> {
  const rows = await client.query<{ done: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM stock_count_sessions WHERE status = 'approved'
     ) AS done`,
  );
  return rows.rows[0]?.done === true;
}
