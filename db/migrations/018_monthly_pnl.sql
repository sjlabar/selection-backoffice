-- Monthly profit and loss. A report, not a stored table (01).
-- Plain Postgres. No extensions.
--
-- Revenue basis:
--   Retail is recognized when the order first becomes Delivered, in the
--   Asia/Karachi month of that status change. The amount is orders.sale_amount.
--   A later Returned status reduces sales and cost of goods in the month of
--   the return, and only if the order was delivered. Cancelled orders never
--   become sales; the amount is shown and is not deducted again.
--   Wholesale sales and returns use the bill date. Payments, adjustments, voided
--   bills, and possible-duplicate bills are not revenue.
--   is_old_business orders are excluded (12).
--
-- Cost of goods is the order or bill line snapshot, otherwise SKU cost history
-- effective on the delivery or bill date. A history row whose source is
-- production_lot is the typed per-piece lot cost. Lot cost totals are not
-- divided into COGS again, and a production expense linked to a lot stays out
-- of operating expenses (08 D2).
--
-- Courier charges are settlement-line deductions plus statement adjustments
-- (a negative adjustment, such as the M&P IBFT fee, is a cost), dated by
-- statement_date. An approved Courier (non-COD) expense linked to that
-- statement replaces those deductions so the same invoice is not counted twice.
-- Only approved expenses count (08 D3). Meta Ads and the linked SadaPay tax
-- are separate approved rows; the tax rate is not applied a second time.
--
-- Not in this report: partial warehouse returns that leave the order Delivered,
-- capital and owner drawings, and a closed-month lock.

CREATE FUNCTION pkt_month(p_at timestamptz) RETURNS date
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT date_trunc('month', (p_at AT TIME ZONE 'Asia/Karachi'))::date;
$$;

COMMENT ON FUNCTION pkt_month(timestamptz) IS
  'Calendar month in Asia/Karachi. Status timestamps are not truncated in the session time zone.';

-- One row per order per Delivered, Returned, or Cancelled step. The earliest
-- history row wins. was_delivered is true for every row of an order that has
-- a Delivered step, including a later return.
CREATE VIEW pnl_order_events AS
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
  bool_or(base.to_status = 'delivered') OVER (PARTITION BY base.order_id) AS was_delivered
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
    pkt_month(h.changed_at) AS month
  FROM orders AS o
  JOIN order_status_history AS h ON h.order_id = o.id
  WHERE o.deleted_at IS NULL
    AND h.to_status IN ('delivered', 'returned', 'cancelled')
  ORDER BY o.id, h.to_status, h.changed_at, h.id
) AS base;

COMMENT ON VIEW pnl_order_events IS
  'Delivered, returned, and cancelled orders by Asia/Karachi month. Old business stays visible so the report can list it as excluded.';

-- Cost at delivery. A return uses that same cost so the reversal matches the sale.
CREATE VIEW pnl_order_line_cost AS
SELECT
  e.order_id,
  e.order_no,
  e.month,
  e.to_status,
  ol.id AS line_id,
  ol.qty,
  CASE
    WHEN ol.unit_cost_snapshot IS NOT NULL THEN ol.unit_cost_snapshot
    ELSE hist.unit_cost
  END AS unit_cost
FROM pnl_order_events AS e
JOIN order_lines AS ol ON ol.order_id = e.order_id AND ol.removed_at IS NULL
JOIN pnl_order_events AS delivered
  ON delivered.order_id = e.order_id AND delivered.to_status = 'delivered'
LEFT JOIN LATERAL (
  SELECT h.unit_cost
  FROM sku_cost_history AS h
  WHERE h.sku_id = ol.sku_id
    AND h.effective_from <= (delivered.changed_at AT TIME ZONE 'Asia/Karachi')::date
  ORDER BY h.effective_from DESC
  LIMIT 1
) AS hist ON ol.unit_cost_snapshot IS NULL AND ol.sku_id IS NOT NULL
WHERE NOT e.is_old_business
  AND e.was_delivered
  AND e.to_status IN ('delivered', 'returned');

COMMENT ON VIEW pnl_order_line_cost IS
  'SKU cost for a delivered unit, and the same cost again on a later return. Snapshot wins; otherwise cost history on the delivery date.';

CREATE VIEW pnl_wholesale_lines AS
SELECT
  b.id AS bill_id,
  b.bill_no,
  b.bill_type,
  date_trunc('month', b.bill_date)::date AS month,
  b.net_amount,
  l.id AS line_id,
  l.qty,
  CASE
    WHEN l.unit_cost_snapshot IS NOT NULL THEN l.unit_cost_snapshot
    ELSE hist.unit_cost
  END AS unit_cost
FROM party_bills AS b
JOIN party_bill_lines AS l ON l.bill_id = b.id AND l.is_active
LEFT JOIN LATERAL (
  SELECT h.unit_cost
  FROM sku_cost_history AS h
  WHERE h.sku_id = l.sku_id
    AND h.effective_from <= b.bill_date
  ORDER BY h.effective_from DESC
  LIMIT 1
) AS hist ON l.unit_cost_snapshot IS NULL
WHERE b.status = 'active'
  AND b.review_status <> 'possible_duplicate'
  AND b.bill_type IN ('credit_sale', 'cash_sale', 'return');

COMMENT ON VIEW pnl_wholesale_lines IS
  'Active wholesale sale and return lines. Possible duplicates and voided bills are left out. Revenue uses the bill net, not these lines.';

-- Deductions on a statement that is not already an approved non-COD expense.
CREATE VIEW pnl_courier_settlement_charges AS
SELECT
  s.id AS settlement_id,
  date_trunc('month', s.statement_date)::date AS month,
  (
    coalesce((
      SELECT sum(
        l.delivery_charge + l.fuel_surcharge + l.gst + l.wht_income_tax
        + l.wht_sales_tax + l.cod_fee + l.return_charge + l.other_adjustment
      )
      FROM settlement_lines AS l
      WHERE l.settlement_id = s.id
        AND NOT l.is_void
    ), 0)
    + coalesce((
      SELECT -sum(a.amount)
      FROM settlement_adjustments AS a
      WHERE a.settlement_id = s.id
    ), 0)
  )::numeric(14, 2) AS charges
FROM courier_settlements AS s
WHERE s.status <> 'voided'
  AND s.statement_date IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM expenses AS e
    JOIN expense_categories AS c ON c.id = e.category_id
    WHERE e.settlement_id = s.id
      AND e.status = 'approved'
      AND c.code = 'COURIER_NONCOD'
  );

COMMENT ON VIEW pnl_courier_settlement_charges IS
  'Courier deductions on the statement date. COD collected is not a charge. A negative adjustment is a cost. Approved non-COD expenses replace the statement so it is not counted twice.';

CREATE VIEW pnl_months AS
SELECT DISTINCT month
FROM (
  SELECT month FROM pnl_order_events
  UNION ALL
  SELECT date_trunc('month', b.bill_date)::date
  FROM party_bills AS b
  WHERE b.status = 'active'
    AND b.bill_type IN ('credit_sale', 'cash_sale', 'return')
  UNION ALL
  SELECT date_trunc('month', s.statement_date)::date
  FROM courier_settlements AS s
  WHERE s.status <> 'voided'
    AND s.statement_date IS NOT NULL
  UNION ALL
  SELECT date_trunc('month', e.expense_date)::date
  FROM expenses AS e
  WHERE e.status IN ('draft', 'submitted', 'approved')
) AS months
WHERE month IS NOT NULL;

COMMENT ON VIEW pnl_months IS
  'Months that have a retail status, a wholesale sale or return, a courier statement, or an expense that is not voided.';

CREATE VIEW pnl_month AS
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
        WHERE to_status = 'delivered' AND NOT is_old_business AND channel_group = 'shopify'
      ) AS retail_shopify,
      sum(sale_amount) FILTER (
        WHERE to_status = 'delivered' AND NOT is_old_business AND channel_group = 'whatsapp'
      ) AS retail_whatsapp,
      sum(sale_amount) FILTER (
        WHERE to_status = 'delivered' AND NOT is_old_business AND channel_group = 'manual_other'
      ) AS retail_manual_other,
      sum(sale_amount) FILTER (
        WHERE to_status = 'returned' AND was_delivered AND NOT is_old_business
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
  'One computed month. Net sales are delivered retail plus wholesale bills, minus returns. Cancelled orders and lot-linked production cost are not deducted again. Courier non-COD is in courier charges, not in operating expenses.';

CREATE VIEW pnl_data_gaps AS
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
  AND e.to_status = 'delivered';

COMMENT ON VIEW pnl_data_gaps IS
  'Why a month total may be incomplete: missing SKU cost, delivered COD with no statement, expenses not yet approved, unconfirmed wholesale bills, and old-business orders left out.';
