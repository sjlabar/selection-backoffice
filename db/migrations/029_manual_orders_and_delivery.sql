-- Manual order entry, staff status actions, and delivery while tracking APIs are off.
-- Plain Postgres. No extensions. This migration does not call Shopify or a courier.
--
-- New manual orders take an M- number from next_manual_order_no, which skips any
-- M- number already stored (including imported M-009005 and seed M-9001).
-- Status still changes only by inserting order_status_history.
-- Confirming does not deduct stock. Dispatch still owns the hard stock block.
-- A courier Returned stays mark_courier_returned: the flag is set, the order
-- stays Dispatched, and Returned itself is still the warehouse scan.
-- Marking Delivered writes the delivery date onto the history row so P&L
-- counts the sale on that Asia/Karachi date. A later tracking sync is forward
-- only, so a parcel already Delivered or Returned is left as it is.

CREATE TABLE order_submit_keys (
  submit_key text PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES orders (id),
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT order_submit_keys_key_shape CHECK (
    submit_key ~ '^[A-Za-z0-9_-]{8,80}$'
  )
);

CREATE INDEX order_submit_keys_order_idx ON order_submit_keys (order_id);

COMMENT ON TABLE order_submit_keys IS
  'One key per manual-order form. A second submit with the same key returns the order already saved.';

CREATE FUNCTION require_order_actor(p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor AND is_active) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE FUNCTION next_manual_order_no() RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_n integer;
  v_no text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('manual_order_no')::bigint);
  SELECT coalesce(max((substring(order_no FROM 3))::integer), 0) + 1
    INTO v_n
  FROM orders
  WHERE order_no ~ '^M-[0-9]+$';

  LOOP
    v_no := 'M-' || lpad(v_n::text, 6, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM orders WHERE order_no = v_no);
    v_n := v_n + 1;
  END LOOP;
  RETURN v_no;
END;
$$;

COMMENT ON FUNCTION next_manual_order_no() IS
  'Next M- number. Uses the highest M- serial already stored, then skips any collision. Shopify # numbers are a different shape.';

CREATE FUNCTION sku_cost_on(p_sku_id bigint, p_on date) RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT h.unit_cost
  FROM sku_cost_history AS h
  WHERE h.sku_id = p_sku_id
    AND h.effective_from <= p_on
  ORDER BY h.effective_from DESC
  LIMIT 1;
$$;

CREATE FUNCTION upsert_retail_customer(
  p_phone text,
  p_name text,
  p_city text,
  p_address text
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_phone text;
  v_id bigint;
BEGIN
  v_phone := normalize_pk_phone(p_phone);
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'phone must be a Pakistani mobile, such as 03XXXXXXXXX'
      USING ERRCODE = '55000';
  END IF;

  INSERT INTO customers (phone_norm, name, city, address)
  VALUES (
    v_phone,
    NULLIF(btrim(coalesce(p_name, '')), ''),
    NULLIF(btrim(coalesce(p_city, '')), ''),
    NULLIF(btrim(coalesce(p_address, '')), '')
  )
  ON CONFLICT (phone_norm) DO UPDATE
  SET
    name = COALESCE(NULLIF(btrim(coalesce(EXCLUDED.name, '')), ''), customers.name),
    city = COALESCE(NULLIF(btrim(coalesce(EXCLUDED.city, '')), ''), customers.city),
    address = COALESCE(NULLIF(btrim(coalesce(EXCLUDED.address, '')), ''), customers.address)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION upsert_retail_customer(text, text, text, text) IS
  'Finds the retail customer by Pakistani mobile, or creates one. A blank name, city, or address leaves the stored value.';

CREATE FUNCTION write_manual_order_lines(
  p_order_id bigint,
  p_order_date date,
  p_lines jsonb,
  p_allow_discontinued boolean
) RETURNS numeric
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_line jsonb;
  v_sku_id bigint;
  v_qty integer;
  v_price numeric(12, 2);
  v_discount numeric(12, 2);
  v_status sku_status;
  v_title text;
  v_line_no smallint := 0;
  v_sale numeric(12, 2) := 0;
  v_seen bigint[] := ARRAY[]::bigint[];
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'add at least one SKU line' USING ERRCODE = '55000';
  END IF;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_lines)
  LOOP
    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'each line needs a SKU, a quantity, and a price' USING ERRCODE = '55000';
    END IF;
    BEGIN
      v_sku_id := (v_line ->> 'sku_id')::bigint;
      v_qty := (v_line ->> 'qty')::integer;
      v_price := (v_line ->> 'unit_price')::numeric(12, 2);
      v_discount := coalesce((v_line ->> 'line_discount')::numeric(12, 2), 0);
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      RAISE EXCEPTION 'each line needs a SKU, a quantity, and a price' USING ERRCODE = '55000';
    END;

    IF v_sku_id IS NULL THEN
      RAISE EXCEPTION 'pick a SKU from the list' USING ERRCODE = '55000';
    END IF;
    IF v_sku_id = ANY (v_seen) THEN
      RAISE EXCEPTION 'the same SKU is on two lines' USING ERRCODE = '55000';
    END IF;
    v_seen := v_seen || v_sku_id;

    SELECT s.status, coalesce(p.name, s.sku_code)
      INTO v_status, v_title
    FROM skus AS s
    JOIN products AS p ON p.id = s.product_id
    WHERE s.id = v_sku_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'pick a SKU from the list' USING ERRCODE = '55000';
    END IF;
    IF v_status IS DISTINCT FROM 'active' AND NOT p_allow_discontinued THEN
      RAISE EXCEPTION 'that SKU is discontinued' USING ERRCODE = '55000';
    END IF;
    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'quantity must be above zero' USING ERRCODE = '55000';
    END IF;
    IF v_price IS NULL OR v_price < 0 THEN
      RAISE EXCEPTION 'price must be zero or more' USING ERRCODE = '55000';
    END IF;
    IF v_discount < 0 THEN
      RAISE EXCEPTION 'line discount must be zero or more' USING ERRCODE = '55000';
    END IF;
    IF v_discount > (v_price * v_qty) THEN
      RAISE EXCEPTION 'line discount cannot be more than the line total' USING ERRCODE = '55000';
    END IF;

    v_line_no := v_line_no + 1;
    INSERT INTO order_lines (
      order_id, line_no, sku_id, sku_text_raw, product_title,
      qty, unit_price, line_discount, unit_cost_snapshot
    ) VALUES (
      p_order_id, v_line_no, v_sku_id, NULL, v_title,
      v_qty, v_price, v_discount, sku_cost_on(v_sku_id, p_order_date)
    );
    v_sale := v_sale + (v_price * v_qty) - v_discount;
  END LOOP;

  RETURN v_sale;
END;
$$;

CREATE FUNCTION create_manual_order(
  p_channel order_channel,
  p_phone text,
  p_name text,
  p_city text,
  p_address text,
  p_payment_mode payment_mode,
  p_advance numeric,
  p_discount numeric,
  p_notes text,
  p_external_ref text,
  p_lines jsonb,
  p_confirm boolean,
  p_submit_key text,
  p_actor bigint,
  p_order_date date DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_existing bigint;
  v_customer bigint;
  v_phone text;
  v_order_id bigint;
  v_order_no text;
  v_date date;
  v_sale numeric(12, 2);
  v_discount numeric(12, 2);
  v_advance numeric(12, 2);
  v_ref text;
  v_notes text;
  v_name text;
  v_city text;
  v_address text;
BEGIN
  PERFORM require_order_actor(p_actor);

  IF p_submit_key IS NULL OR p_submit_key !~ '^[A-Za-z0-9_-]{8,80}$' THEN
    RAISE EXCEPTION 'this form is missing its submit key' USING ERRCODE = '55000';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('order_submit:' || p_submit_key)::bigint);
  SELECT order_id INTO v_existing FROM order_submit_keys WHERE submit_key = p_submit_key;
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  IF p_channel IS NULL OR p_channel = 'shopify' THEN
    RAISE EXCEPTION 'pick WhatsApp, Instagram, Facebook, reseller, or manual'
      USING ERRCODE = '55000';
  END IF;
  IF p_payment_mode IS NULL THEN
    RAISE EXCEPTION 'pick COD or bank prepaid' USING ERRCODE = '55000';
  END IF;

  v_phone := normalize_pk_phone(p_phone);
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'phone must be a Pakistani mobile, such as 03XXXXXXXXX'
      USING ERRCODE = '55000';
  END IF;

  v_name := NULLIF(btrim(coalesce(p_name, '')), '');
  v_city := NULLIF(btrim(coalesce(p_city, '')), '');
  v_address := NULLIF(btrim(coalesce(p_address, '')), '');
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'customer name is required' USING ERRCODE = '55000';
  END IF;
  IF v_city IS NULL THEN
    RAISE EXCEPTION 'city is required' USING ERRCODE = '55000';
  END IF;
  IF v_address IS NULL THEN
    RAISE EXCEPTION 'address is required' USING ERRCODE = '55000';
  END IF;

  v_ref := NULLIF(btrim(coalesce(p_external_ref, '')), '');
  IF v_ref IS NOT NULL AND EXISTS (
    SELECT 1 FROM orders
    WHERE channel = p_channel AND external_ref = v_ref AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'yeh order pehle enter ho chuka hai' USING ERRCODE = '55000';
  END IF;

  v_discount := coalesce(p_discount, 0);
  v_advance := coalesce(p_advance, 0);
  IF v_discount < 0 OR v_advance < 0 THEN
    RAISE EXCEPTION 'discount and advance must be zero or more' USING ERRCODE = '55000';
  END IF;

  v_date := coalesce(p_order_date, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Karachi')::date);
  v_notes := NULLIF(btrim(coalesce(p_notes, '')), '');
  v_customer := upsert_retail_customer(v_phone, v_name, v_city, v_address);
  v_order_no := next_manual_order_no();

  INSERT INTO orders (
    order_no, channel, external_ref, customer_id,
    ship_name, ship_phone, ship_city, ship_address,
    order_date, status, sale_amount, discount_amount, advance_received,
    payment_mode, payment_status, notes, created_by
  ) VALUES (
    v_order_no, p_channel, v_ref, v_customer,
    v_name, v_phone, v_city, v_address,
    v_date, 'placed', 0, v_discount, 0,
    p_payment_mode, 'pending', v_notes, p_actor
  )
  RETURNING id INTO v_order_id;

  v_sale := write_manual_order_lines(v_order_id, v_date, p_lines, false);
  v_sale := v_sale - v_discount;
  IF v_sale < 0 THEN
    RAISE EXCEPTION 'discount cannot be more than the sale' USING ERRCODE = '55000';
  END IF;
  IF v_advance > v_sale THEN
    RAISE EXCEPTION 'advance cannot be more than the sale' USING ERRCODE = '55000';
  END IF;

  UPDATE orders
  SET sale_amount = v_sale, advance_received = v_advance
  WHERE id = v_order_id;

  INSERT INTO order_status_history (
    order_id, from_status, to_status, change_source, source_detail, changed_by
  ) VALUES (
    v_order_id, NULL, 'placed', 'user', 'manual order entered', p_actor
  );

  IF p_confirm THEN
    INSERT INTO order_status_history (
      order_id, from_status, to_status, change_source, source_detail, changed_by
    ) VALUES (
      v_order_id, 'placed', 'confirmed', 'user', 'saved and confirmed', p_actor
    );
  END IF;

  BEGIN
    INSERT INTO order_submit_keys (submit_key, order_id, created_by)
    VALUES (p_submit_key, v_order_id, p_actor);
  EXCEPTION WHEN unique_violation THEN
    SELECT order_id INTO v_existing FROM order_submit_keys WHERE submit_key = p_submit_key;
    IF v_existing IS NOT NULL AND v_existing IS DISTINCT FROM v_order_id THEN
      RAISE EXCEPTION 'this form was already saved' USING ERRCODE = '55000';
    END IF;
  END;

  INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
  VALUES (
    'orders',
    v_order_id,
    'insert',
    jsonb_build_object('order_no', v_order_no, 'channel', p_channel, 'confirmed', p_confirm),
    'manual order entered',
    p_actor
  );

  RETURN v_order_id;
END;
$$;

COMMENT ON FUNCTION create_manual_order(order_channel, text, text, text, text, payment_mode, numeric, numeric, text, text, jsonb, boolean, text, bigint, date) IS
  'Saves a WhatsApp, Instagram, Facebook, reseller, or manual order. Reuses the customer phone. The same submit key returns the first order. Confirming does not deduct stock.';

CREATE FUNCTION confirm_order(p_order_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status order_status;
  v_deleted timestamptz;
BEGIN
  PERFORM require_order_actor(p_actor);
  SELECT status, deleted_at INTO v_status, v_deleted
  FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'order was not found' USING ERRCODE = '55000';
  END IF;
  IF v_status IS DISTINCT FROM 'placed' THEN
    RAISE EXCEPTION 'only a Placed order can be confirmed' USING ERRCODE = '55000';
  END IF;

  INSERT INTO order_status_history (
    order_id, from_status, to_status, change_source, source_detail, changed_by
  ) VALUES (
    p_order_id, 'placed', 'confirmed', 'user', 'confirmed', p_actor
  );
END;
$$;

COMMENT ON FUNCTION confirm_order(bigint, bigint) IS
  'Moves Placed to Confirmed. Booking requires Confirmed. Stock is not deducted here.';

CREATE FUNCTION cancel_order(p_order_id bigint, p_reason text, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status order_status;
  v_deleted timestamptz;
  v_reason text;
BEGIN
  PERFORM require_order_actor(p_actor);
  v_reason := NULLIF(btrim(coalesce(p_reason, '')), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'a cancel reason is required' USING ERRCODE = '55000';
  END IF;

  SELECT status, deleted_at INTO v_status, v_deleted
  FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'order was not found' USING ERRCODE = '55000';
  END IF;
  IF v_status NOT IN ('placed', 'confirmed') THEN
    RAISE EXCEPTION 'an order can be cancelled only before dispatch' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM shipment_orders WHERE order_id = p_order_id AND is_active
  ) THEN
    RAISE EXCEPTION 'this order is already booked. Cancel the booking on Dispatch first'
      USING ERRCODE = '55000';
  END IF;

  INSERT INTO order_status_history (
    order_id, from_status, to_status, change_source, source_detail, changed_by
  ) VALUES (
    p_order_id, v_status, 'cancelled', 'user', v_reason, p_actor
  );

  UPDATE orders SET cancel_pending = false WHERE id = p_order_id AND cancel_pending;
END;
$$;

COMMENT ON FUNCTION cancel_order(bigint, text, bigint) IS
  'Cancels a Placed or Confirmed order that is not booked. Does not call Shopify. Staff cancel the Shopify order there as well.';

CREATE FUNCTION set_order_cancel_pending(
  p_order_id bigint,
  p_pending boolean,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status order_status;
  v_deleted timestamptz;
  v_current boolean;
BEGIN
  PERFORM require_order_actor(p_actor);
  IF p_pending IS NULL THEN
    RAISE EXCEPTION 'cancel pending is on or off' USING ERRCODE = '55000';
  END IF;

  SELECT status, deleted_at, cancel_pending
    INTO v_status, v_deleted, v_current
  FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'order was not found' USING ERRCODE = '55000';
  END IF;
  IF v_status IN ('cancelled', 'returned', 'delivered') THEN
    RAISE EXCEPTION 'cancel pending applies while the order is still open'
      USING ERRCODE = '55000';
  END IF;
  IF v_current IS NOT DISTINCT FROM p_pending THEN
    RETURN;
  END IF;

  UPDATE orders SET cancel_pending = p_pending WHERE id = p_order_id;

  INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, reason, changed_by)
  VALUES (
    'orders',
    p_order_id,
    'update',
    jsonb_build_object('cancel_pending', v_current),
    jsonb_build_object('cancel_pending', p_pending),
    CASE WHEN p_pending THEN 'cancel pending set' ELSE 'cancel pending cleared' END,
    p_actor
  );
END;
$$;

COMMENT ON FUNCTION set_order_cancel_pending(bigint, boolean, bigint) IS
  'Sets or clears the Cancel pending flag. Does not change order status.';

CREATE FUNCTION correct_manual_order(
  p_order_id bigint,
  p_phone text,
  p_name text,
  p_city text,
  p_address text,
  p_payment_mode payment_mode,
  p_advance numeric,
  p_discount numeric,
  p_notes text,
  p_external_ref text,
  p_lines jsonb,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_channel order_channel;
  v_status order_status;
  v_deleted timestamptz;
  v_date date;
  v_exchange exchange_reason;
  v_phone text;
  v_name text;
  v_city text;
  v_address text;
  v_ref text;
  v_notes text;
  v_discount numeric(12, 2);
  v_advance numeric(12, 2);
  v_sale numeric(12, 2);
  v_customer bigint;
  v_next_line smallint;
BEGIN
  PERFORM require_order_actor(p_actor);

  SELECT channel, status, deleted_at, order_date, exchange_reason
    INTO v_channel, v_status, v_deleted, v_date, v_exchange
  FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'order was not found' USING ERRCODE = '55000';
  END IF;
  IF v_channel = 'shopify' THEN
    RAISE EXCEPTION 'Shopify order fields stay read-only' USING ERRCODE = '55000';
  END IF;
  IF v_exchange IS NOT NULL THEN
    RAISE EXCEPTION 'an exchange order is corrected on the Exchange screen' USING ERRCODE = '55000';
  END IF;
  IF v_status NOT IN ('placed', 'confirmed') THEN
    RAISE EXCEPTION 'a manual order can be corrected only before it is booked and dispatched'
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM shipment_orders WHERE order_id = p_order_id AND is_active
  ) THEN
    RAISE EXCEPTION 'this order is already booked. Correct it before booking'
      USING ERRCODE = '55000';
  END IF;

  v_phone := normalize_pk_phone(p_phone);
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'phone must be a Pakistani mobile, such as 03XXXXXXXXX'
      USING ERRCODE = '55000';
  END IF;
  v_name := NULLIF(btrim(coalesce(p_name, '')), '');
  v_city := NULLIF(btrim(coalesce(p_city, '')), '');
  v_address := NULLIF(btrim(coalesce(p_address, '')), '');
  IF v_name IS NULL OR v_city IS NULL OR v_address IS NULL THEN
    RAISE EXCEPTION 'name, city, and address are required' USING ERRCODE = '55000';
  END IF;
  IF p_payment_mode IS NULL THEN
    RAISE EXCEPTION 'pick COD or bank prepaid' USING ERRCODE = '55000';
  END IF;

  v_ref := NULLIF(btrim(coalesce(p_external_ref, '')), '');
  IF v_ref IS NOT NULL AND EXISTS (
    SELECT 1 FROM orders
    WHERE channel = v_channel
      AND external_ref = v_ref
      AND deleted_at IS NULL
      AND id IS DISTINCT FROM p_order_id
  ) THEN
    RAISE EXCEPTION 'yeh order pehle enter ho chuka hai' USING ERRCODE = '55000';
  END IF;

  v_discount := coalesce(p_discount, 0);
  v_advance := coalesce(p_advance, 0);
  IF v_discount < 0 OR v_advance < 0 THEN
    RAISE EXCEPTION 'discount and advance must be zero or more' USING ERRCODE = '55000';
  END IF;

  v_customer := upsert_retail_customer(v_phone, v_name, v_city, v_address);
  v_notes := NULLIF(btrim(coalesce(p_notes, '')), '');

  SELECT coalesce(max(line_no), 0) INTO v_next_line
  FROM order_lines WHERE order_id = p_order_id;

  UPDATE order_lines
  SET removed_at = now()
  WHERE order_id = p_order_id
    AND removed_at IS NULL;

  -- write_manual_order_lines starts at line_no 1. Shift by inserting after the
  -- removed rows: bump is done inside a local rewrite that continues numbering.
  v_sale := write_manual_order_lines_from(p_order_id, v_date, p_lines, v_next_line);
  v_sale := v_sale - v_discount;
  IF v_sale < 0 THEN
    RAISE EXCEPTION 'discount cannot be more than the sale' USING ERRCODE = '55000';
  END IF;
  IF v_advance > v_sale THEN
    RAISE EXCEPTION 'advance cannot be more than the sale' USING ERRCODE = '55000';
  END IF;

  UPDATE orders SET
    customer_id = v_customer,
    ship_name = v_name,
    ship_phone = v_phone,
    ship_city = v_city,
    ship_address = v_address,
    sale_amount = v_sale,
    discount_amount = v_discount,
    advance_received = v_advance,
    payment_mode = p_payment_mode,
    external_ref = v_ref,
    notes = v_notes
  WHERE id = p_order_id;

  INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
  VALUES (
    'orders',
    p_order_id,
    'update',
    jsonb_build_object('sale_amount', v_sale, 'phone', v_phone),
    'manual order corrected before booking',
    p_actor
  );
END;
$$;

-- Continues line numbers after a correction so UNIQUE (order_id, line_no) holds.
CREATE FUNCTION write_manual_order_lines_from(
  p_order_id bigint,
  p_order_date date,
  p_lines jsonb,
  p_after smallint
) RETURNS numeric
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_line jsonb;
  v_sku_id bigint;
  v_qty integer;
  v_price numeric(12, 2);
  v_discount numeric(12, 2);
  v_status sku_status;
  v_title text;
  v_line_no smallint := p_after;
  v_sale numeric(12, 2) := 0;
  v_seen bigint[] := ARRAY[]::bigint[];
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'add at least one SKU line' USING ERRCODE = '55000';
  END IF;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_lines)
  LOOP
    BEGIN
      v_sku_id := (v_line ->> 'sku_id')::bigint;
      v_qty := (v_line ->> 'qty')::integer;
      v_price := (v_line ->> 'unit_price')::numeric(12, 2);
      v_discount := coalesce((v_line ->> 'line_discount')::numeric(12, 2), 0);
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      RAISE EXCEPTION 'each line needs a SKU, a quantity, and a price' USING ERRCODE = '55000';
    END;

    IF v_sku_id IS NULL THEN
      RAISE EXCEPTION 'pick a SKU from the list' USING ERRCODE = '55000';
    END IF;
    IF v_sku_id = ANY (v_seen) THEN
      RAISE EXCEPTION 'the same SKU is on two lines' USING ERRCODE = '55000';
    END IF;
    v_seen := v_seen || v_sku_id;

    SELECT s.status, coalesce(p.name, s.sku_code)
      INTO v_status, v_title
    FROM skus AS s
    JOIN products AS p ON p.id = s.product_id
    WHERE s.id = v_sku_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'pick a SKU from the list' USING ERRCODE = '55000';
    END IF;
    -- A correction may keep a SKU that was already on the order, even if it is
    -- now discontinued. A newly added line still has to be active.
    IF v_status IS DISTINCT FROM 'active' AND NOT EXISTS (
      SELECT 1 FROM order_lines
      WHERE order_id = p_order_id AND sku_id = v_sku_id
    ) THEN
      RAISE EXCEPTION 'that SKU is discontinued' USING ERRCODE = '55000';
    END IF;
    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'quantity must be above zero' USING ERRCODE = '55000';
    END IF;
    IF v_price IS NULL OR v_price < 0 OR v_discount < 0 THEN
      RAISE EXCEPTION 'price and discount must be zero or more' USING ERRCODE = '55000';
    END IF;
    IF v_discount > (v_price * v_qty) THEN
      RAISE EXCEPTION 'line discount cannot be more than the line total' USING ERRCODE = '55000';
    END IF;

    v_line_no := v_line_no + 1;
    INSERT INTO order_lines (
      order_id, line_no, sku_id, product_title, qty, unit_price, line_discount, unit_cost_snapshot
    ) VALUES (
      p_order_id, v_line_no, v_sku_id, v_title, v_qty, v_price, v_discount,
      sku_cost_on(v_sku_id, p_order_date)
    );
    v_sale := v_sale + (v_price * v_qty) - v_discount;
  END LOOP;

  RETURN v_sale;
END;
$$;

COMMENT ON FUNCTION correct_manual_order(bigint, text, text, text, text, payment_mode, numeric, numeric, text, text, jsonb, bigint) IS
  'Corrects a manual order that is still Placed or Confirmed and not booked. Shopify orders are rejected.';

CREATE FUNCTION mark_parcel_delivered(
  p_shipment_id bigint,
  p_delivered_on date,
  p_actor bigint
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status shipment_status;
  v_method delivery_method;
  v_at timestamptz;
  v_today date;
  v_order record;
  v_moved boolean := false;
BEGIN
  PERFORM require_order_actor(p_actor);
  IF p_delivered_on IS NULL THEN
    RAISE EXCEPTION 'a delivery date is required' USING ERRCODE = '55000';
  END IF;

  v_today := (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Karachi')::date;
  IF p_delivered_on > v_today THEN
    RAISE EXCEPTION 'the delivery date cannot be in the future' USING ERRCODE = '55000';
  END IF;

  SELECT status, delivery_method
    INTO v_status, v_method
  FROM shipments
  WHERE id = p_shipment_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment % does not exist', p_shipment_id USING ERRCODE = '55000';
  END IF;
  IF v_method IS DISTINCT FROM 'courier' THEN
    RAISE EXCEPTION 'manual delivery is for a courier parcel' USING ERRCODE = '55000';
  END IF;
  IF v_status = 'delivered' THEN
    RETURN 'unchanged';
  END IF;
  IF v_status NOT IN ('picked_up', 'in_transit', 'out_for_delivery') THEN
    RAISE EXCEPTION 'mark delivered after the parcel is dispatched' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id
    WHERE so.shipment_id = p_shipment_id
      AND so.is_active
      AND (o.deleted_at IS NOT NULL OR o.status IS DISTINCT FROM 'dispatched')
  ) THEN
    RAISE EXCEPTION 'every order on this parcel must be Dispatched' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM shipment_orders WHERE shipment_id = p_shipment_id AND is_active
  ) THEN
    RAISE EXCEPTION 'this parcel has no active order' USING ERRCODE = '55000';
  END IF;

  IF p_delivered_on = v_today THEN
    v_at := CURRENT_TIMESTAMP;
  ELSE
    v_at := (p_delivered_on::timestamp + time '12:00') AT TIME ZONE 'Asia/Karachi';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id
    WHERE so.shipment_id = p_shipment_id
      AND so.is_active
      AND o.order_date > p_delivered_on
  ) THEN
    RAISE EXCEPTION 'the delivery date cannot be before the order date' USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('selection.shipment_status_write', '1', true);
  BEGIN
    UPDATE shipments
    SET status = 'delivered', delivered_at = v_at
    WHERE id = p_shipment_id;
    PERFORM set_config('selection.shipment_status_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.shipment_status_write', '', true);
    RAISE;
  END;

  INSERT INTO shipment_tracking_events (
    shipment_id, event_at, courier_status_raw, mapped_status, source, event_key, recorded_by
  ) VALUES (
    p_shipment_id,
    v_at,
    'DELIVERED (manual)',
    'delivered',
    'manual',
    'manual-delivered:' || p_shipment_id::text,
    p_actor
  )
  ON CONFLICT (shipment_id, event_key) DO NOTHING;

  FOR v_order IN
    SELECT o.id
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id
    WHERE so.shipment_id = p_shipment_id
      AND so.is_active
      AND o.status = 'dispatched'
  LOOP
    INSERT INTO order_status_history (
      order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at
    ) VALUES (
      v_order.id,
      'dispatched',
      'delivered',
      'user',
      'manual delivery ' || p_delivered_on::text,
      p_actor,
      v_at
    );
    v_moved := true;
  END LOOP;

  IF NOT v_moved THEN
    RAISE EXCEPTION 'every order on this parcel must be Dispatched' USING ERRCODE = '55000';
  END IF;

  RETURN 'applied';
END;
$$;

COMMENT ON FUNCTION mark_parcel_delivered(bigint, date, bigint) IS
  'Marks a dispatched courier parcel Delivered with a delivery date. Order status goes through order_status_history. Payment status is not changed. A second call is unchanged.';

CREATE FUNCTION mark_parcel_courier_returned(
  p_shipment_id bigint,
  p_actor bigint,
  p_at timestamptz DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status shipment_status;
  v_method delivery_method;
BEGIN
  PERFORM require_order_actor(p_actor);
  SELECT status, delivery_method
    INTO v_status, v_method
  FROM shipments
  WHERE id = p_shipment_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment % does not exist', p_shipment_id USING ERRCODE = '55000';
  END IF;
  IF v_method IS DISTINCT FROM 'courier' THEN
    RAISE EXCEPTION 'courier returned is for a courier parcel' USING ERRCODE = '55000';
  END IF;
  IF v_status = 'returned' THEN
    RETURN 'unchanged';
  END IF;

  PERFORM mark_courier_returned(p_shipment_id, p_at, p_actor);

  INSERT INTO shipment_tracking_events (
    shipment_id, event_at, courier_status_raw, mapped_status, source, event_key, recorded_by
  ) VALUES (
    p_shipment_id,
    coalesce(p_at, now()),
    'RETURNED (manual)',
    'returned',
    'manual',
    'manual-returned:' || p_shipment_id::text,
    p_actor
  )
  ON CONFLICT (shipment_id, event_key) DO NOTHING;

  RETURN 'applied';
END;
$$;

COMMENT ON FUNCTION mark_parcel_courier_returned(bigint, bigint, timestamptz) IS
  'Uses mark_courier_returned. Sets the courier-returned flag and shipment returned. Does not set order status Returned.';
