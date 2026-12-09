-- Customers, orders, order lines, and status history (02).
-- Plain Postgres. No extensions. Tested on Postgres 17.
--
-- Channels are the Manual Orders dropdown plus Shopify and manual:
-- shopify, whatsapp, instagram, facebook, reseller, manual.
-- Wholesale is a party (item 9), not an order channel, so it is not an enum value.
--
-- Statuses are the six confirmed ones. Booked and Pending are not statuses:
-- map_sheet_order_status sends both to confirmed (Phase 0 summary item 4).
-- Remitted is a payment status. Cancel pending and courier returned are flags.
-- is_old_business marks the Pre-19 Aug archive. It is not inferred from the date.
--
-- Courier and CN are not columns here. They belong to shipments (item 5).
-- sku_review_order_lines was deferred in 004 until order_lines existed.

CREATE TYPE order_channel AS ENUM (
  'shopify',
  'whatsapp',
  'instagram',
  'facebook',
  'reseller',
  'manual'
);

CREATE TYPE order_status AS ENUM (
  'placed',
  'confirmed',
  'dispatched',
  'delivered',
  'returned',
  'cancelled'
);

CREATE TYPE payment_mode AS ENUM ('cod', 'bank_prepaid');

CREATE TYPE payment_status AS ENUM ('pending', 'paid', 'remitted');

-- Digits only, then the Pakistani mobile shape 03XXXXXXXXX.
-- 923XXXXXXXXX and 3XXXXXXXXX are accepted and rewritten. Anything else is NULL.
-- Landlines are not a customer match key until a format is decided.
CREATE FUNCTION normalize_pk_phone(raw text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN digits ~ '^03[0-9]{9}$' THEN digits
    WHEN digits ~ '^923[0-9]{9}$' THEN '0' || substr(digits, 3)
    WHEN digits ~ '^3[0-9]{9}$' THEN '0' || digits
    ELSE NULL
  END
  FROM (
    SELECT regexp_replace(coalesce(raw, ''), '[^0-9]', '', 'g') AS digits
  ) AS cleaned;
$$;

COMMENT ON FUNCTION normalize_pk_phone(text) IS
  'Sheet or typed phone → customers.phone_norm. NULL when it is not a Pakistani mobile.';

-- Order Stage / Manual Orders status → the six order statuses.
-- This is not the courier tracking column and not Payment Received.
-- Pending here is Manual Orders status Pending, which is Confirmed.
-- Payment Received Pending goes through map_sheet_payment_status instead.
-- Cancel Pending and Returned (courier) are flags: this function returns NULL.
-- Remitted is not a status: the order is delivered, and payment_status is remitted.
CREATE FUNCTION map_sheet_order_status(raw text) RETURNS order_status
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
    WHEN 'remitted' THEN 'delivered'::order_status
    ELSE NULL
  END;
$$;

COMMENT ON FUNCTION map_sheet_order_status(text) IS
  'Sheet order stage to order_status. Booked and Pending are Confirmed. Cancel Pending and Returned (courier) return NULL.';

CREATE FUNCTION map_sheet_payment_status(raw text) RETURNS payment_status
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE lower(btrim(coalesce(raw, '')))
    WHEN 'pending' THEN 'pending'::payment_status
    WHEN 'paid' THEN 'paid'::payment_status
    WHEN 'remitted' THEN 'remitted'::payment_status
    ELSE NULL
  END;
$$;

COMMENT ON FUNCTION map_sheet_payment_status(text) IS
  'Payment Received, or Order Stage Remitted, to payment_status. Pending here stays pending.';

-- Steps after the opening history row. The opening row may land on any status
-- (an import records the current stage, not every step that led there).
-- Cancelled only before Dispatched. Returned from Dispatched or Delivered.
CREATE FUNCTION order_status_transition_allowed(from_status order_status, to_status order_status)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE from_status
    WHEN 'placed' THEN to_status IN ('confirmed', 'cancelled')
    WHEN 'confirmed' THEN to_status IN ('dispatched', 'cancelled')
    WHEN 'dispatched' THEN to_status IN ('delivered', 'returned')
    WHEN 'delivered' THEN to_status = 'returned'
    ELSE false
  END;
$$;

CREATE TABLE customers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone_norm text NOT NULL,
  name text,
  city text,
  address text,
  shopify_customer_id bigint,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT customers_phone_norm_key UNIQUE (phone_norm),
  CONSTRAINT customers_phone_format CHECK (phone_norm ~ '^03[0-9]{9}$'),
  CONSTRAINT customers_name_not_blank CHECK (name IS NULL OR btrim(name) <> ''),
  CONSTRAINT customers_shopify_id_key UNIQUE (shopify_customer_id),
  CONSTRAINT customers_shopify_id_positive CHECK (
    shopify_customer_id IS NULL OR shopify_customer_id > 0
  )
);

CREATE TRIGGER customers_set_updated_at
  BEFORE UPDATE ON customers
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE customers IS
  'Retail buyer, matched by Pakistani mobile. Separate from wholesale parties.';
COMMENT ON COLUMN customers.phone_norm IS
  'Digits only, 03XXXXXXXXX. Produce it with normalize_pk_phone.';

CREATE TABLE orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_no text NOT NULL,
  channel order_channel NOT NULL,
  shopify_order_id bigint,
  external_ref text,
  customer_id bigint REFERENCES customers (id),

  ship_name text,
  ship_phone text,
  ship_city text,
  ship_address text,

  order_date date NOT NULL,
  status order_status NOT NULL DEFAULT 'placed',
  cancel_pending boolean NOT NULL DEFAULT false,
  courier_returned_at timestamptz,

  sale_amount numeric(12, 2) NOT NULL DEFAULT 0,
  discount_amount numeric(12, 2) NOT NULL DEFAULT 0,
  advance_received numeric(12, 2) NOT NULL DEFAULT 0,
  cod_amount numeric(12, 2) GENERATED ALWAYS AS (
    CASE
      WHEN payment_mode = 'cod' THEN sale_amount - advance_received
      ELSE 0
    END
  ) STORED,
  payment_mode payment_mode NOT NULL DEFAULT 'cod',
  payment_status payment_status NOT NULL DEFAULT 'pending',

  shopify_status_raw text,
  shopify_synced_at timestamptz,

  notes text,
  is_old_business boolean NOT NULL DEFAULT false,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  CONSTRAINT orders_order_no_key UNIQUE (order_no),
  CONSTRAINT orders_order_no_not_blank CHECK (btrim(order_no) <> ''),
  CONSTRAINT orders_shopify_order_id_key UNIQUE (shopify_order_id),
  CONSTRAINT orders_shopify_order_id_positive CHECK (
    shopify_order_id IS NULL OR shopify_order_id > 0
  ),
  CONSTRAINT orders_external_ref_not_blank CHECK (
    external_ref IS NULL OR btrim(external_ref) <> ''
  ),
  CONSTRAINT orders_amounts_nonneg CHECK (
    sale_amount >= 0 AND discount_amount >= 0 AND advance_received >= 0
  ),
  -- Keeps the generated COD amount from going negative.
  CONSTRAINT orders_advance_within_sale CHECK (advance_received <= sale_amount)
);

CREATE INDEX orders_status_date_idx ON orders (status, order_date);
CREATE INDEX orders_channel_date_idx ON orders (channel, order_date);
CREATE INDEX orders_customer_idx ON orders (customer_id);
CREATE INDEX orders_payment_status_idx ON orders (payment_status) WHERE status = 'delivered';
CREATE UNIQUE INDEX orders_external_ref_key ON orders (channel, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX orders_courier_returned_open_idx ON orders (courier_returned_at)
  WHERE courier_returned_at IS NOT NULL AND status = 'dispatched' AND deleted_at IS NULL;

CREATE TRIGGER orders_set_updated_at
  BEFORE UPDATE ON orders
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- One DATABASE_URL owns the tables, so a trigger blocks hard deletes.
-- Example purge disables this trigger inside its transaction.
CREATE FUNCTION reject_order_row_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    RAISE EXCEPTION 'orders are not deleted; set deleted_at'
      USING ERRCODE = '55000';
  END IF;
  RAISE EXCEPTION 'order_lines are not deleted; set removed_at'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER orders_reject_delete
  BEFORE DELETE ON orders
  FOR EACH ROW
  EXECUTE FUNCTION reject_order_row_delete();

-- orders.status is the latest history row. Direct updates are rejected.
-- The history trigger sets selection.order_status_write for its own update.
CREATE FUNCTION orders_reject_direct_status_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND current_setting('selection.order_status_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'orders.status changes only through order_status_history'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_reject_direct_status_change
  BEFORE UPDATE ON orders
  FOR EACH ROW
  EXECUTE FUNCTION orders_reject_direct_status_change();

COMMENT ON TABLE orders IS
  'One list for every channel. Status is a copy of the latest order_status_history row. Soft delete only.';
COMMENT ON COLUMN orders.order_no IS
  'Shown to the team. Shopify keeps the #number. Manual orders use an M- number.';
COMMENT ON COLUMN orders.shopify_order_id IS
  'Shopify internal order id. Sheet imports may leave it empty until the API match (D1).';
COMMENT ON COLUMN orders.external_ref IS
  'Duplicate guard for a channel, such as a WhatsApp message id.';
COMMENT ON COLUMN orders.cod_amount IS
  'Sale minus advance for COD, else 0. Generated so it cannot drift.';
COMMENT ON COLUMN orders.cancel_pending IS
  'Shopify tag Cancel Pending. Not an order status.';
COMMENT ON COLUMN orders.courier_returned_at IS
  'Set when courier tracking says Returned. Status stays Dispatched until the warehouse scan.';
COMMENT ON COLUMN orders.is_old_business IS
  'Pre-19 Aug archive. Excluded from P&L. Not derived from order_date.';
COMMENT ON COLUMN orders.deleted_at IS
  'Soft delete. Hard DELETE is rejected.';

CREATE TABLE order_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES orders (id),
  line_no smallint NOT NULL,
  sku_id bigint REFERENCES skus (id),
  sku_text_raw text,
  product_title text,
  qty integer NOT NULL,
  unit_price numeric(12, 2) NOT NULL DEFAULT 0,
  line_discount numeric(12, 2) NOT NULL DEFAULT 0,
  unit_cost_snapshot numeric(12, 2),
  shopify_line_item_id bigint,
  removed_at timestamptz,

  CONSTRAINT order_lines_order_line_key UNIQUE (order_id, line_no),
  CONSTRAINT order_lines_line_no_positive CHECK (line_no > 0),
  CONSTRAINT order_lines_qty_positive CHECK (qty > 0),
  CONSTRAINT order_lines_sku_known CHECK (
    sku_id IS NOT NULL OR (sku_text_raw IS NOT NULL AND btrim(sku_text_raw) <> '')
  ),
  CONSTRAINT order_lines_amounts_nonneg CHECK (unit_price >= 0 AND line_discount >= 0),
  CONSTRAINT order_lines_cost_nonneg CHECK (
    unit_cost_snapshot IS NULL OR unit_cost_snapshot >= 0
  ),
  CONSTRAINT order_lines_shopify_line_positive CHECK (
    shopify_line_item_id IS NULL OR shopify_line_item_id > 0
  )
);

CREATE INDEX order_lines_sku_idx ON order_lines (sku_id);
CREATE UNIQUE INDEX order_lines_shopify_line_key
  ON order_lines (shopify_line_item_id)
  WHERE shopify_line_item_id IS NOT NULL;

CREATE TRIGGER order_lines_reject_delete
  BEFORE DELETE ON order_lines
  FOR EACH ROW
  EXECUTE FUNCTION reject_order_row_delete();

COMMENT ON TABLE order_lines IS
  'One SKU on an order. New lines use sku_id. sku_text_raw is only for text that did not match.';
COMMENT ON COLUMN order_lines.sku_text_raw IS
  'Original sheet or Shopify text when sku_id is null. Listed by sku_review_order_lines.';
COMMENT ON COLUMN order_lines.unit_cost_snapshot IS
  'Cost effective on the order date. Later cost changes do not rewrite it. Hidden until the Owner can sign in.';
COMMENT ON COLUMN order_lines.removed_at IS
  'Line removed by an edit. The row stays. Hard DELETE is rejected.';

CREATE TABLE order_status_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES orders (id),
  from_status order_status,
  to_status order_status NOT NULL,
  change_source text NOT NULL,
  source_detail text,
  changed_by bigint REFERENCES users (id),
  changed_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT order_status_history_source_check CHECK (
    change_source IN ('shopify', 'courier', 'user', 'import', 'returns_scan')
  ),
  -- One opening row (from_status NULL) and one row per step. The graph has no loops.
  CONSTRAINT order_status_history_edge_key UNIQUE NULLS NOT DISTINCT (order_id, from_status, to_status)
);

CREATE INDEX order_status_history_order_idx ON order_status_history (order_id, changed_at);

CREATE TRIGGER order_status_history_append_only
  BEFORE UPDATE OR DELETE ON order_status_history
  FOR EACH ROW
  EXECUTE FUNCTION reject_append_only_mutation();

CREATE FUNCTION order_status_history_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  current_status order_status;
  deleted_at timestamptz;
  prior_id bigint;
BEGIN
  SELECT o.status, o.deleted_at
    INTO current_status, deleted_at
  FROM orders AS o
  WHERE o.id = NEW.order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order % does not exist', NEW.order_id;
  END IF;
  IF deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'order % is deleted', NEW.order_id;
  END IF;

  SELECT h.id
    INTO prior_id
  FROM order_status_history AS h
  WHERE h.order_id = NEW.order_id
  ORDER BY h.changed_at DESC, h.id DESC
  LIMIT 1;

  IF prior_id IS NULL THEN
    IF NEW.from_status IS NOT NULL THEN
      RAISE EXCEPTION 'first status row must have a null from_status';
    END IF;
    IF NEW.to_status IS DISTINCT FROM current_status THEN
      RAISE EXCEPTION 'first status row % does not match order status %', NEW.to_status, current_status;
    END IF;
  ELSE
    IF NEW.from_status IS DISTINCT FROM current_status THEN
      RAISE EXCEPTION 'from_status % does not match current status %', NEW.from_status, current_status;
    END IF;
    IF NOT order_status_transition_allowed(NEW.from_status, NEW.to_status) THEN
      RAISE EXCEPTION 'status cannot move from % to %', NEW.from_status, NEW.to_status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER order_status_history_before_insert
  BEFORE INSERT ON order_status_history
  FOR EACH ROW
  EXECUTE FUNCTION order_status_history_before_insert();

CREATE FUNCTION order_status_history_after_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- Transaction-local. Cleared before this function returns so a later
  -- statement in the same transaction cannot change status on its own.
  PERFORM set_config('selection.order_status_write', '1', true);
  UPDATE orders
  SET status = NEW.to_status
  WHERE id = NEW.order_id
    AND status IS DISTINCT FROM NEW.to_status;
  PERFORM set_config('selection.order_status_write', '', true);
  RETURN NULL;
END;
$$;

CREATE TRIGGER order_status_history_after_insert
  AFTER INSERT ON order_status_history
  FOR EACH ROW
  EXECUTE FUNCTION order_status_history_after_insert();

-- Re-reads the order at commit time. NEW.status from the original insert would
-- be stale once a later history row in the same transaction moved the status.
CREATE FUNCTION orders_status_matches_history() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  current_status order_status;
  order_no text;
  latest order_status;
BEGIN
  SELECT o.status, o.order_no
    INTO current_status, order_no
  FROM orders AS o
  WHERE o.id = NEW.id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT h.to_status
    INTO latest
  FROM order_status_history AS h
  WHERE h.order_id = NEW.id
  ORDER BY h.changed_at DESC, h.id DESC
  LIMIT 1;

  IF latest IS NULL THEN
    RAISE EXCEPTION 'order % has no status history', order_no;
  END IF;
  IF latest IS DISTINCT FROM current_status THEN
    RAISE EXCEPTION 'order % status % does not match status history %', order_no, current_status, latest;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER orders_status_matches_history
  AFTER INSERT OR UPDATE OF status ON orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION orders_status_matches_history();

COMMENT ON TABLE order_status_history IS
  'Append-only status steps. The first row has a null from_status and matches the inserted status. orders.status follows to_status.';
COMMENT ON COLUMN order_status_history.change_source IS
  'shopify, courier, user, import, or returns_scan.';

-- Match on normalize_sku_text, which is how raw_norm is stored. upper(trim)
-- would miss a trailing punctuation mark or odd spacing. Removed lines are
-- not open review work. The same text can match more than one source.
CREATE VIEW sku_review_order_lines AS
SELECT
  q.id AS review_id,
  q.raw_text,
  q.reason,
  q.status,
  ol.id AS order_line_id,
  ol.order_id
FROM sku_review_queue AS q
JOIN order_lines AS ol
  ON ol.sku_id IS NULL
 AND ol.removed_at IS NULL
 AND normalize_sku_text(ol.sku_text_raw) = q.raw_norm;

COMMENT ON VIEW sku_review_order_lines IS
  'Open and resolved review texts still sitting on a live order line with no SKU.';
