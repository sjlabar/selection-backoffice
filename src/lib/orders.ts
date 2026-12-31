import {
  containsPattern,
  searchPhoneDigits,
  type OrderListFilters,
} from "@/lib/order-format";
import { query } from "@/lib/db";

export type OrderListRow = {
  id: string;
  order_no: string;
  order_date: string;
  channel: string;
  status: string;
  payment_status: string;
  cancel_pending: boolean;
  courier_returned: boolean;
  is_old_business: boolean;
  exchange_reason: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  notes: string | null;
  courier_cn: string | null;
};

export type OrderListResult = {
  rows: OrderListRow[];
  truncated: boolean;
};

export type OrderHeader = {
  id: string;
  order_no: string;
  channel: string;
  status: string;
  payment_status: string;
  payment_mode: string;
  order_date: string;
  cancel_pending: boolean;
  courier_returned_at: Date | null;
  is_old_business: boolean;
  sale_amount: string;
  discount_amount: string;
  advance_received: string;
  cod_amount: string;
  shopify_order_id: string | null;
  shopify_status_raw: string | null;
  external_ref: string | null;
  notes: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_city: string | null;
  customer_address: string | null;
  exchange_reason: string | null;
  original_order_id: string | null;
  original_order_no: string | null;
  original_order_no_raw: string | null;
  exchange_price_difference: string | null;
  exchange_courier_charge: string | null;
  exchange_amount_owed: string | null;
  exchange_returned_value: string | null;
  exchange_replacement_value: string | null;
};

export type OrderLineRow = {
  id: string;
  line_no: number;
  qty: number;
  unit_price: string;
  line_discount: string;
  product_title: string | null;
  sku_code: string | null;
  sku_text_raw: string | null;
  needs_review: boolean;
  removed_at: Date | null;
  unit_cost_snapshot?: string | null;
  line_profit?: string | null;
  margin_pct?: string | null;
};

export type OrderShipmentRow = {
  id: string;
  delivery_method: string;
  status: string;
  courier_name: string | null;
  cn: string | null;
  cn_pending: boolean;
  cn_added_at: Date | null;
  booked_at: Date;
  picked_up_at: Date | null;
  returned_at: Date | null;
  hand_delivered_note: string | null;
  loadsheet_no: string | null;
  cod_amount: string;
};

export type OrderHistoryRow = {
  id: string;
  from_status: string | null;
  to_status: string;
  change_source: string;
  source_detail: string | null;
  changed_at: Date;
};

const LIST_LIMIT = 200;

export async function listOrders(filters: OrderListFilters): Promise<OrderListResult> {
  const phoneDigits = filters.q ? searchPhoneDigits(filters.q) : null;
  const rows = await query<OrderListRow>(
    `
    SELECT
      o.id::text,
      o.order_no,
      o.order_date::text,
      o.channel::text AS channel,
      o.status::text AS status,
      o.payment_status::text AS payment_status,
      o.cancel_pending,
      o.courier_returned_at IS NOT NULL AS courier_returned,
      o.is_old_business,
      o.exchange_reason::text AS exchange_reason,
      COALESCE(c.name, o.ship_name) AS customer_name,
      COALESCE(c.phone_norm, o.ship_phone) AS customer_phone,
      o.notes,
      ship.courier_cn
    FROM orders AS o
    LEFT JOIN customers AS c ON c.id = o.customer_id
    LEFT JOIN LATERAL (
      SELECT
        CASE
          WHEN s.delivery_method = 'hand_delivered' THEN 'Hand delivery'
          WHEN s.cn_pending THEN coalesce(cr.name, 'Courier') || ' · CN pending'
          WHEN s.cn IS NOT NULL THEN coalesce(cr.name, 'Courier') || ' ' || s.cn
          ELSE NULL
        END AS courier_cn
      FROM shipment_orders AS so
      JOIN shipments AS s ON s.id = so.shipment_id
      LEFT JOIN couriers AS cr ON cr.id = s.courier_id
      WHERE so.order_id = o.id
        AND so.is_active
      LIMIT 1
    ) AS ship ON true
    WHERE o.deleted_at IS NULL
      AND ($1::text IS NULL OR o.status::text = $1)
      AND ($2::text IS NULL OR o.channel::text = $2)
      AND ($3::date IS NULL OR o.order_date >= $3::date)
      AND ($4::date IS NULL OR o.order_date <= $4::date)
      AND (
        $5::text IS NULL
        OR o.order_no ILIKE $5 ESCAPE '\\'
        OR (
          $6::text IS NOT NULL
          AND (
            c.phone_norm LIKE $6
            OR regexp_replace(coalesce(o.ship_phone, ''), '[^0-9]', '', 'g') LIKE $6
          )
        )
        OR EXISTS (
          SELECT 1
          FROM shipment_orders AS so
          JOIN shipments AS s ON s.id = so.shipment_id
          WHERE so.order_id = o.id
            AND so.is_active
            AND s.cn IS NOT NULL
            AND (
              s.cn ILIKE $5 ESCAPE '\\'
              OR s.cn = normalize_cn($7)
            )
        )
      )
    ORDER BY o.order_date DESC, o.id DESC
    LIMIT $8::int
    `,
    [
      filters.status,
      filters.channel,
      filters.from,
      filters.to,
      filters.q ? containsPattern(filters.q) : null,
      phoneDigits ? `%${phoneDigits}%` : null,
      filters.q,
      LIST_LIMIT + 1,
    ],
  );
  const truncated = rows.length > LIST_LIMIT;
  return { rows: truncated ? rows.slice(0, LIST_LIMIT) : rows, truncated };
}

export async function getOrderDetail(id: string, includeCost = false): Promise<{
  order: OrderHeader;
  lines: OrderLineRow[];
  history: OrderHistoryRow[];
  shipment: OrderShipmentRow | null;
} | null> {
  const orders = await query<OrderHeader>(
    `
    SELECT
      o.id::text,
      o.order_no,
      o.channel::text AS channel,
      o.status::text AS status,
      o.payment_status::text AS payment_status,
      o.payment_mode::text AS payment_mode,
      o.order_date::text,
      o.cancel_pending,
      o.courier_returned_at,
      o.is_old_business,
      o.sale_amount::text,
      o.discount_amount::text,
      o.advance_received::text,
      o.cod_amount::text,
      o.shopify_order_id::text,
      o.shopify_status_raw,
      o.external_ref,
      o.notes,
      COALESCE(o.ship_name, c.name) AS customer_name,
      COALESCE(o.ship_phone, c.phone_norm) AS customer_phone,
      COALESCE(o.ship_city, c.city) AS customer_city,
      COALESCE(o.ship_address, c.address) AS customer_address,
      o.exchange_reason::text AS exchange_reason,
      o.original_order_id::text AS original_order_id,
      orig.order_no AS original_order_no,
      o.original_order_no_raw,
      o.exchange_price_difference::text AS exchange_price_difference,
      o.exchange_courier_charge::text AS exchange_courier_charge,
      o.exchange_amount_owed::text AS exchange_amount_owed,
      o.exchange_returned_value::text AS exchange_returned_value,
      o.exchange_replacement_value::text AS exchange_replacement_value
    FROM orders AS o
    LEFT JOIN orders AS orig ON orig.id = o.original_order_id
    LEFT JOIN customers AS c ON c.id = o.customer_id
    WHERE o.id = $1::bigint
      AND o.deleted_at IS NULL
    `,
    [id],
  );
  const order = orders[0];
  if (!order) return null;

  const [lines, history, shipments] = await Promise.all([
    query<OrderLineRow>(
      `
      SELECT
        ol.id::text,
        ol.line_no,
        ol.qty,
        ol.unit_price::text,
        ol.line_discount::text,
        ol.product_title,
        s.sku_code,
        ol.sku_text_raw,
        ol.sku_id IS NULL AS needs_review,
        ol.removed_at
      FROM order_lines AS ol
      LEFT JOIN skus AS s ON s.id = ol.sku_id
      WHERE ol.order_id = $1::bigint
      ORDER BY ol.line_no
      `,
      [id],
    ).then(async (rows) => {
      if (!includeCost) return rows;
      const costs = await query<{ id: string; unit_cost_snapshot: string | null; line_profit: string | null; margin_pct: string | null }>(
        `
        SELECT id::text,
               unit_cost_snapshot::text,
               CASE
                 WHEN unit_cost_snapshot IS NULL THEN NULL
                 ELSE (unit_price * qty - line_discount - unit_cost_snapshot * qty)::text
               END AS line_profit,
               CASE
                 WHEN unit_cost_snapshot IS NULL OR (unit_price * qty - line_discount) = 0 THEN NULL
                 ELSE round(((unit_price * qty - line_discount - unit_cost_snapshot * qty) * 100)
                   / (unit_price * qty - line_discount), 1)::text
               END AS margin_pct
        FROM order_lines
        WHERE order_id = $1::bigint
        `,
        [id],
      );
      const byId = new Map(costs.map((row) => [row.id, row]));
      return rows.map((row) => {
        const cost = byId.get(row.id);
        return cost
          ? { ...row, unit_cost_snapshot: cost.unit_cost_snapshot, line_profit: cost.line_profit, margin_pct: cost.margin_pct }
          : row;
      });
    }),
    query<OrderHistoryRow>(
      `
      SELECT
        id::text,
        from_status::text,
        to_status::text,
        change_source,
        source_detail,
        changed_at
      FROM order_status_history
      WHERE order_id = $1::bigint
      ORDER BY changed_at, id
      `,
      [id],
    ),
    query<OrderShipmentRow>(
      `
      SELECT
        s.id::text,
        s.delivery_method::text AS delivery_method,
        s.status::text AS status,
        c.name AS courier_name,
        s.cn,
        s.cn_pending,
        s.cn_added_at,
        s.booked_at,
        s.picked_up_at,
        s.returned_at,
        s.hand_delivered_note,
        l.loadsheet_no,
        s.cod_amount::text
      FROM shipment_orders AS so
      JOIN shipments AS s ON s.id = so.shipment_id
      LEFT JOIN couriers AS c ON c.id = s.courier_id
      LEFT JOIN loadsheets AS l ON l.id = s.loadsheet_id
      WHERE so.order_id = $1::bigint
        AND so.is_active
      ORDER BY so.linked_at DESC, so.id DESC
      LIMIT 1
      `,
      [id],
    ),
  ]);

  return { order, lines, history, shipment: shipments[0] ?? null };
}
