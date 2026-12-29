-- Orders importer: keep history rows that used to be rejected.
-- Plain Postgres. No extensions.
--
-- Phone: 0092…, +92 03…, and 92 03… rewrite to 03XXXXXXXXX.
-- Status: Cancelled (Merged) is cancelled. Cancel Pending stays a flag.
-- Qty 0 is allowed so a blank or zero sheet qty can be stored with a flag.
-- sale_amount_unknown marks a blank Sale Amount stored as 0.00 so P&L can
-- leave that delivered order out of sales and list it as a data gap.

CREATE OR REPLACE FUNCTION normalize_pk_phone(raw text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN national ~ '^03[0-9]{9}$' THEN national
    WHEN national ~ '^3[0-9]{9}$' THEN '0' || national
    ELSE NULL
  END
  FROM (
    SELECT CASE
      WHEN digits LIKE '00%' THEN substr(digits, 3)
      ELSE digits
    END AS intl
    FROM (
      SELECT regexp_replace(coalesce(raw, ''), '[^0-9]', '', 'g') AS digits
    ) AS cleaned
  ) AS stripped
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN intl LIKE '92%' THEN substr(intl, 3)
      ELSE intl
    END AS national
  ) AS local;
$$;

COMMENT ON FUNCTION normalize_pk_phone(text) IS
  'Sheet or typed phone → customers.phone_norm. Accepts 03, 3, 92, 0092, and 92 followed by a leading 0. NULL when it is not a Pakistani mobile.';

CREATE OR REPLACE FUNCTION map_sheet_order_status(raw text) RETURNS order_status
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE lower(btrim(coalesce(raw, '')))
    WHEN 'placed' THEN 'placed'::order_status
    WHEN 'confirmed' THEN 'confirmed'::order_status
    WHEN 'booked' THEN 'confirmed'::order_status
    WHEN 'pending' THEN 'confirmed'::order_status
    WHEN 'dispatched' THEN 'dispatched'::order_status
    WHEN 'fulfilled' THEN 'dispatched'::order_status
    WHEN 'in transit' THEN 'dispatched'::order_status
    WHEN 'delivered' THEN 'delivered'::order_status
    WHEN 'returned' THEN 'returned'::order_status
    WHEN 'returned (rto)' THEN 'returned'::order_status
    WHEN 'rto' THEN 'returned'::order_status
    WHEN 'cancelled' THEN 'cancelled'::order_status
    WHEN 'canceled' THEN 'cancelled'::order_status
    WHEN 'cancelled (formal cancelledat)' THEN 'cancelled'::order_status
    WHEN 'cancelled (merged)' THEN 'cancelled'::order_status
    WHEN 'canceled (merged)' THEN 'cancelled'::order_status
    WHEN 'remitted' THEN 'delivered'::order_status
    ELSE NULL
  END;
$$;

COMMENT ON FUNCTION map_sheet_order_status(text) IS
  'Sheet order stage to order_status. Booked and Pending are Confirmed. Cancelled (Merged) is Cancelled. Cancel Pending and Returned (courier) return NULL.';

ALTER TABLE order_lines DROP CONSTRAINT order_lines_qty_positive;
ALTER TABLE order_lines
  ADD CONSTRAINT order_lines_qty_nonneg CHECK (qty >= 0);

COMMENT ON CONSTRAINT order_lines_qty_nonneg ON order_lines IS
  'Zero is allowed for a history row whose sheet qty was blank or 0. Live entry still uses a positive qty.';

ALTER TABLE orders
  ADD COLUMN sale_amount_unknown boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN orders.sale_amount_unknown IS
  'Sheet Sale Amount was blank. sale_amount is stored as 0.00 and P&L leaves a delivered row out of sales until the amount is filled.';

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
  base.sale_amount_unknown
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
    h.changed_at,
    pkt_month(h.changed_at) AS month,
    o.sale_amount_unknown
  FROM orders AS o
  JOIN order_status_history AS h ON h.order_id = o.id
  WHERE o.deleted_at IS NULL
    AND h.to_status IN ('delivered', 'returned', 'cancelled')
  ORDER BY o.id, h.to_status, h.changed_at, h.id
) AS base;

COMMENT ON VIEW pnl_order_events IS
  'Delivered, returned, and cancelled orders by Asia/Karachi month. Old business stays visible so the report can list it as excluded. sale_amount_unknown rows are listed as a data gap.';

CREATE OR REPLACE VIEW pnl_month AS
SELECT
  calc.month,
  calc.retail_shopify,
  calc.retail_whatsapp,
  calc.retail_manual_other,
  calc.wholesale_sales,
  calc.retail_returns,
  calc.wholesale_returns,
  calc.cancelled_excluded,
  calc.net_sales,
  calc.cogs,
  (calc.net_sales - calc.cogs)::numeric(14, 2) AS gross_profit,
  calc.courier_settlement,
  calc.courier_non_cod,
  calc.courier_charges,
  calc.advertising,
  calc.ads_tax_charges,
  calc.staff,
  calc.premises_utilities,
  calc.packing_material,
  calc.transport,
  calc.office_misc,
  calc.software_subscriptions,
  calc.production_extra,
  calc.operating_expenses,
  calc.production_lot_cost,
  (calc.net_sales - calc.cogs - calc.courier_charges - calc.operating_expenses)::numeric(14, 2) AS net_profit
FROM (
  SELECT
    m.month,
    coalesce(r.retail_shopify, 0)::numeric(14, 2) AS retail_shopify,
    coalesce(r.retail_whatsapp, 0)::numeric(14, 2) AS retail_whatsapp,
    coalesce(r.retail_manual_other, 0)::numeric(14, 2) AS retail_manual_other,
    coalesce(w.wholesale_sales, 0)::numeric(14, 2) AS wholesale_sales,
    coalesce(r.retail_returns, 0)::numeric(14, 2) AS retail_returns,
    coalesce(w.wholesale_returns, 0)::numeric(14, 2) AS wholesale_returns,
    coalesce(r.cancelled_excluded, 0)::numeric(14, 2) AS cancelled_excluded,
    (
      coalesce(r.retail_shopify, 0) + coalesce(r.retail_whatsapp, 0) + coalesce(r.retail_manual_other, 0)
      + coalesce(w.wholesale_sales, 0)
      - coalesce(r.retail_returns, 0) - coalesce(w.wholesale_returns, 0)
    )::numeric(14, 2) AS net_sales,
    (coalesce(rc.cogs, 0) + coalesce(wc.cogs, 0))::numeric(14, 2) AS cogs,
    coalesce(c.charges, 0)::numeric(14, 2) AS courier_settlement,
    coalesce(e.courier_non_cod, 0)::numeric(14, 2) AS courier_non_cod,
    (coalesce(c.charges, 0) + coalesce(e.courier_non_cod, 0))::numeric(14, 2) AS courier_charges,
    coalesce(e.advertising, 0)::numeric(14, 2) AS advertising,
    coalesce(e.ads_tax_charges, 0)::numeric(14, 2) AS ads_tax_charges,
    coalesce(e.staff, 0)::numeric(14, 2) AS staff,
    coalesce(e.premises_utilities, 0)::numeric(14, 2) AS premises_utilities,
    coalesce(e.packing_material, 0)::numeric(14, 2) AS packing_material,
    coalesce(e.transport, 0)::numeric(14, 2) AS transport,
    coalesce(e.office_misc, 0)::numeric(14, 2) AS office_misc,
    coalesce(e.software_subscriptions, 0)::numeric(14, 2) AS software_subscriptions,
    coalesce(e.production_extra, 0)::numeric(14, 2) AS production_extra,
    (coalesce(e.operating_expenses_total, 0) - coalesce(e.courier_non_cod, 0))::numeric(14, 2) AS operating_expenses,
    coalesce(e.production_lot_cost, 0)::numeric(14, 2) AS production_lot_cost
  FROM pnl_months AS m
  LEFT JOIN (
    SELECT
      month,
      sum(sale_amount) FILTER (
        WHERE to_status = 'delivered' AND NOT is_old_business AND NOT sale_amount_unknown AND channel_group = 'shopify'
      ) AS retail_shopify,
      sum(sale_amount) FILTER (
        WHERE to_status = 'delivered' AND NOT is_old_business AND NOT sale_amount_unknown AND channel_group = 'whatsapp'
      ) AS retail_whatsapp,
      sum(sale_amount) FILTER (
        WHERE to_status = 'delivered' AND NOT is_old_business AND NOT sale_amount_unknown AND channel_group = 'manual_other'
      ) AS retail_manual_other,
      sum(sale_amount) FILTER (
        WHERE to_status = 'returned' AND was_delivered AND NOT is_old_business AND NOT sale_amount_unknown
      ) AS retail_returns,
      sum(sale_amount) FILTER (
        WHERE to_status = 'cancelled' AND NOT was_delivered AND NOT is_old_business
      ) AS cancelled_excluded
    FROM pnl_order_events
    GROUP BY month
  ) AS r ON r.month = m.month
  LEFT JOIN (
    SELECT
      date_trunc('month', b.bill_date)::date AS month,
      sum(b.net_amount) FILTER (WHERE b.bill_type IN ('credit_sale', 'cash_sale')) AS wholesale_sales,
      sum(b.net_amount) FILTER (WHERE b.bill_type = 'return') AS wholesale_returns
    FROM party_bills AS b
    WHERE b.status = 'active'
      AND b.review_status <> 'possible_duplicate'
      AND b.bill_type IN ('credit_sale', 'cash_sale', 'return')
    GROUP BY 1
  ) AS w ON w.month = m.month
  LEFT JOIN (
    SELECT
      month,
      sum(CASE WHEN to_status = 'returned' THEN -qty * unit_cost ELSE qty * unit_cost END) AS cogs
    FROM pnl_order_line_cost
    WHERE unit_cost IS NOT NULL
    GROUP BY month
  ) AS rc ON rc.month = m.month
  LEFT JOIN (
    SELECT
      month,
      sum(CASE WHEN bill_type = 'return' THEN -qty * unit_cost ELSE qty * unit_cost END) AS cogs
    FROM pnl_wholesale_lines
    WHERE unit_cost IS NOT NULL
    GROUP BY month
  ) AS wc ON wc.month = m.month
  LEFT JOIN (
    SELECT month, sum(charges) AS charges
    FROM pnl_courier_settlement_charges
    GROUP BY month
  ) AS c ON c.month = m.month
  LEFT JOIN expenses_monthly_pnl AS e ON e.month = m.month
) AS calc;

COMMENT ON VIEW pnl_month IS
  'One computed month. Net sales are delivered retail plus wholesale bills, minus returns. Cancelled orders, unknown sale amounts, and lot-linked production cost are not deducted again. Courier non-COD is in courier charges, not in operating expenses.';

CREATE OR REPLACE VIEW pnl_data_gaps AS
SELECT
  c.month,
  'no_sku_cost'::text AS kind,
  c.order_no || ' · ' || c.qty::text || ' unit' || CASE WHEN c.qty = 1 THEN '' ELSE 's' END || ' with no SKU cost' AS label,
  NULL::numeric(14, 2) AS amount,
  c.qty AS units,
  '/orders/' || c.order_id::text AS href
FROM pnl_order_line_cost AS c
WHERE c.to_status = 'delivered'
  AND c.unit_cost IS NULL
UNION ALL
SELECT
  w.month,
  'no_sku_cost',
  w.bill_no || ' · ' || w.qty::text || ' wholesale unit' || CASE WHEN w.qty = 1 THEN '' ELSE 's' END || ' with no SKU cost',
  NULL::numeric(14, 2),
  w.qty,
  '/parties/bills/' || w.bill_id::text
FROM pnl_wholesale_lines AS w
WHERE w.unit_cost IS NULL
  AND w.bill_type IN ('credit_sale', 'cash_sale')
UNION ALL
SELECT
  e.month,
  'delivered_not_settled',
  e.order_no || ' · delivered COD, not on a courier statement',
  e.sale_amount,
  NULL::integer,
  '/orders/' || e.order_id::text
FROM pnl_order_events AS e
WHERE e.to_status = 'delivered'
  AND NOT e.is_old_business
  AND e.payment_mode = 'cod'
  AND e.payment_status IS DISTINCT FROM 'remitted'
  AND NOT EXISTS (
    SELECT 1
    FROM shipment_orders AS so
    JOIN settlement_lines AS l ON l.shipment_id = so.shipment_id AND NOT l.is_void
    JOIN courier_settlements AS s ON s.id = l.settlement_id AND s.status <> 'voided'
    WHERE so.order_id = e.order_id
      AND so.is_active
  )
UNION ALL
SELECT
  date_trunc('month', e.expense_date)::date,
  'unapproved_expense',
  e.expense_no || ' · ' || c.name || ' is ' || e.status::text,
  e.amount,
  NULL::integer,
  '/expenses/' || e.id::text
FROM expenses AS e
JOIN expense_categories AS c ON c.id = e.category_id
WHERE e.status IN ('draft', 'submitted')
UNION ALL
SELECT
  date_trunc('month', b.bill_date)::date,
  'wholesale_unconfirmed',
  b.bill_no || ' · possible duplicate, excluded from sales',
  b.net_amount,
  NULL::integer,
  '/parties/bills/' || b.id::text
FROM party_bills AS b
WHERE b.status = 'active'
  AND b.review_status = 'possible_duplicate'
  AND b.bill_type IN ('credit_sale', 'cash_sale', 'return')
UNION ALL
SELECT
  e.month,
  'old_business_excluded',
  e.order_no || ' · old business, excluded from sales',
  e.sale_amount,
  NULL::integer,
  '/orders/' || e.order_id::text
FROM pnl_order_events AS e
WHERE e.is_old_business
  AND e.to_status = 'delivered'
UNION ALL
SELECT
  e.month,
  'sale_amount_unknown',
  e.order_no || ' · sale amount unknown, excluded from sales',
  NULL::numeric(14, 2),
  NULL::integer,
  '/orders/' || e.order_id::text
FROM pnl_order_events AS e
WHERE e.sale_amount_unknown
  AND NOT e.is_old_business
  AND e.to_status = 'delivered';

COMMENT ON VIEW pnl_data_gaps IS
  'Why a month total may be incomplete: missing SKU cost, delivered COD with no statement, expenses not yet approved, unconfirmed wholesale bills, old-business orders left out, and delivered orders whose sale amount is unknown.';
