-- Exchanges. One replacement order linked to the original order.
-- Plain Postgres. No extensions.
--
-- Reasons:
--   customer_choice  customer pays a dearer difference, and optional courier charges
--   our_mistake      wrong or defective item; customer is charged nothing
--   unknown          sheet Payment Mode Replacement; reason is not guessed
--
-- P&L uses a net treatment. An exchange receipt leaves the original order
-- Delivered, and the current report reverses a sale only when the order itself
-- becomes Returned. A full gross reversal of each returned piece is therefore
-- not what this report can do yet. The net treatment keeps net sales and net
-- cost right, including when the two items have different costs:
--   customer_choice: original sale stays; the signed price difference is added
--     to net sales; courier charges collected are income; sellable pieces that
--     come back reverse that piece's cost; the replacement cost is cost of goods.
--   our_mistake: nothing is collected; sellable pieces reverse their cost;
--     damaged pieces keep their cost, because they did not return to sellable
--     stock; the replacement cost is a warranty expense, not a second sale.
-- Stock still moves on the existing dispatch and returns scan.

CREATE TYPE exchange_reason AS ENUM ('customer_choice', 'our_mistake', 'unknown');

ALTER TABLE orders
  ADD COLUMN exchange_reason exchange_reason,
  ADD COLUMN original_order_id bigint REFERENCES orders (id),
  ADD COLUMN original_order_no_raw text,
  ADD COLUMN exchange_returned_value numeric(12, 2),
  ADD COLUMN exchange_replacement_value numeric(12, 2),
  ADD COLUMN exchange_price_difference numeric(12, 2),
  ADD COLUMN exchange_courier_charge numeric(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN exchange_amount_owed numeric(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE orders
  ADD CONSTRAINT orders_original_not_self CHECK (
    original_order_id IS NULL OR original_order_id <> id
  ),
  ADD CONSTRAINT orders_original_only_on_exchange CHECK (
    exchange_reason IS NOT NULL
    OR (
      original_order_id IS NULL
      AND original_order_no_raw IS NULL
      AND exchange_returned_value IS NULL
      AND exchange_replacement_value IS NULL
      AND exchange_price_difference IS NULL
      AND exchange_courier_charge = 0
      AND exchange_amount_owed = 0
    )
  ),
  ADD CONSTRAINT orders_original_no_raw_not_blank CHECK (
    original_order_no_raw IS NULL OR btrim(original_order_no_raw) <> ''
  ),
  ADD CONSTRAINT orders_exchange_amounts_nonneg CHECK (
    exchange_courier_charge >= 0
    AND exchange_amount_owed >= 0
    AND (exchange_returned_value IS NULL OR exchange_returned_value >= 0)
    AND (exchange_replacement_value IS NULL OR exchange_replacement_value >= 0)
  );

CREATE INDEX orders_original_order_idx ON orders (original_order_id)
  WHERE original_order_id IS NOT NULL;
CREATE INDEX orders_exchange_unknown_idx ON orders (exchange_reason)
  WHERE exchange_reason = 'unknown' AND deleted_at IS NULL;

COMMENT ON COLUMN orders.exchange_reason IS
  'Set on an exchange replacement order. unknown means a sheet Replacement row whose reason was not guessed.';
COMMENT ON COLUMN orders.exchange_price_difference IS
  'Replacement value minus the value of the returned item. Negative means the difference is owed back to the customer.';
COMMENT ON COLUMN orders.exchange_courier_charge IS
  'Courier charges collected from the customer on this exchange. Zero for our mistake.';
COMMENT ON COLUMN orders.exchange_amount_owed IS
  'Amount owed back to the customer when the replacement is cheaper. Recorded only; no payout is made here.';
COMMENT ON COLUMN orders.sale_amount IS
  'Retail sale. On a customer-choice exchange this is the amount to collect: a positive difference plus courier charges. COD stays sale minus advance.';

CREATE TABLE exchange_return_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  exchange_order_id bigint NOT NULL REFERENCES orders (id),
  original_order_line_id bigint NOT NULL REFERENCES order_lines (id),
  qty integer NOT NULL,
  unit_price numeric(12, 2) NOT NULL,
  CONSTRAINT exchange_return_lines_qty CHECK (qty > 0),
  CONSTRAINT exchange_return_lines_price CHECK (unit_price >= 0),
  CONSTRAINT exchange_return_lines_pair UNIQUE (exchange_order_id, original_order_line_id)
);

COMMENT ON TABLE exchange_return_lines IS
  'Pieces coming back on an exchange, chosen from the original order. unit_price is the price staff used for the difference.';

CREATE FUNCTION parse_original_order_no(notes text) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  found text[] := ARRAY[]::text[];
  piece text;
BEGIN
  IF notes IS NULL OR btrim(notes) = '' THEN
    RETURN NULL;
  END IF;

  FOR piece IN
    SELECT DISTINCT '#' || captured[1]
    FROM regexp_matches(notes, '#([0-9]+)', 'g') AS captured
  LOOP
    found := array_append(found, piece);
  END LOOP;

  FOR piece IN
    SELECT DISTINCT 'M-' || captured[1]
    FROM regexp_matches(notes, '[Mm]-([0-9]+)', 'g') AS captured
  LOOP
    found := array_append(found, piece);
  END LOOP;

  IF coalesce(array_length(found, 1), 0) <> 1 THEN
    RETURN NULL;
  END IF;
  RETURN found[1];
END;
$$;

COMMENT ON FUNCTION parse_original_order_no(text) IS
  'Original order number from exchange notes. NULL unless exactly one #number or M-number is present.';

UPDATE orders AS replacement
SET
  exchange_reason = 'unknown',
  original_order_no_raw = parse_original_order_no(replacement.notes),
  original_order_id = original.id
FROM orders AS original
WHERE replacement.notes ILIKE '%Replacement parcel%'
  AND replacement.exchange_reason IS NULL
  AND original.deleted_at IS NULL
  AND original.order_no = parse_original_order_no(replacement.notes)
  AND original.id <> replacement.id;

UPDATE orders
SET
  exchange_reason = 'unknown',
  original_order_no_raw = coalesce(original_order_no_raw, parse_original_order_no(notes))
WHERE notes ILIKE '%Replacement parcel%'
  AND exchange_reason IS NULL;

CREATE OR REPLACE VIEW pnl_months AS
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
  UNION ALL
  SELECT pkt_month(r.received_at)
  FROM return_receipts AS r
  WHERE r.status = 'received'
    AND r.return_kind = 'exchange'
) AS months
WHERE month IS NOT NULL;

COMMENT ON VIEW pnl_months IS
  'Months that have a retail status, a wholesale sale or return, a courier statement, an expense that is not voided, or an exchange return receipt.';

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
    h.changed_at,
    pkt_month(h.changed_at) AS month,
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
  'Delivered, returned, and cancelled orders by Asia/Karachi month. Exchange replacement orders are left out of ordinary retail sales and counted through the exchange difference and courier income.';

-- Sellable pieces on an exchange receipt reverse that piece's cost. Damaged
-- pieces stay in cost, because they did not return to sellable stock.
CREATE VIEW pnl_exchange_cost_reversal AS
SELECT
  r.id AS receipt_id,
  orig.id AS order_id,
  orig.order_no,
  pkt_month(r.received_at) AS month,
  rl.qty_sellable AS qty,
  CASE
    WHEN ol.unit_cost_snapshot IS NOT NULL THEN ol.unit_cost_snapshot
    ELSE hist.unit_cost
  END AS unit_cost
FROM return_receipts AS r
JOIN orders AS replacement ON replacement.id = r.replacement_order_id
JOIN orders AS orig ON orig.id = r.order_id
JOIN return_receipt_lines AS rl ON rl.receipt_id = r.id
JOIN order_lines AS ol ON ol.id = rl.order_line_id
LEFT JOIN LATERAL (
  SELECT h.unit_cost
  FROM sku_cost_history AS h
  WHERE h.sku_id = ol.sku_id
    AND h.effective_from <= (r.received_at AT TIME ZONE 'Asia/Karachi')::date
  ORDER BY h.effective_from DESC
  LIMIT 1
) AS hist ON ol.unit_cost_snapshot IS NULL AND ol.sku_id IS NOT NULL
WHERE r.status = 'received'
  AND r.return_kind = 'exchange'
  AND replacement.exchange_reason IN ('customer_choice', 'our_mistake')
  AND rl.qty_sellable > 0
  AND NOT orig.is_old_business;

COMMENT ON VIEW pnl_exchange_cost_reversal IS
  'Sellable pieces received on an exchange. Their cost is reversed so a resellable return is not also booked as a loss.';

CREATE VIEW pnl_exchange_warranty AS
SELECT
  e.order_id,
  e.order_no,
  e.month,
  ol.qty,
  CASE
    WHEN ol.unit_cost_snapshot IS NOT NULL THEN ol.unit_cost_snapshot
    ELSE hist.unit_cost
  END AS unit_cost
FROM pnl_order_events AS e
JOIN order_lines AS ol ON ol.order_id = e.order_id AND ol.removed_at IS NULL
LEFT JOIN LATERAL (
  SELECT h.unit_cost
  FROM sku_cost_history AS h
  WHERE h.sku_id = ol.sku_id
    AND h.effective_from <= (e.changed_at AT TIME ZONE 'Asia/Karachi')::date
  ORDER BY h.effective_from DESC
  LIMIT 1
) AS hist ON ol.unit_cost_snapshot IS NULL AND ol.sku_id IS NOT NULL
WHERE e.to_status = 'delivered'
  AND e.exchange_reason = 'our_mistake'
  AND NOT e.is_old_business;

COMMENT ON VIEW pnl_exchange_warranty IS
  'Product cost of a replacement sent because of our mistake. Shown as a warranty expense, not as a sale.';

CREATE OR REPLACE VIEW pnl_order_line_cost AS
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
  AND e.to_status IN ('delivered', 'returned')
  AND e.exchange_reason IS DISTINCT FROM 'our_mistake'
  AND e.exchange_reason IS DISTINCT FROM 'unknown';

COMMENT ON VIEW pnl_order_line_cost IS
  'SKU cost for a delivered unit, and the same cost again on a later return. Our-mistake replacements are warranty cost, not cost of goods. Unknown exchanges wait for a reason.';

DROP VIEW pnl_month;
DROP VIEW pnl_data_gaps;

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
  calc.exchange_difference,
  calc.exchange_courier_income,
  calc.net_sales,
  calc.cogs,
  (calc.net_sales - calc.cogs)::numeric(14, 2) AS gross_profit,
  calc.courier_settlement,
  calc.courier_non_cod,
  calc.courier_charges,
  calc.replacement_warranty,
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
  (calc.net_sales - calc.cogs - calc.courier_charges - calc.replacement_warranty - calc.operating_expenses)::numeric(14, 2) AS net_profit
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
    coalesce(x.exchange_difference, 0)::numeric(14, 2) AS exchange_difference,
    coalesce(x.exchange_courier_income, 0)::numeric(14, 2) AS exchange_courier_income,
    (
      coalesce(r.retail_shopify, 0) + coalesce(r.retail_whatsapp, 0) + coalesce(r.retail_manual_other, 0)
      + coalesce(w.wholesale_sales, 0)
      - coalesce(r.retail_returns, 0) - coalesce(w.wholesale_returns, 0)
      + coalesce(x.exchange_difference, 0) + coalesce(x.exchange_courier_income, 0)
    )::numeric(14, 2) AS net_sales,
    (coalesce(rc.cogs, 0) + coalesce(wc.cogs, 0) - coalesce(xr.cogs_reversal, 0))::numeric(14, 2) AS cogs,
    coalesce(c.charges, 0)::numeric(14, 2) AS courier_settlement,
    coalesce(e.courier_non_cod, 0)::numeric(14, 2) AS courier_non_cod,
    (coalesce(c.charges, 0) + coalesce(e.courier_non_cod, 0))::numeric(14, 2) AS courier_charges,
    coalesce(war.replacement_warranty, 0)::numeric(14, 2) AS replacement_warranty,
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
        WHERE to_status = 'delivered' AND NOT is_old_business AND NOT sale_amount_unknown
          AND exchange_reason IS NULL AND channel_group = 'shopify'
      ) AS retail_shopify,
      sum(sale_amount) FILTER (
        WHERE to_status = 'delivered' AND NOT is_old_business AND NOT sale_amount_unknown
          AND exchange_reason IS NULL AND channel_group = 'whatsapp'
      ) AS retail_whatsapp,
      sum(sale_amount) FILTER (
        WHERE to_status = 'delivered' AND NOT is_old_business AND NOT sale_amount_unknown
          AND exchange_reason IS NULL AND channel_group = 'manual_other'
      ) AS retail_manual_other,
      sum(sale_amount) FILTER (
        WHERE to_status = 'returned' AND was_delivered AND NOT is_old_business AND NOT sale_amount_unknown
          AND exchange_reason IS NULL
      ) AS retail_returns,
      sum(sale_amount) FILTER (
        WHERE to_status = 'cancelled' AND NOT was_delivered AND NOT is_old_business
          AND exchange_reason IS NULL
      ) AS cancelled_excluded
    FROM pnl_order_events
    GROUP BY month
  ) AS r ON r.month = m.month
  LEFT JOIN (
    SELECT
      month,
      sum(exchange_price_difference) FILTER (
        WHERE to_status = 'delivered' AND exchange_reason = 'customer_choice' AND NOT is_old_business
      ) AS exchange_difference,
      sum(exchange_courier_charge) FILTER (
        WHERE to_status = 'delivered' AND exchange_reason = 'customer_choice' AND NOT is_old_business
      ) AS exchange_courier_income
    FROM pnl_order_events
    GROUP BY month
  ) AS x ON x.month = m.month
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
    SELECT month, sum(qty * unit_cost) AS cogs_reversal
    FROM pnl_exchange_cost_reversal
    WHERE unit_cost IS NOT NULL
    GROUP BY month
  ) AS xr ON xr.month = m.month
  LEFT JOIN (
    SELECT month, sum(qty * unit_cost) AS replacement_warranty
    FROM pnl_exchange_warranty
    WHERE unit_cost IS NOT NULL
    GROUP BY month
  ) AS war ON war.month = m.month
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
  'One computed month. Exchange replacements are not ordinary retail sales. Customer-choice exchanges add the signed price difference and courier charges collected. Our-mistake replacements are a warranty expense at product cost. Sellable exchange returns reverse that piece cost.';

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
  AND e.to_status = 'delivered'
UNION ALL
SELECT
  e.month,
  'exchange_reason_unknown',
  e.order_no || ' · exchange reason unknown, review before counting the difference',
  e.sale_amount,
  NULL::integer,
  '/orders/' || e.order_id::text
FROM pnl_order_events AS e
WHERE e.exchange_reason = 'unknown'
  AND NOT e.is_old_business
  AND e.to_status = 'delivered';

COMMENT ON VIEW pnl_data_gaps IS
  'Why a month total may be incomplete: missing SKU cost, delivered COD with no statement, expenses not yet approved, unconfirmed wholesale bills, old-business orders left out, unknown sale amounts, and delivered exchanges whose reason is still unknown.';
