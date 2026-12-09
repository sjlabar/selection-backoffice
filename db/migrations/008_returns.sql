-- Warehouse returns scan (06), Phase 1 step 5.
-- Plain Postgres. No extensions. No Shopify call, no courier portal, no sheet import.
--
-- A return receipt is one parcel. Its lines are the order lines, with a piece
-- count for sellable, damaged, and missing. Sellable pieces post a
-- return_receipt movement into WH (source_key return_line:<id>:sellable).
-- Damaged pieces post one into DMG (return_line:<id>:damaged). Missing pieces
-- post nothing. The same source key cannot post twice.
--
-- mark_courier_returned is unchanged: it only sets the courier flag and the
-- shipment status. Stock is added here, when the warehouse saves the receipt.
-- Order status becomes Returned only through order_status_history
-- (change_source returns_scan). A direct update of orders.status still fails.
--
-- One live receipt per shipment (and per order when there is no CN). A second
-- save hits that unique index. A CN that matches no shipment is an open
-- not-found row. Linking it later creates the receipt and closes the row.
--
-- Left out on purpose:
--   voiding a receipt (Returned has no way back under the current transitions,
--   and a history edge cannot be inserted twice)
--   an automatic prompt inside add_shipment_cn (the open queue shows
--   shipment_exists_now, and the screen can link it)
--   closing a batch, unexpected SKUs found in the parcel, and courier charges
--   settlement_line_id has no foreign key until courier payments (step later)
--   importing the old Returns Scan sheet (step 6)

CREATE TYPE return_batch_status AS ENUM ('open', 'closed');

CREATE TYPE return_scan_result AS ENUM (
  'matched',
  'duplicate',
  'not_found',
  'invalid_format'
);

CREATE TYPE return_kind AS ENUM ('courier_rto', 'customer_return', 'exchange');

CREATE TYPE return_reason AS ENUM (
  'refused',
  'not_available',
  'wrong_address',
  'no_response',
  'cancelled_by_customer',
  'damaged_in_transit',
  'wrong_item',
  'exchange',
  'other',
  'unknown'
);

CREATE TYPE return_receipt_status AS ENUM ('received', 'voided');

CREATE TYPE return_not_found_status AS ENUM ('open', 'linked', 'scan_error', 'ignored');

CREATE TYPE return_not_found_reason AS ENUM (
  'no_shipment_for_cn',
  'incomplete_scan',
  'cn_missing_on_order',
  'other'
);

-- Same CN rules as normalize_cn, and a trailing spreadsheet ".0" is dropped.
CREATE FUNCTION normalize_return_cn(raw text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT normalize_cn(regexp_replace(btrim(coalesce(raw, '')), '\.0+$', ''));
$$;

COMMENT ON FUNCTION normalize_return_cn(text) IS
  'CN for a returns scan: trim, drop a trailing .0, then normalize_cn.';

-- A short leftover such as 646 is not a CN. A shipment that already stores
-- that text is still found; this check applies only when nothing matches.
CREATE FUNCTION return_cn_is_incomplete(cn text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT cn IS NULL OR length(cn) < 8;
$$;

CREATE FUNCTION next_return_batch_no(p_on date) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prefix text;
  v_n integer;
BEGIN
  v_prefix := 'R-' || to_char(p_on, 'YYMMDD') || '-';
  PERFORM pg_advisory_xact_lock(hashtext('return-batch:' || v_prefix));
  SELECT coalesce(max(substring(batch_no FROM length(v_prefix) + 1)::integer), 0) + 1
    INTO v_n
  FROM return_batches
  WHERE batch_no ~ ('^' || v_prefix || '[0-9]+$');
  RETURN v_prefix || lpad(v_n::text, 3, '0');
END;
$$;

COMMENT ON FUNCTION next_return_batch_no(date) IS
  'Next R-YYMMDD-NNN. Example R-EX numbers are ignored.';

CREATE FUNCTION next_return_receipt_no(p_on date) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prefix text;
  v_n integer;
BEGIN
  v_prefix := 'RR-' || to_char(p_on, 'YYMMDD') || '-';
  PERFORM pg_advisory_xact_lock(hashtext('return-receipt:' || v_prefix));
  SELECT coalesce(max(substring(receipt_no FROM length(v_prefix) + 1)::integer), 0) + 1
    INTO v_n
  FROM return_receipts
  WHERE receipt_no ~ ('^' || v_prefix || '[0-9]+$');
  RETURN v_prefix || lpad(v_n::text, 3, '0');
END;
$$;

COMMENT ON FUNCTION next_return_receipt_no(date) IS
  'Next RR-YYMMDD-NNN. Example RR-EX numbers are ignored.';

CREATE TABLE return_batches (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_no text NOT NULL,
  status return_batch_status NOT NULL DEFAULT 'open',
  courier_id bigint REFERENCES couriers (id),
  opened_by bigint REFERENCES users (id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_by bigint REFERENCES users (id),
  closed_at timestamptz,
  notes text,

  CONSTRAINT return_batches_no_key UNIQUE (batch_no),
  CONSTRAINT return_batches_no_not_blank CHECK (btrim(batch_no) <> ''),
  CONSTRAINT return_batches_closed CHECK (status = 'open' OR closed_at IS NOT NULL)
);

CREATE TRIGGER return_batches_reject_delete
  BEFORE DELETE ON return_batches
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE return_batches IS
  'One scanning session. Example batches use an R-EX number and are not the live batch.';

CREATE TABLE return_scans (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id bigint NOT NULL REFERENCES return_batches (id),
  raw_scan text NOT NULL,
  cn_norm text NOT NULL,
  courier_id bigint REFERENCES couriers (id),
  result return_scan_result NOT NULL,
  shipment_id bigint REFERENCES shipments (id),
  receipt_id bigint,
  scanned_by bigint REFERENCES users (id),
  scanned_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT return_scans_raw_not_blank CHECK (btrim(raw_scan) <> ''),
  CONSTRAINT return_scans_cn_not_blank CHECK (btrim(cn_norm) <> '')
);

CREATE INDEX return_scans_cn_idx ON return_scans (cn_norm);
CREATE INDEX return_scans_batch_idx ON return_scans (batch_id, scanned_at);

CREATE FUNCTION return_scans_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'return_scans is append-only' USING ERRCODE = '55000';
  END IF;
  IF OLD.receipt_id IS NOT NULL
    OR NEW.receipt_id IS NULL
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
    OR NEW.raw_scan IS DISTINCT FROM OLD.raw_scan
    OR NEW.cn_norm IS DISTINCT FROM OLD.cn_norm
    OR NEW.courier_id IS DISTINCT FROM OLD.courier_id
    OR NEW.result IS DISTINCT FROM OLD.result
    OR NEW.shipment_id IS DISTINCT FROM OLD.shipment_id
    OR NEW.scanned_by IS DISTINCT FROM OLD.scanned_by
    OR NEW.scanned_at IS DISTINCT FROM OLD.scanned_at
  THEN
    RAISE EXCEPTION 'return_scans is append-only' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER return_scans_append_only
  BEFORE UPDATE OR DELETE ON return_scans
  FOR EACH ROW
  EXECUTE FUNCTION return_scans_append_only();

COMMENT ON TABLE return_scans IS
  'Every scan attempt, including a duplicate and a CN that matched nothing. receipt_id is filled once when the receipt is saved.';

CREATE TABLE return_receipts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt_no text NOT NULL,
  batch_id bigint REFERENCES return_batches (id),
  shipment_id bigint REFERENCES shipments (id),
  order_id bigint REFERENCES orders (id),
  return_kind return_kind NOT NULL DEFAULT 'courier_rto',
  return_reason return_reason NOT NULL DEFAULT 'unknown',
  reason_note text,
  replacement_order_id bigint REFERENCES orders (id),
  status return_receipt_status NOT NULL DEFAULT 'received',
  received_at timestamptz NOT NULL DEFAULT now(),
  received_by bigint REFERENCES users (id),
  courier_returned_at timestamptz,
  status_conflict boolean NOT NULL DEFAULT false,
  status_conflict_note text,
  voided_by bigint REFERENCES users (id),
  voided_at timestamptz,
  void_reason text,
  settlement_line_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT return_receipts_no_key UNIQUE (receipt_no),
  CONSTRAINT return_receipts_no_not_blank CHECK (btrim(receipt_no) <> ''),
  CONSTRAINT return_receipts_link CHECK (shipment_id IS NOT NULL OR order_id IS NOT NULL),
  CONSTRAINT return_receipts_void CHECK (
    status <> 'voided' OR (voided_at IS NOT NULL AND void_reason IS NOT NULL AND btrim(void_reason) <> '')
  ),
  CONSTRAINT return_receipts_replacement_not_self CHECK (
    replacement_order_id IS NULL OR replacement_order_id <> order_id
  ),
  CONSTRAINT return_receipts_exchange_link CHECK (
    return_kind <> 'exchange' OR replacement_order_id IS NOT NULL
  )
);

CREATE UNIQUE INDEX return_receipts_one_live_per_shipment
  ON return_receipts (shipment_id)
  WHERE shipment_id IS NOT NULL AND status = 'received';

CREATE UNIQUE INDEX return_receipts_one_live_per_order_nocn
  ON return_receipts (order_id)
  WHERE shipment_id IS NULL AND status = 'received';

CREATE INDEX return_receipts_received_idx ON return_receipts (received_at);

CREATE TRIGGER return_receipts_set_updated_at
  BEFORE UPDATE ON return_receipts
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER return_receipts_reject_delete
  BEFORE DELETE ON return_receipts
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

-- Voiding is not built. The status column is here so a later step can add it
-- without a new table. Until then a receipt stays received.
CREATE FUNCTION return_receipts_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.receipt_no IS DISTINCT FROM OLD.receipt_no
    OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
    OR NEW.shipment_id IS DISTINCT FROM OLD.shipment_id
    OR NEW.order_id IS DISTINCT FROM OLD.order_id
    OR NEW.return_kind IS DISTINCT FROM OLD.return_kind
    OR NEW.return_reason IS DISTINCT FROM OLD.return_reason
    OR NEW.reason_note IS DISTINCT FROM OLD.reason_note
    OR NEW.replacement_order_id IS DISTINCT FROM OLD.replacement_order_id
    OR NEW.status IS DISTINCT FROM OLD.status
    OR NEW.received_at IS DISTINCT FROM OLD.received_at
    OR NEW.received_by IS DISTINCT FROM OLD.received_by
    OR NEW.courier_returned_at IS DISTINCT FROM OLD.courier_returned_at
    OR NEW.status_conflict IS DISTINCT FROM OLD.status_conflict
    OR NEW.status_conflict_note IS DISTINCT FROM OLD.status_conflict_note
    OR NEW.voided_by IS DISTINCT FROM OLD.voided_by
    OR NEW.voided_at IS DISTINCT FROM OLD.voided_at
    OR NEW.void_reason IS DISTINCT FROM OLD.void_reason
    OR NEW.settlement_line_id IS DISTINCT FROM OLD.settlement_line_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'a return receipt is not edited; voiding is a later step'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER return_receipts_guard
  BEFORE UPDATE ON return_receipts
  FOR EACH ROW
  EXECUTE FUNCTION return_receipts_guard();

COMMENT ON TABLE return_receipts IS
  'One parcel received in the warehouse. A second live receipt for the same shipment is rejected.';
COMMENT ON COLUMN return_receipts.courier_returned_at IS
  'Copied from the shipment when the courier flag was already set. The scan does not set the order flag.';
COMMENT ON COLUMN return_receipts.settlement_line_id IS
  'Hook for the courier-payment step. No foreign key until settlement_lines exists.';
COMMENT ON COLUMN return_receipts.status_conflict IS
  'True for an exchange, a partial customer return, or a parcel received while the order is Delivered.';

ALTER TABLE return_scans
  ADD CONSTRAINT return_scans_receipt_fk FOREIGN KEY (receipt_id) REFERENCES return_receipts (id);

CREATE TABLE return_receipt_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt_id bigint NOT NULL REFERENCES return_receipts (id),
  order_line_id bigint REFERENCES order_lines (id),
  sku_id bigint REFERENCES skus (id),
  sku_text_raw text,
  qty_expected integer NOT NULL DEFAULT 0,
  qty_sellable integer NOT NULL DEFAULT 0,
  qty_damaged integer NOT NULL DEFAULT 0,
  qty_missing integer NOT NULL DEFAULT 0,
  condition_note text,
  stock_movement_id bigint REFERENCES stock_movements (id),
  damaged_movement_id bigint REFERENCES stock_movements (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT return_receipt_lines_qty_nonneg CHECK (
    qty_expected >= 0 AND qty_sellable >= 0 AND qty_damaged >= 0 AND qty_missing >= 0
  ),
  CONSTRAINT return_receipt_lines_balance CHECK (
    qty_sellable + qty_damaged + qty_missing = qty_expected
  ),
  CONSTRAINT return_receipt_lines_sku_known CHECK (
    sku_id IS NOT NULL OR sku_text_raw IS NOT NULL OR order_line_id IS NOT NULL
  ),
  CONSTRAINT return_receipt_lines_line_key UNIQUE NULLS NOT DISTINCT (receipt_id, order_line_id, sku_id)
);

CREATE INDEX return_receipt_lines_receipt_idx ON return_receipt_lines (receipt_id);

CREATE TRIGGER return_receipt_lines_reject_delete
  BEFORE DELETE ON return_receipt_lines
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

-- Movement ids are filled once, in the same save. Counts are not edited.
CREATE FUNCTION return_receipt_lines_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.receipt_id IS DISTINCT FROM OLD.receipt_id
    OR NEW.order_line_id IS DISTINCT FROM OLD.order_line_id
    OR NEW.sku_id IS DISTINCT FROM OLD.sku_id
    OR NEW.sku_text_raw IS DISTINCT FROM OLD.sku_text_raw
    OR NEW.qty_expected IS DISTINCT FROM OLD.qty_expected
    OR NEW.qty_sellable IS DISTINCT FROM OLD.qty_sellable
    OR NEW.qty_damaged IS DISTINCT FROM OLD.qty_damaged
    OR NEW.qty_missing IS DISTINCT FROM OLD.qty_missing
    OR NEW.condition_note IS DISTINCT FROM OLD.condition_note
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.stock_movement_id IS NOT NULL AND NEW.stock_movement_id IS DISTINCT FROM OLD.stock_movement_id)
    OR (OLD.damaged_movement_id IS NOT NULL AND NEW.damaged_movement_id IS DISTINCT FROM OLD.damaged_movement_id)
  THEN
    RAISE EXCEPTION 'return receipt lines are not edited'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER return_receipt_lines_guard
  BEFORE UPDATE ON return_receipt_lines
  FOR EACH ROW
  EXECUTE FUNCTION return_receipt_lines_guard();

COMMENT ON TABLE return_receipt_lines IS
  'Pieces of one order line. Sellable and damaged each post one stock movement. Missing posts none. An unknown SKU posts none.';

CREATE TABLE return_not_found_queue (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scan_id bigint NOT NULL REFERENCES return_scans (id),
  cn_norm text NOT NULL,
  courier_id bigint REFERENCES couriers (id),
  reason return_not_found_reason NOT NULL DEFAULT 'no_shipment_for_cn',
  status return_not_found_status NOT NULL DEFAULT 'open',
  linked_shipment_id bigint REFERENCES shipments (id),
  linked_receipt_id bigint REFERENCES return_receipts (id),
  resolved_by bigint REFERENCES users (id),
  resolved_at timestamptz,
  resolution_note text,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_rechecked_at timestamptz,

  CONSTRAINT return_not_found_cn_not_blank CHECK (btrim(cn_norm) <> ''),
  CONSTRAINT return_not_found_linked CHECK (
    status <> 'linked' OR (linked_shipment_id IS NOT NULL AND linked_receipt_id IS NOT NULL)
  ),
  CONSTRAINT return_not_found_resolved CHECK (status = 'open' OR resolved_at IS NOT NULL)
);

CREATE UNIQUE INDEX return_not_found_open_cn_key
  ON return_not_found_queue (cn_norm)
  WHERE status = 'open';

CREATE INDEX return_not_found_status_idx
  ON return_not_found_queue (status, first_seen_at);

CREATE TRIGGER return_not_found_queue_reject_delete
  BEFORE DELETE ON return_not_found_queue
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

CREATE FUNCTION return_not_found_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.scan_id IS DISTINCT FROM OLD.scan_id
    OR NEW.cn_norm IS DISTINCT FROM OLD.cn_norm
    OR NEW.courier_id IS DISTINCT FROM OLD.courier_id
    OR NEW.reason IS DISTINCT FROM OLD.reason
    OR NEW.first_seen_at IS DISTINCT FROM OLD.first_seen_at
  THEN
    RAISE EXCEPTION 'a not-found row keeps the scan that opened it'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'open'
    AND (
      NEW.status IS DISTINCT FROM OLD.status
      OR NEW.linked_shipment_id IS DISTINCT FROM OLD.linked_shipment_id
      OR NEW.linked_receipt_id IS DISTINCT FROM OLD.linked_receipt_id
    )
  THEN
    RAISE EXCEPTION 'a resolved not-found row stays resolved'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER return_not_found_guard
  BEFORE UPDATE ON return_not_found_queue
  FOR EACH ROW
  EXECUTE FUNCTION return_not_found_guard();

COMMENT ON TABLE return_not_found_queue IS
  'A scanned CN that matched no shipment. One open row per CN. Linked, scan_error, and ignored are the resolved states.';

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_return_receipt_fk
  FOREIGN KEY (return_receipt_id) REFERENCES return_receipts (id);

CREATE INDEX stock_movements_return_receipt_idx
  ON stock_movements (return_receipt_id)
  WHERE return_receipt_id IS NOT NULL;

COMMENT ON COLUMN stock_movements.return_receipt_id IS
  'Set by the warehouse receipt. The source key return_line:<id>:sellable or :damaged stops a second posting.';

CREATE VIEW returns_courier_returned_not_received AS
SELECT
  s.id AS shipment_id,
  s.cn,
  c.name AS courier,
  s.returned_at AS courier_returned_at,
  (now()::date - s.returned_at::date) AS days_since_courier_returned,
  array_agg(o.order_no ORDER BY o.order_no) FILTER (WHERE o.order_no IS NOT NULL) AS order_nos,
  array_agg(DISTINCT o.status) FILTER (WHERE o.id IS NOT NULL) AS order_statuses,
  bool_or(o.courier_returned_at IS NOT NULL) AS courier_returned_flag
FROM shipments AS s
LEFT JOIN couriers AS c ON c.id = s.courier_id
LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
LEFT JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
WHERE (s.status = 'returned' OR o.courier_returned_at IS NOT NULL)
  AND NOT EXISTS (
    SELECT 1
    FROM return_receipts AS r
    WHERE r.shipment_id = s.id
      AND r.status = 'received'
  )
GROUP BY s.id, c.name;

COMMENT ON VIEW returns_courier_returned_not_received IS
  'Courier says returned, or the shipment is returned, and the warehouse has no live receipt.';

CREATE VIEW returns_not_found_open AS
SELECT
  q.id,
  q.cn_norm,
  c.name AS courier,
  q.reason,
  q.first_seen_at,
  (now()::date - q.first_seen_at::date) AS days_open,
  EXISTS (SELECT 1 FROM shipments AS s WHERE s.cn = q.cn_norm) AS shipment_exists_now
FROM return_not_found_queue AS q
LEFT JOIN couriers AS c ON c.id = q.courier_id
WHERE q.status = 'open';

COMMENT ON VIEW returns_not_found_open IS
  'Open not-found scans. shipment_exists_now means the CN was booked after the scan and can be linked.';

CREATE FUNCTION open_return_batch(
  p_actor bigint,
  p_batch_no text DEFAULT NULL,
  p_courier_id bigint DEFAULT NULL,
  p_notes text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_no text;
  v_id bigint;
  v_day date;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;

  v_no := nullif(btrim(coalesce(p_batch_no, '')), '');
  IF v_no IS NOT NULL THEN
    SELECT id INTO v_id FROM return_batches WHERE batch_no = v_no;
    IF v_id IS NOT NULL THEN
      RETURN v_id;
    END IF;
  ELSE
    v_day := (now() AT TIME ZONE 'Asia/Karachi')::date;
    v_no := next_return_batch_no(v_day);
  END IF;

  INSERT INTO return_batches (batch_no, courier_id, opened_by, notes)
  VALUES (v_no, p_courier_id, p_actor, nullif(btrim(coalesce(p_notes, '')), ''))
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION open_return_batch(bigint, text, bigint, text) IS
  'Opens a scanning batch. An existing batch number is returned unchanged.';

-- Latest real open batch. Example R-EX batches are not used for a live scan.
CREATE FUNCTION current_return_batch(p_actor bigint) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
BEGIN
  SELECT id
    INTO v_id
  FROM return_batches
  WHERE status = 'open'
    AND batch_no NOT LIKE 'R-EX-%'
  ORDER BY opened_at DESC, id DESC
  LIMIT 1;

  IF v_id IS NULL THEN
    v_id := open_return_batch(p_actor);
  END IF;
  RETURN v_id;
END;
$$;

CREATE FUNCTION post_return_receipt_movement(
  p_sku_id bigint,
  p_location_id bigint,
  p_qty integer,
  p_source_key text,
  p_receipt_id bigint,
  p_line_id bigint,
  p_source_ref text,
  p_order_line_id bigint,
  p_occurred_at timestamptz,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_key text := btrim(coalesce(p_source_key, ''));
  v_existing_id bigint;
  v_existing_qty integer;
  v_existing_receipt bigint;
  v_id bigint;
BEGIN
  IF v_key = '' THEN
    RAISE EXCEPTION 'a stock movement needs a source key' USING ERRCODE = '55000';
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'a return receipt adds stock' USING ERRCODE = '55000';
  END IF;

  SELECT id, qty, return_receipt_id
    INTO v_existing_id, v_existing_qty, v_existing_receipt
  FROM stock_movements
  WHERE source_type = 'return_receipt'
    AND source_key = v_key
    AND sku_id = p_sku_id
    AND location_id = p_location_id;

  IF FOUND THEN
    IF v_existing_qty IS DISTINCT FROM p_qty
      OR v_existing_receipt IS DISTINCT FROM p_receipt_id
    THEN
      RAISE EXCEPTION 'this stock event was already posted' USING ERRCODE = '55000';
    END IF;
    RETURN v_existing_id;
  END IF;

  INSERT INTO stock_movements (
    sku_id,
    location_id,
    movement_type,
    qty,
    source_type,
    source_id,
    source_ref,
    source_key,
    order_line_id,
    return_receipt_id,
    occurred_at,
    created_by
  )
  VALUES (
    p_sku_id,
    p_location_id,
    'return_receipt',
    p_qty,
    'return_receipt',
    p_line_id,
    p_source_ref,
    v_key,
    p_order_line_id,
    p_receipt_id,
    coalesce(p_occurred_at, now()),
    p_actor
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION post_return_receipt_movement(
  bigint, bigint, integer, text, bigint, bigint, text, bigint, timestamptz, bigint
) IS
  'Posts one return_receipt movement. The same source key, SKU, and location returns the existing row.';

CREATE FUNCTION receive_return_receipt(
  p_shipment_id bigint,
  p_order_id bigint,
  p_batch_id bigint,
  p_raw_scan text,
  p_return_kind return_kind,
  p_return_reason return_reason,
  p_reason_note text,
  p_replacement_order_id bigint,
  p_lines jsonb,
  p_actor bigint,
  p_received_at timestamptz DEFAULT NULL,
  p_scan_id bigint DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_shipment bigint := p_shipment_id;
  v_order bigint := p_order_id;
  v_order_ids bigint[];
  v_at timestamptz;
  v_day date;
  v_no text;
  v_receipt bigint;
  v_wh bigint;
  v_dmg bigint;
  v_ship_status shipment_status;
  v_ship_returned_at timestamptz;
  v_ship_cn text;
  v_ship_courier bigint;
  v_courier_at timestamptz;
  v_conflict boolean := false;
  v_conflict_note text;
  v_note text;
  v_raw text;
  v_cn text;
  v_order_no text;
  v_line record;
  v_move bigint;
  v_attached integer;
  v_n integer;
  v_constraint text;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_batch_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM return_batches WHERE id = p_batch_id AND status = 'open'
  ) THEN
    RAISE EXCEPTION 'an open returns batch is required' USING ERRCODE = '55000';
  END IF;
  IF p_return_kind IS NULL OR p_return_reason IS NULL THEN
    RAISE EXCEPTION 'a return needs a kind and a reason' USING ERRCODE = '55000';
  END IF;
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'return lines are required' USING ERRCODE = '55000';
  END IF;

  IF p_return_kind = 'exchange' THEN
    IF p_replacement_order_id IS NULL THEN
      RAISE EXCEPTION 'an exchange needs the replacement order' USING ERRCODE = '55000';
    END IF;
    PERFORM 1
    FROM orders
    WHERE id = p_replacement_order_id
      AND deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'replacement order does not exist' USING ERRCODE = '55000';
    END IF;
  ELSIF p_replacement_order_id IS NOT NULL THEN
    RAISE EXCEPTION 'only an exchange has a replacement order' USING ERRCODE = '55000';
  END IF;

  IF v_shipment IS NULL AND v_order IS NOT NULL THEN
    SELECT count(*)::integer
      INTO v_n
    FROM shipment_orders
    WHERE order_id = v_order
      AND is_active;
    IF v_n > 1 THEN
      RAISE EXCEPTION 'this order is on more than one parcel; scan the CN' USING ERRCODE = '55000';
    ELSIF v_n = 1 THEN
      SELECT shipment_id
        INTO v_shipment
      FROM shipment_orders
      WHERE order_id = v_order
        AND is_active;
    END IF;
  END IF;

  IF v_shipment IS NULL AND v_order IS NULL THEN
    RAISE EXCEPTION 'scan a CN or an order number' USING ERRCODE = '55000';
  END IF;

  IF v_shipment IS NOT NULL THEN
    SELECT status, returned_at, cn, courier_id
      INTO v_ship_status, v_ship_returned_at, v_ship_cn, v_ship_courier
    FROM shipments
    WHERE id = v_shipment
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'shipment % does not exist', v_shipment USING ERRCODE = '55000';
    END IF;
    IF v_ship_status IN ('booked', 'cancelled', 'lost') THEN
      RAISE EXCEPTION 'this parcel has not been handed over' USING ERRCODE = '55000';
    END IF;

    SELECT coalesce(array_agg(so.order_id ORDER BY so.order_id), '{}')
      INTO v_order_ids
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
    WHERE so.shipment_id = v_shipment
      AND so.is_active;
  ELSE
    v_order_ids := ARRAY[v_order];
  END IF;

  IF v_order_ids IS NULL OR cardinality(v_order_ids) = 0 THEN
    RAISE EXCEPTION 'this parcel has no order' USING ERRCODE = '55000';
  END IF;

  PERFORM o.id
  FROM orders AS o
  WHERE o.id = ANY (v_order_ids)
  ORDER BY o.id
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM orders
    WHERE id = ANY (v_order_ids)
      AND (
        deleted_at IS NOT NULL
        OR status NOT IN ('dispatched', 'delivered', 'returned')
      )
  ) THEN
    RAISE EXCEPTION 'only a dispatched or delivered order can be received' USING ERRCODE = '55000';
  END IF;

  IF p_replacement_order_id = ANY (v_order_ids) THEN
    RAISE EXCEPTION 'the replacement is a different order' USING ERRCODE = '55000';
  END IF;

  IF v_shipment IS NOT NULL AND EXISTS (
    SELECT 1
    FROM return_receipts
    WHERE shipment_id = v_shipment
      AND status = 'received'
  ) THEN
    RAISE EXCEPTION 'this parcel was already received' USING ERRCODE = '55000';
  END IF;
  IF v_shipment IS NULL AND EXISTS (
    SELECT 1
    FROM return_receipts
    WHERE order_id = v_order
      AND shipment_id IS NULL
      AND status = 'received'
  ) THEN
    RAISE EXCEPTION 'this order was already received' USING ERRCODE = '55000';
  END IF;

  IF (
    SELECT count(*) <> count(DISTINCT i.order_line_id)
    FROM jsonb_to_recordset(p_lines) AS i(order_line_id bigint)
  ) OR EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_lines) AS i(order_line_id bigint)
    WHERE i.order_line_id IS NULL
  ) THEN
    RAISE EXCEPTION 'each order line is entered once' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM order_lines AS ol
    WHERE ol.order_id = ANY (v_order_ids)
      AND ol.removed_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_to_recordset(p_lines) AS i(order_line_id bigint)
        WHERE i.order_line_id = ol.id
      )
  ) OR EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_lines) AS i(order_line_id bigint)
    WHERE NOT EXISTS (
      SELECT 1
      FROM order_lines AS ol
      WHERE ol.id = i.order_line_id
        AND ol.order_id = ANY (v_order_ids)
        AND ol.removed_at IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'enter a count for every order line' USING ERRCODE = '55000';
  END IF;

  FOR v_line IN
    SELECT
      i.qty_sellable,
      i.qty_damaged,
      i.qty_missing,
      ol.qty AS line_qty
    FROM jsonb_to_recordset(p_lines) AS i(
      order_line_id bigint,
      qty_sellable integer,
      qty_damaged integer,
      qty_missing integer
    )
    JOIN order_lines AS ol ON ol.id = i.order_line_id
  LOOP
    IF v_line.qty_sellable IS NULL
      OR v_line.qty_damaged IS NULL
      OR v_line.qty_missing IS NULL
    THEN
      RAISE EXCEPTION 'enter sellable, damaged, and missing for every line' USING ERRCODE = '55000';
    END IF;
    IF v_line.qty_sellable < 0 OR v_line.qty_damaged < 0 OR v_line.qty_missing < 0 THEN
      RAISE EXCEPTION 'piece counts cannot be negative' USING ERRCODE = '55000';
    END IF;
    IF p_return_kind = 'courier_rto'
      AND v_line.qty_sellable + v_line.qty_damaged + v_line.qty_missing <> v_line.line_qty
    THEN
      RAISE EXCEPTION 'a courier return accounts for every piece on the line' USING ERRCODE = '55000';
    END IF;
    IF p_return_kind <> 'courier_rto'
      AND v_line.qty_sellable + v_line.qty_damaged + v_line.qty_missing > v_line.line_qty
    THEN
      RAISE EXCEPTION 'received pieces cannot exceed the order line' USING ERRCODE = '55000';
    END IF;
  END LOOP;

  IF p_return_kind = 'customer_return'
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(p_lines) AS i(
        qty_sellable integer,
        qty_damaged integer,
        qty_missing integer
      )
      WHERE i.qty_sellable + i.qty_damaged + i.qty_missing > 0
    )
  THEN
    RAISE EXCEPTION 'enter the pieces that came back' USING ERRCODE = '55000';
  END IF;

  v_conflict := p_return_kind = 'exchange';
  v_conflict_note := CASE
    WHEN p_return_kind = 'exchange' THEN 'Exchange. Review the replacement order.'
    ELSE NULL
  END;

  IF EXISTS (
    SELECT 1
    FROM orders AS o
    WHERE o.id = ANY (v_order_ids)
      AND o.status = 'delivered'
      AND NOT (
        p_return_kind = 'customer_return'
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_to_recordset(p_lines) AS i(
            order_line_id bigint,
            qty_sellable integer,
            qty_damaged integer,
            qty_missing integer
          )
          JOIN order_lines AS ol ON ol.id = i.order_line_id
          WHERE ol.order_id = o.id
            AND (
              i.qty_sellable + i.qty_damaged + i.qty_missing <> ol.qty
              OR i.qty_missing > 0
            )
        )
      )
  ) THEN
    v_conflict := true;
    v_conflict_note := coalesce(v_conflict_note, 'Parcel received while the order is Delivered.');
  END IF;

  IF p_return_kind = 'customer_return' AND EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_lines) AS i(
      order_line_id bigint,
      qty_sellable integer,
      qty_damaged integer,
      qty_missing integer
    )
    JOIN order_lines AS ol ON ol.id = i.order_line_id
    WHERE ol.order_id = ANY (v_order_ids)
      AND (
        i.qty_sellable + i.qty_damaged + i.qty_missing <> ol.qty
        OR i.qty_missing > 0
      )
  ) THEN
    v_conflict := true;
    v_conflict_note := coalesce(v_conflict_note, 'Partial return.');
  END IF;

  v_at := coalesce(p_received_at, now());
  v_day := (v_at AT TIME ZONE 'Asia/Karachi')::date;
  v_no := next_return_receipt_no(v_day);
  v_note := nullif(btrim(coalesce(p_reason_note, '')), '');

  IF v_ship_status = 'returned' THEN
    v_courier_at := v_ship_returned_at;
  END IF;
  SELECT coalesce(v_courier_at, min(o.courier_returned_at))
    INTO v_courier_at
  FROM orders AS o
  WHERE o.id = ANY (v_order_ids);

  BEGIN
    INSERT INTO return_receipts (
      receipt_no,
      batch_id,
      shipment_id,
      order_id,
      return_kind,
      return_reason,
      reason_note,
      replacement_order_id,
      received_at,
      received_by,
      courier_returned_at,
      status_conflict,
      status_conflict_note
    )
    VALUES (
      v_no,
      p_batch_id,
      v_shipment,
      CASE WHEN v_shipment IS NULL THEN v_order ELSE NULL END,
      p_return_kind,
      p_return_reason,
      v_note,
      p_replacement_order_id,
      v_at,
      p_actor,
      v_courier_at,
      v_conflict,
      v_conflict_note
    )
    RETURNING id INTO v_receipt;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint IN (
        'return_receipts_one_live_per_shipment',
        'return_receipts_one_live_per_order_nocn'
      ) THEN
        RAISE EXCEPTION 'this parcel was already received' USING ERRCODE = '55000';
      END IF;
      RAISE;
  END;

  INSERT INTO return_receipt_lines (
    receipt_id,
    order_line_id,
    sku_id,
    sku_text_raw,
    qty_expected,
    qty_sellable,
    qty_damaged,
    qty_missing
  )
  SELECT
    v_receipt,
    ol.id,
    ol.sku_id,
    CASE WHEN ol.sku_id IS NULL THEN ol.sku_text_raw ELSE NULL END,
    i.qty_sellable + i.qty_damaged + i.qty_missing,
    i.qty_sellable,
    i.qty_damaged,
    i.qty_missing
  FROM jsonb_to_recordset(p_lines) AS i(
    order_line_id bigint,
    qty_sellable integer,
    qty_damaged integer,
    qty_missing integer
  )
  JOIN order_lines AS ol ON ol.id = i.order_line_id;

  SELECT id INTO v_wh
  FROM stock_locations
  WHERE code = 'WH' AND is_active AND is_sellable;
  SELECT id INTO v_dmg
  FROM stock_locations
  WHERE code = 'DMG' AND is_active AND NOT is_sellable;
  IF v_wh IS NULL OR v_dmg IS NULL THEN
    RAISE EXCEPTION 'warehouse or damaged location is missing' USING ERRCODE = '55000';
  END IF;

  FOR v_line IN
    SELECT id, sku_id, qty_sellable, qty_damaged, order_line_id
    FROM return_receipt_lines
    WHERE receipt_id = v_receipt
      AND sku_id IS NOT NULL
      AND (qty_sellable > 0 OR qty_damaged > 0)
  LOOP
    IF v_line.qty_sellable > 0 THEN
      v_move := post_return_receipt_movement(
        p_sku_id => v_line.sku_id,
        p_location_id => v_wh,
        p_qty => v_line.qty_sellable,
        p_source_key => 'return_line:' || v_line.id::text || ':sellable',
        p_receipt_id => v_receipt,
        p_line_id => v_line.id,
        p_source_ref => v_no,
        p_order_line_id => v_line.order_line_id,
        p_occurred_at => v_at,
        p_actor => p_actor
      );
      UPDATE return_receipt_lines
      SET stock_movement_id = v_move
      WHERE id = v_line.id;
    END IF;
    IF v_line.qty_damaged > 0 THEN
      v_move := post_return_receipt_movement(
        p_sku_id => v_line.sku_id,
        p_location_id => v_dmg,
        p_qty => v_line.qty_damaged,
        p_source_key => 'return_line:' || v_line.id::text || ':damaged',
        p_receipt_id => v_receipt,
        p_line_id => v_line.id,
        p_source_ref => v_no,
        p_order_line_id => v_line.order_line_id,
        p_occurred_at => v_at,
        p_actor => p_actor
      );
      UPDATE return_receipt_lines
      SET damaged_movement_id = v_move
      WHERE id = v_line.id;
    END IF;
  END LOOP;

  IF v_ship_status IN ('picked_up', 'in_transit', 'out_for_delivery') THEN
    PERFORM set_config('selection.shipment_status_write', '1', true);
    BEGIN
      UPDATE shipments
      SET status = 'returned',
          returned_at = coalesce(returned_at, v_at)
      WHERE id = v_shipment;
      PERFORM set_config('selection.shipment_status_write', '', true);
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('selection.shipment_status_write', '', true);
      RAISE;
    END;
  END IF;

  INSERT INTO order_status_history (
    order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at
  )
  SELECT
    o.id,
    o.status,
    'returned'::order_status,
    'returns_scan',
    v_no,
    p_actor,
    v_at
  FROM orders AS o
  WHERE o.id = ANY (v_order_ids)
    AND (
      o.status = 'dispatched'
      OR (
        o.status = 'delivered'
        AND p_return_kind = 'customer_return'
        AND NOT EXISTS (
          SELECT 1
          FROM return_receipt_lines AS l
          JOIN order_lines AS ol ON ol.id = l.order_line_id
          WHERE l.receipt_id = v_receipt
            AND ol.order_id = o.id
            AND (l.qty_expected <> ol.qty OR l.qty_missing > 0)
        )
      )
    );

  v_raw := nullif(btrim(coalesce(p_raw_scan, '')), '');
  IF v_raw IS NULL THEN
    SELECT min(order_no) INTO v_order_no FROM orders WHERE id = ANY (v_order_ids);
    v_raw := coalesce(v_ship_cn, v_order_no, v_no);
  END IF;
  v_cn := coalesce(normalize_return_cn(v_raw), v_ship_cn, v_raw);

  v_attached := 0;
  IF p_scan_id IS NOT NULL THEN
    UPDATE return_scans
    SET receipt_id = v_receipt
    WHERE id = p_scan_id
      AND result = 'matched'
      AND receipt_id IS NULL
      AND shipment_id IS NOT DISTINCT FROM v_shipment;
    GET DIAGNOSTICS v_attached = ROW_COUNT;
  END IF;
  IF v_attached = 0 THEN
    INSERT INTO return_scans (
      batch_id, raw_scan, cn_norm, courier_id, result, shipment_id, receipt_id, scanned_by, scanned_at
    )
    VALUES (
      p_batch_id, v_raw, v_cn, v_ship_courier, 'matched', v_shipment, v_receipt, p_actor, v_at
    );
  END IF;

  IF v_ship_cn IS NOT NULL THEN
    UPDATE return_not_found_queue
    SET
      status = 'linked',
      linked_shipment_id = v_shipment,
      linked_receipt_id = v_receipt,
      resolved_by = p_actor,
      resolved_at = v_at,
      last_rechecked_at = v_at,
      resolution_note = coalesce(resolution_note, 'CN matched a shipment when the parcel was received')
    WHERE status = 'open'
      AND cn_norm = v_ship_cn;
  END IF;

  RETURN v_receipt;
END;
$$;

COMMENT ON FUNCTION receive_return_receipt(
  bigint, bigint, bigint, text, return_kind, return_reason, text, bigint, jsonb, bigint, timestamptz, bigint
) IS
  'Saves one receipt, its lines, stock, and the Returned history row in this transaction. A second live receipt is rejected.';

CREATE FUNCTION record_return_scan(
  p_batch_id bigint,
  p_raw text,
  p_actor bigint,
  p_courier_id bigint DEFAULT NULL
) RETURNS TABLE (
  scan_id bigint,
  result return_scan_result,
  shipment_id bigint,
  receipt_id bigint,
  queue_id bigint,
  match_count integer
)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
DECLARE
  v_cn text;
  v_ids bigint[];
  v_count integer;
  v_ship bigint;
  v_receipt bigint;
  v_scan bigint;
  v_queue bigint;
  v_courier bigint;
  v_pattern_count integer;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_batch_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM return_batches WHERE id = p_batch_id AND status = 'open'
  ) THEN
    RAISE EXCEPTION 'an open returns batch is required' USING ERRCODE = '55000';
  END IF;
  IF p_raw IS NULL OR btrim(p_raw) = '' THEN
    RAISE EXCEPTION 'scan a CN' USING ERRCODE = '55000';
  END IF;

  v_cn := normalize_return_cn(p_raw);
  IF v_cn IS NULL THEN
    RAISE EXCEPTION 'scan a CN' USING ERRCODE = '55000';
  END IF;

  SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}')
    INTO v_ids
  FROM shipments AS s
  WHERE s.cn = v_cn;
  v_count := cardinality(v_ids);

  IF v_count = 0 AND return_cn_is_incomplete(v_cn) THEN
    INSERT INTO return_scans (batch_id, raw_scan, cn_norm, result, scanned_by)
    VALUES (p_batch_id, p_raw, v_cn, 'invalid_format', p_actor)
    RETURNING id INTO v_scan;
    RETURN QUERY
    SELECT v_scan, 'invalid_format'::return_scan_result, NULL::bigint, NULL::bigint, NULL::bigint, 0;
    RETURN;
  END IF;

  IF v_count > 1 AND p_courier_id IS NULL THEN
    RETURN QUERY
    SELECT NULL::bigint, NULL::return_scan_result, NULL::bigint, NULL::bigint, NULL::bigint, v_count;
    RETURN;
  END IF;

  IF p_courier_id IS NOT NULL THEN
    SELECT s.id
      INTO v_ship
    FROM shipments AS s
    WHERE s.cn = v_cn
      AND s.courier_id = p_courier_id;
    IF v_ship IS NULL THEN
      RAISE EXCEPTION 'that courier has no shipment for this CN' USING ERRCODE = '55000';
    END IF;
  ELSIF v_count = 1 THEN
    v_ship := v_ids[1];
  END IF;

  IF v_ship IS NOT NULL THEN
    SELECT id
      INTO v_receipt
    FROM return_receipts
    WHERE shipment_id = v_ship
      AND status = 'received';

    INSERT INTO return_scans (
      batch_id, raw_scan, cn_norm, courier_id, result, shipment_id, receipt_id, scanned_by
    )
    SELECT
      p_batch_id,
      p_raw,
      v_cn,
      s.courier_id,
      CASE WHEN v_receipt IS NULL THEN 'matched' ELSE 'duplicate' END::return_scan_result,
      s.id,
      v_receipt,
      p_actor
    FROM shipments AS s
    WHERE s.id = v_ship
    RETURNING id INTO v_scan;

    RETURN QUERY
    SELECT
      v_scan,
      CASE WHEN v_receipt IS NULL THEN 'matched' ELSE 'duplicate' END::return_scan_result,
      v_ship,
      v_receipt,
      NULL::bigint,
      1;
    RETURN;
  END IF;

  SELECT min(c.id), count(*)::integer
    INTO v_courier, v_pattern_count
  FROM couriers AS c
  WHERE c.is_active
    AND c.cn_pattern IS NOT NULL
    AND v_cn ~ c.cn_pattern;
  IF v_pattern_count IS DISTINCT FROM 1 THEN
    v_courier := NULL;
  END IF;

  INSERT INTO return_scans (
    batch_id, raw_scan, cn_norm, courier_id, result, scanned_by
  )
  VALUES (
    p_batch_id, p_raw, v_cn, coalesce(p_courier_id, v_courier), 'not_found', p_actor
  )
  RETURNING id INTO v_scan;

  SELECT id
    INTO v_queue
  FROM return_not_found_queue
  WHERE cn_norm = v_cn
    AND status = 'open'
  FOR UPDATE;

  IF v_queue IS NULL THEN
    BEGIN
      INSERT INTO return_not_found_queue (scan_id, cn_norm, courier_id, reason)
      VALUES (v_scan, v_cn, coalesce(p_courier_id, v_courier), 'no_shipment_for_cn')
      RETURNING id INTO v_queue;
    EXCEPTION
      WHEN unique_violation THEN
        SELECT id
          INTO v_queue
        FROM return_not_found_queue
        WHERE cn_norm = v_cn
          AND status = 'open';
    END;
  END IF;

  RETURN QUERY
  SELECT v_scan, 'not_found'::return_scan_result, NULL::bigint, NULL::bigint, v_queue, 0;
END;
$$;

COMMENT ON FUNCTION record_return_scan(bigint, text, bigint, bigint) IS
  'Logs one scan. A matched CN waits for the receipt. A duplicate or a not-found CN is stored and does not add stock.';

CREATE FUNCTION link_return_not_found(
  p_queue_id bigint,
  p_shipment_id bigint,
  p_batch_id bigint,
  p_raw_scan text,
  p_return_kind return_kind,
  p_return_reason return_reason,
  p_reason_note text,
  p_replacement_order_id bigint,
  p_lines jsonb,
  p_actor bigint,
  p_resolution_note text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status return_not_found_status;
  v_receipt bigint;
  v_at timestamptz := now();
BEGIN
  IF p_queue_id IS NULL OR p_shipment_id IS NULL THEN
    RAISE EXCEPTION 'pick the not-found row and the shipment' USING ERRCODE = '55000';
  END IF;

  SELECT status
    INTO v_status
  FROM return_not_found_queue
  WHERE id = p_queue_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that not-found row does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'that not-found row is not open' USING ERRCODE = '55000';
  END IF;

  v_receipt := receive_return_receipt(
    p_shipment_id => p_shipment_id,
    p_order_id => NULL,
    p_batch_id => p_batch_id,
    p_raw_scan => p_raw_scan,
    p_return_kind => p_return_kind,
    p_return_reason => p_return_reason,
    p_reason_note => p_reason_note,
    p_replacement_order_id => p_replacement_order_id,
    p_lines => p_lines,
    p_actor => p_actor
  );

  UPDATE return_not_found_queue
  SET
    status = 'linked',
    linked_shipment_id = p_shipment_id,
    linked_receipt_id = v_receipt,
    resolved_by = p_actor,
    resolved_at = v_at,
    last_rechecked_at = v_at,
    resolution_note = coalesce(nullif(btrim(coalesce(p_resolution_note, '')), ''), resolution_note, 'Linked to a shipment.')
  WHERE id = p_queue_id
    AND status = 'open';

  IF NOT FOUND AND NOT EXISTS (
    SELECT 1
    FROM return_not_found_queue
    WHERE id = p_queue_id
      AND status = 'linked'
      AND linked_receipt_id = v_receipt
  ) THEN
    RAISE EXCEPTION 'that not-found row is not open' USING ERRCODE = '55000';
  END IF;

  RETURN v_receipt;
END;
$$;

COMMENT ON FUNCTION link_return_not_found(
  bigint, bigint, bigint, text, return_kind, return_reason, text, bigint, jsonb, bigint, text
) IS
  'Receives the shipment and marks the open not-found row linked. Used when the CN was booked later or the scan was a typo.';

CREATE FUNCTION resolve_return_not_found(
  p_queue_id bigint,
  p_status return_not_found_status,
  p_note text,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('scan_error', 'ignored') THEN
    RAISE EXCEPTION 'close a not-found scan as a scan error or ignored' USING ERRCODE = '55000';
  END IF;
  IF v_note IS NULL THEN
    RAISE EXCEPTION 'a note is required to close a not-found scan' USING ERRCODE = '55000';
  END IF;

  UPDATE return_not_found_queue
  SET
    status = p_status,
    resolved_by = p_actor,
    resolved_at = now(),
    resolution_note = v_note
  WHERE id = p_queue_id
    AND status = 'open';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that not-found row is not open' USING ERRCODE = '55000';
  END IF;
END;
$$;

COMMENT ON FUNCTION resolve_return_not_found(bigint, return_not_found_status, text, bigint) IS
  'Closes an open not-found row without a receipt. Linked is only set when a receipt is saved.';
