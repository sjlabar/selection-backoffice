-- Exchange and replacement orders. Four owner types, plus unknown for a
-- sheet row whose Payment Mode is Replacement.
-- Plain Postgres. No extensions.
--
-- Types:
--   customer_choice       customer pays courier charges (COD or prepaid)
--   price_difference      customer pays the price difference
--   exchange_plus_items   exchanged piece plus newly billed items on one parcel
--   defective_or_wrong    Selection.pk sent a bad or wrong item; no charge
--   unknown               imported Replacement row; type is not guessed
--
-- sale_amount on an exchange is only what counts as a sale: the charges, the
-- difference, or the added items. The exchanged piece is stored at price 0
-- and marked is_exchange_item. COD stays the generated sale minus advance.
--
-- P&L keeps the existing delivered-sale and settlement-courier conventions.
-- An exchange receipt leaves the original order Delivered, so that sale and
-- its cost stay. Replacement-piece cost is counted only for defective_or_wrong.
-- Courier cost stays on the courier statement.

CREATE TYPE exchange_type AS ENUM (
  'customer_choice',
  'price_difference',
  'exchange_plus_items',
  'defective_or_wrong',
  'unknown'
);

ALTER TABLE orders
  ADD COLUMN exchange_type exchange_type,
  ADD COLUMN original_order_id bigint REFERENCES orders (id),
  ADD COLUMN original_order_no_raw text;

ALTER TABLE orders
  ADD CONSTRAINT orders_original_not_self CHECK (
    original_order_id IS NULL OR original_order_id <> id
  ),
  ADD CONSTRAINT orders_original_only_on_exchange CHECK (
    exchange_type IS NOT NULL
    OR (original_order_id IS NULL AND original_order_no_raw IS NULL)
  ),
  ADD CONSTRAINT orders_original_no_raw_not_blank CHECK (
    original_order_no_raw IS NULL OR btrim(original_order_no_raw) <> ''
  );

CREATE INDEX orders_original_order_idx ON orders (original_order_id)
  WHERE original_order_id IS NOT NULL;
CREATE INDEX orders_exchange_unknown_idx ON orders (exchange_type)
  WHERE exchange_type = 'unknown' AND deleted_at IS NULL;

COMMENT ON COLUMN orders.exchange_type IS
  'Set on an exchange or replacement parcel. unknown means a sheet Replacement row whose type was not guessed.';
COMMENT ON COLUMN orders.original_order_id IS
  'The order being exchanged. Linked when the number is known. The warehouse return of that order points at this replacement.';
COMMENT ON COLUMN orders.original_order_no_raw IS
  'Original order number from staff or from notes, kept even when that order is not in the database yet.';

ALTER TABLE order_lines
  ADD COLUMN is_exchange_item boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN order_lines.is_exchange_item IS
  'True for the piece sent in place of the original. False for a newly added item on an exchange-plus-items parcel.';

-- One order number in the notes, written as #11126 or M-9001. Two different
-- numbers, or a bare number, return NULL.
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

-- History already imported as a free replacement becomes an exchange of
-- unknown type. The original number is linked only when the notes name one
-- order and that order is already stored.
UPDATE orders AS replacement
SET
  exchange_type = 'unknown',
  original_order_no_raw = parse_original_order_no(replacement.notes),
  original_order_id = original.id
FROM orders AS original
WHERE replacement.notes ILIKE '%Replacement parcel%'
  AND replacement.exchange_type IS NULL
  AND original.deleted_at IS NULL
  AND original.order_no = parse_original_order_no(replacement.notes)
  AND original.id <> replacement.id;

UPDATE orders
SET
  exchange_type = 'unknown',
  original_order_no_raw = coalesce(original_order_no_raw, parse_original_order_no(notes))
WHERE notes ILIKE '%Replacement parcel%'
  AND exchange_type IS NULL;

UPDATE order_lines AS line
SET is_exchange_item = true
FROM orders AS replacement
WHERE line.order_id = replacement.id
  AND replacement.exchange_type IS NOT NULL;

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
  base.exchange_type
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
    o.exchange_type
  FROM orders AS o
  JOIN order_status_history AS h ON h.order_id = o.id
  WHERE o.deleted_at IS NULL
    AND h.to_status IN ('delivered', 'returned', 'cancelled')
  ORDER BY o.id, h.to_status, h.changed_at, h.id
) AS base;

COMMENT ON VIEW pnl_order_events IS
  'Delivered, returned, and cancelled orders by Asia/Karachi month. Old business stays visible so the report can list it as excluded. sale_amount_unknown and unknown exchange types are listed as data gaps.';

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
JOIN orders AS o ON o.id = e.order_id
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
  AND NOT (
    ol.is_exchange_item
    AND o.exchange_type IS DISTINCT FROM 'defective_or_wrong'
  );

COMMENT ON VIEW pnl_order_line_cost IS
  'SKU cost for a delivered unit, and the same cost again on a later return. Snapshot wins; otherwise cost history on the delivery date. An exchanged piece counts as cost only when the type is defective or wrong.';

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
  AND e.to_status = 'delivered'
UNION ALL
SELECT
  e.month,
  'exchange_type_unknown',
  e.order_no || ' · exchange type unknown, review before counting charges',
  e.sale_amount,
  NULL::integer,
  '/orders/' || e.order_id::text
FROM pnl_order_events AS e
WHERE e.exchange_type = 'unknown'
  AND NOT e.is_old_business
  AND e.to_status = 'delivered';

COMMENT ON VIEW pnl_data_gaps IS
  'Why a month total may be incomplete: missing SKU cost, delivered COD with no statement, expenses not yet approved, unconfirmed wholesale bills, old-business orders left out, delivered orders whose sale amount is unknown, and delivered exchanges whose type is still unknown.';
