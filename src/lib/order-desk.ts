import "server-only";
import type { PoolClient } from "pg";
import { query, withTransaction } from "@/lib/db";
import {
  isManualOrderChannel,
  type ManualOrderChannel,
  type ManualOrderLineInput,
  type PickerSku,
} from "@/lib/order-desk-format";

export type { PickerSku };

export type CustomerMatch = {
  id: string;
  phone_norm: string;
  name: string | null;
  city: string | null;
  address: string | null;
};

export type DeliveryParcel = {
  shipment_id: string;
  order_id: string;
  order_no: string;
  customer_name: string | null;
  courier_name: string | null;
  cn: string | null;
  shipment_status: string;
  courier_returned: boolean;
  notes: string | null;
};

export type ManualOrderDraft = {
  channel: ManualOrderChannel;
  phone: string;
  name: string;
  city: string;
  address: string;
  paymentMode: "cod" | "bank_prepaid";
  advance: string;
  discount: string;
  notes: string | null;
  externalRef: string | null;
  lines: ManualOrderLineInput[];
  confirm: boolean;
  submitKey: string;
};

export async function listPickerSkus(): Promise<PickerSku[]> {
  return query<PickerSku>(`
    SELECT
      s.id::text,
      s.sku_code,
      p.product_code,
      p.name AS product_name,
      s.colour_no,
      s.is_legacy_code,
      sc.qty_available::int AS qty_available,
      s.selling_price::text AS selling_price
    FROM skus AS s
    JOIN products AS p ON p.id = s.product_id
    JOIN stock_current AS sc ON sc.sku_id = s.id
    WHERE s.status = 'active'
    ORDER BY s.sku_code
  `);
}

export async function findCustomerByPhone(phone: string): Promise<CustomerMatch | null> {
  const rows = await query<CustomerMatch>(
    `
    SELECT id::text, phone_norm, name, city, address
    FROM customers
    WHERE phone_norm = normalize_pk_phone($1)
    `,
    [phone],
  );
  return rows[0] ?? null;
}

export async function listDeliveryParcels(): Promise<DeliveryParcel[]> {
  return query<DeliveryParcel>(`
    SELECT
      s.id::text AS shipment_id,
      o.id::text AS order_id,
      o.order_no,
      COALESCE(o.ship_name, c.name) AS customer_name,
      cr.name AS courier_name,
      s.cn,
      s.status::text AS shipment_status,
      o.courier_returned_at IS NOT NULL AS courier_returned,
      o.notes
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    JOIN orders AS o ON o.id = so.order_id
    LEFT JOIN customers AS c ON c.id = o.customer_id
    LEFT JOIN couriers AS cr ON cr.id = s.courier_id
    WHERE s.delivery_method = 'courier'
      AND o.deleted_at IS NULL
      AND o.status = 'dispatched'
      AND s.status IN ('picked_up', 'in_transit', 'out_for_delivery')
    ORDER BY s.picked_up_at NULLS LAST, s.id, o.id
  `);
}

export async function listOrderEditLines(orderId: string): Promise<
  { sku_id: string; sku_code: string; qty: number; unit_price: string; line_discount: string }[]
> {
  return query(
    `
    SELECT
      ol.sku_id::text AS sku_id,
      s.sku_code,
      ol.qty,
      ol.unit_price::text,
      ol.line_discount::text
    FROM order_lines AS ol
    JOIN skus AS s ON s.id = ol.sku_id
    WHERE ol.order_id = $1::bigint
      AND ol.removed_at IS NULL
    ORDER BY ol.line_no
    `,
    [orderId],
  );
}

export async function listSkusForEdit(orderId: string): Promise<PickerSku[]> {
  const [active, current] = await Promise.all([
    listPickerSkus(),
    query<PickerSku>(
      `
      SELECT
        s.id::text,
        s.sku_code,
        p.product_code,
        p.name AS product_name,
        s.colour_no,
        s.is_legacy_code,
        sc.qty_available::int AS qty_available,
        s.selling_price::text AS selling_price
      FROM order_lines AS ol
      JOIN skus AS s ON s.id = ol.sku_id
      JOIN products AS p ON p.id = s.product_id
      JOIN stock_current AS sc ON sc.sku_id = s.id
      WHERE ol.order_id = $1::bigint
        AND ol.removed_at IS NULL
      `,
      [orderId],
    ),
  ]);
  const byId = new Map(active.map((sku) => [sku.id, sku]));
  for (const sku of current) {
    if (!byId.has(sku.id)) byId.set(sku.id, sku);
  }
  return [...byId.values()].sort((a, b) => a.sku_code.localeCompare(b.sku_code));
}

export async function orderHasActiveShipment(orderId: string): Promise<boolean> {
  const rows = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM shipment_orders WHERE order_id = $1::bigint AND is_active`,
    [orderId],
  );
  return (rows[0]?.n ?? 0) > 0;
}

export async function listOrderEdits(orderId: string): Promise<
  { id: string; reason: string | null; changed_at: Date; changed_by_name: string | null }[]
> {
  return query(
    `
    SELECT a.id::text, a.reason, a.changed_at, u.display_name AS changed_by_name
    FROM audit_log AS a
    LEFT JOIN users AS u ON u.id = a.changed_by
    WHERE a.table_name = 'orders'
      AND a.row_id = $1::bigint
      AND a.action = 'update'
    ORDER BY a.changed_at, a.id
    `,
    [orderId],
  );
}

export async function listOrderHistoryWithActor(orderId: string): Promise<
  {
    id: string;
    from_status: string | null;
    to_status: string;
    change_source: string;
    source_detail: string | null;
    changed_at: Date;
    changed_by_name: string | null;
  }[]
> {
  return query(
    `
    SELECT
      h.id::text,
      h.from_status::text,
      h.to_status::text,
      h.change_source,
      h.source_detail,
      h.changed_at,
      u.display_name AS changed_by_name
    FROM order_status_history AS h
    LEFT JOIN users AS u ON u.id = h.changed_by
    WHERE h.order_id = $1::bigint
    ORDER BY h.changed_at, h.id
    `,
    [orderId],
  );
}

function linesJson(lines: ManualOrderLineInput[]): string {
  return JSON.stringify(
    lines.map((line) => ({
      sku_id: line.skuId,
      qty: line.qty,
      unit_price: line.unitPrice,
      line_discount: line.lineDiscount,
    })),
  );
}

export async function createManualOrder(draft: ManualOrderDraft, actor: string): Promise<string> {
  if (!isManualOrderChannel(draft.channel)) {
    throw new Error("pick WhatsApp, Instagram, Facebook, reseller, or manual");
  }
  return withTransaction(async (client) => {
    const result = await client.query<{ id: string }>(
      `SELECT create_manual_order(
         $1::order_channel, $2, $3, $4, $5, $6::payment_mode, $7::numeric, $8::numeric,
         $9, $10, $11::jsonb, $12, $13, $14::bigint
       )::text AS id`,
      [
        draft.channel,
        draft.phone,
        draft.name,
        draft.city,
        draft.address,
        draft.paymentMode,
        draft.advance,
        draft.discount,
        draft.notes,
        draft.externalRef,
        linesJson(draft.lines),
        draft.confirm,
        draft.submitKey,
        actor,
      ],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("The order was not stored.");
    return id;
  });
}

export async function confirmStaffOrder(orderId: string, actor: string): Promise<void> {
  await withTransaction((client) =>
    client.query(`SELECT confirm_order($1::bigint, $2::bigint)`, [orderId, actor]),
  );
}

export async function cancelStaffOrder(orderId: string, reason: string, actor: string): Promise<void> {
  await withTransaction((client) =>
    client.query(`SELECT cancel_order($1::bigint, $2, $3::bigint)`, [orderId, reason, actor]),
  );
}

export async function setStaffCancelPending(orderId: string, pending: boolean, actor: string): Promise<void> {
  await withTransaction((client) =>
    client.query(`SELECT set_order_cancel_pending($1::bigint, $2, $3::bigint)`, [orderId, pending, actor]),
  );
}

export async function correctManualOrder(
  orderId: string,
  draft: Omit<ManualOrderDraft, "channel" | "confirm" | "submitKey">,
  actor: string,
): Promise<void> {
  await withTransaction((client) =>
    client.query(
      `SELECT correct_manual_order(
         $1::bigint, $2, $3, $4, $5, $6::payment_mode, $7::numeric, $8::numeric,
         $9, $10, $11::jsonb, $12::bigint
       )`,
      [
        orderId,
        draft.phone,
        draft.name,
        draft.city,
        draft.address,
        draft.paymentMode,
        draft.advance,
        draft.discount,
        draft.notes,
        draft.externalRef,
        linesJson(draft.lines),
        actor,
      ],
    ),
  );
}

export async function markParcelsDelivered(
  shipmentIds: readonly string[],
  deliveredOn: string,
  actor: string,
): Promise<{ applied: number; unchanged: number; errors: string[] }> {
  return withTransaction(async (client) => runMarks(client, shipmentIds, actor, deliveredOn, "delivered"));
}

export async function markParcelsCourierReturned(
  shipmentIds: readonly string[],
  actor: string,
): Promise<{ applied: number; unchanged: number; errors: string[] }> {
  return withTransaction(async (client) => runMarks(client, shipmentIds, actor, null, "returned"));
}

async function runMarks(
  client: PoolClient,
  shipmentIds: readonly string[],
  actor: string,
  deliveredOn: string | null,
  kind: "delivered" | "returned",
): Promise<{ applied: number; unchanged: number; errors: string[] }> {
  let applied = 0;
  let unchanged = 0;
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const shipmentId of shipmentIds) {
    if (seen.has(shipmentId)) continue;
    seen.add(shipmentId);
    await client.query("SAVEPOINT mark_one");
    try {
      const result =
        kind === "delivered"
          ? await client.query<{ result: string }>(
              `SELECT mark_parcel_delivered($1::bigint, $2::date, $3::bigint) AS result`,
              [shipmentId, deliveredOn, actor],
            )
          : await client.query<{ result: string }>(
              `SELECT mark_parcel_courier_returned($1::bigint, $2::bigint) AS result`,
              [shipmentId, actor],
            );
      const status = result.rows[0]?.result;
      if (status === "unchanged") unchanged += 1;
      else applied += 1;
      await client.query("RELEASE SAVEPOINT mark_one");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT mark_one");
      const message = err instanceof Error ? (err.message.split("\n")[0] ?? "Could not update") : "Could not update";
      errors.push(message);
    }
  }
  return { applied, unchanged, errors };
}
