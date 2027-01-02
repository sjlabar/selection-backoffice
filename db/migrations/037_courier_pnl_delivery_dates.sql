-- P&L month for a courier-tracked delivery.
-- Plain Postgres. This migration does not call a courier.
--
-- Migration 033 already lets P&L ignore import history clocks: an import-only
-- delivered row uses imported_delivery_at (tracking, else statement, else
-- shipment, else order date). Migration 034 keeps imported history
-- chronological, so a nightly re-import can stamp Dispatched on 1 Jan even
-- when the parcel moved in December.
--
-- The first tracking run then writes a courier Delivered row. That makes
-- order_history_is_import_only false, so P&L fell back to history.changed_at.
-- tracking_status_history_at cannot stamp that row earlier than the January
-- import row, so a 26 Dec delivery still landed in January.
--
-- History stays chronological. P&L and delivered-not-paid now use
-- imported_delivery_at for a courier-tracked delivery as well, matching the
-- import path. Staff-marked deliveries keep their own history date.

CREATE OR REPLACE VIEW pnl_order_events AS
SELECT
  base.order_id,
  base.order_no,
  base.channel,
  base.channel_group,
  base.payment_mode,
  base.payment_status,
  base.sale_amount,
  base.is_old_business,
  base.to_status,
  base.changed_at,
  base.month,
  bool_or(base.to_status = 'delivered') OVER (PARTITION BY base.order_id) AS was_delivered,
  base.sale_amount_unknown,
  base.exchange_reason,
  base.exchange_price_difference,
  base.exchange_courier_charge
FROM (
  SELECT DISTINCT ON (o.id, h.to_status)
    o.id AS order_id,
    o.order_no,
    o.channel,
    CASE o.channel
      WHEN 'shopify' THEN 'shopify'
      WHEN 'whatsapp' THEN 'whatsapp'
      ELSE 'manual_other'
    END AS channel_group,
    o.payment_mode,
    o.payment_status,
    o.sale_amount,
    o.is_old_business,
    h.to_status,
    CASE
      WHEN h.to_status = 'delivered'
       AND (
         order_history_is_import_only(o.id)
         OR h.change_source = 'courier'
         OR EXISTS (
           SELECT 1
           FROM shipment_orders AS so
           JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
           WHERE so.order_id = o.id
             AND e.mapped_status = 'delivered'
         )
       )
        THEN imported_delivery_at(o.id)
      WHEN h.change_source = 'import'
       AND h.to_status = 'returned'
       AND order_history_is_import_only(o.id)
        THEN imported_return_at(o.id)
      ELSE h.changed_at
    END AS changed_at,
    pkt_month(
      CASE
        WHEN h.to_status = 'delivered'
         AND (
           order_history_is_import_only(o.id)
           OR h.change_source = 'courier'
           OR EXISTS (
             SELECT 1
             FROM shipment_orders AS so
             JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
             WHERE so.order_id = o.id
               AND e.mapped_status = 'delivered'
           )
         )
          THEN imported_delivery_at(o.id)
        WHEN h.change_source = 'import'
         AND h.to_status = 'returned'
         AND order_history_is_import_only(o.id)
          THEN imported_return_at(o.id)
        ELSE h.changed_at
      END
    ) AS month,
    o.sale_amount_unknown,
    o.exchange_reason,
    o.exchange_price_difference,
    o.exchange_courier_charge
  FROM orders AS o
  JOIN order_status_history AS h ON h.order_id = o.id
  WHERE o.deleted_at IS NULL
    AND h.to_status IN ('delivered', 'returned', 'cancelled')
  ORDER BY o.id, h.to_status, h.changed_at, h.id
) AS base;

COMMENT ON VIEW pnl_order_events IS
  'Delivered, returned, and cancelled orders by Asia/Karachi month. Import-only and courier-tracked deliveries use the best available courier, shipment, or order date. History clocks stay chronological.';

CREATE OR REPLACE VIEW settlements_delivered_not_paid AS
SELECT
  s.id AS shipment_id,
  s.cn,
  c.name AS courier,
  COALESCE(
    CASE
      WHEN so_one.order_id IS NOT NULL
       AND (
         order_history_is_import_only(so_one.order_id)
         OR EXISTS (
           SELECT 1
           FROM order_status_history AS h
           WHERE h.order_id = so_one.order_id
             AND h.to_status = 'delivered'
             AND h.change_source = 'courier'
         )
         OR EXISTS (
           SELECT 1
           FROM shipment_tracking_events AS e
           WHERE e.shipment_id = s.id
             AND e.mapped_status = 'delivered'
         )
       )
        THEN imported_delivery_at(so_one.order_id)
      ELSE s.delivered_at
    END,
    s.delivered_at
  ) AS delivered_at,
  min(o.order_date) AS order_date,
  COALESCE(
    (
      CASE
        WHEN so_one.order_id IS NOT NULL
         AND (
           order_history_is_import_only(so_one.order_id)
           OR EXISTS (
             SELECT 1
             FROM order_status_history AS h
             WHERE h.order_id = so_one.order_id
               AND h.to_status = 'delivered'
               AND h.change_source = 'courier'
           )
           OR EXISTS (
             SELECT 1
             FROM shipment_tracking_events AS e
             WHERE e.shipment_id = s.id
               AND e.mapped_status = 'delivered'
           )
         )
          THEN imported_delivery_at(so_one.order_id)
        ELSE s.delivered_at
      END
    )::date,
    s.delivered_at::date,
    min(o.order_date)
  ) AS aging_from_date,
  (
    COALESCE(
      CASE
        WHEN so_one.order_id IS NOT NULL
         AND (
           order_history_is_import_only(so_one.order_id)
           OR EXISTS (
             SELECT 1
             FROM order_status_history AS h
             WHERE h.order_id = so_one.order_id
               AND h.to_status = 'delivered'
               AND h.change_source = 'courier'
           )
           OR EXISTS (
             SELECT 1
             FROM shipment_tracking_events AS e
             WHERE e.shipment_id = s.id
               AND e.mapped_status = 'delivered'
           )
         )
          THEN imported_delivery_at(so_one.order_id)
        ELSE s.delivered_at
      END,
      s.delivered_at
    ) IS NULL
  ) AS aging_from_order_date,
  (
    now()::date - COALESCE(
      (
        CASE
          WHEN so_one.order_id IS NOT NULL
           AND (
             order_history_is_import_only(so_one.order_id)
             OR EXISTS (
               SELECT 1
               FROM order_status_history AS h
               WHERE h.order_id = so_one.order_id
                 AND h.to_status = 'delivered'
                 AND h.change_source = 'courier'
             )
             OR EXISTS (
               SELECT 1
               FROM shipment_tracking_events AS e
               WHERE e.shipment_id = s.id
                 AND e.mapped_status = 'delivered'
             )
           )
            THEN imported_delivery_at(so_one.order_id)
          ELSE s.delivered_at
        END
      )::date,
      s.delivered_at::date,
      min(o.order_date)
    )
  ) AS days_waiting,
  (
    (
      now()::date - COALESCE(
        (
          CASE
            WHEN so_one.order_id IS NOT NULL
             AND (
               order_history_is_import_only(so_one.order_id)
               OR EXISTS (
                 SELECT 1
                 FROM order_status_history AS h
                 WHERE h.order_id = so_one.order_id
                   AND h.to_status = 'delivered'
                   AND h.change_source = 'courier'
               )
               OR EXISTS (
                 SELECT 1
                 FROM shipment_tracking_events AS e
                 WHERE e.shipment_id = s.id
                   AND e.mapped_status = 'delivered'
               )
             )
              THEN imported_delivery_at(so_one.order_id)
            ELSE s.delivered_at
          END
        )::date,
        s.delivered_at::date,
        min(o.order_date)
      )
    )
    > (
      SELECT value::integer
      FROM app_settings
      WHERE key = 'delivered_not_paid_late_days'
    )
  ) AS is_late,
  s.cod_amount,
  array_agg(o.order_no ORDER BY o.order_no) AS order_nos
FROM shipments AS s
LEFT JOIN couriers AS c ON c.id = canonical_courier_id(s.courier_id)
LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
LEFT JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
LEFT JOIN LATERAL (
  SELECT so2.order_id
  FROM shipment_orders AS so2
  WHERE so2.shipment_id = s.id AND so2.is_active
  ORDER BY so2.id
  LIMIT 1
) AS so_one ON true
WHERE s.status = 'delivered'
  AND s.cod_amount > 0
  AND NOT EXISTS (
    SELECT 1
    FROM settlement_lines AS l
    WHERE l.shipment_id = s.id
      AND l.line_type = 'cod_payment'
      AND l.cod_collected > 0
      AND NOT l.is_void
  )
GROUP BY s.id, c.name, so_one.order_id;

COMMENT ON VIEW settlements_delivered_not_paid IS
  'Delivered COD with no live COD payment. Ageing uses the best courier, shipment, or order delivery date for import-only and courier-tracked parcels.';
