-- History import for shipments and returns scans (10, Part A.3–A.4).
-- Plain Postgres. No extensions. The importer reads a local CSV or XLSX export.
-- It does not connect to Google Sheets, Shopify, or a courier portal.
--
-- import_history_shipment writes the parcel already in its historical status,
-- with booking_source import. It does not call hand_over_loadsheet or
-- hand_over_hand_delivery, and it posts no stock movement.
-- import_history_return writes the scan, and a receipt when the CN matches.
-- Receipt lines stay condition_pending, so no return_receipt movement is posted.
-- Courier-returned parcels that are not in the scan file are not given receipts.
--
-- shipment_cn_review gains missing_cn for a dispatched order with a blank CN.
-- Duplicate CNs, unknown couriers, and a CN with no courier still go through
-- flag_cn_for_review. Couriers are not created from sheet text.

ALTER TABLE shipments
  ADD COLUMN courier_status_raw text;

COMMENT ON COLUMN shipments.courier_status_raw IS
  'Tracking wording from the sheet, kept as written. History import stores it here and does not open a live tracking inbox.';

ALTER TABLE shipment_cn_review
  DROP CONSTRAINT shipment_cn_review_reason;

ALTER TABLE shipment_cn_review
  ADD CONSTRAINT shipment_cn_review_reason CHECK (
    reason IN ('duplicate_cn', 'unknown_courier', 'cn_without_courier', 'missing_cn')
  );

CREATE OR REPLACE FUNCTION flag_cn_for_review(
  p_courier_code text,
  p_cn_raw text,
  p_order_ref text,
  p_reason text,
  p_notes text
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_courier_id bigint;
  v_cn text;
  v_reason text;
  v_id bigint;
BEGIN
  IF p_reason NOT IN ('duplicate_cn', 'unknown_courier', 'cn_without_courier', 'missing_cn') THEN
    RAISE EXCEPTION 'review reason must be duplicate_cn, unknown_courier, cn_without_courier, or missing_cn'
      USING ERRCODE = '55000';
  END IF;

  v_cn := normalize_cn(p_cn_raw);
  v_reason := p_reason;
  IF p_courier_code IS NOT NULL AND btrim(p_courier_code) <> '' THEN
    SELECT id INTO v_courier_id FROM couriers WHERE code = lower(btrim(p_courier_code));
  END IF;
  IF v_courier_id IS NULL AND v_reason = 'duplicate_cn' THEN
    v_reason := 'unknown_courier';
  END IF;
  -- missing_cn is a dispatched order with no CN. Do not rewrite it as cn_without_courier.
  IF v_reason <> 'missing_cn' AND v_courier_id IS NULL AND v_cn IS NULL THEN
    v_reason := 'cn_without_courier';
  END IF;

  INSERT INTO shipment_cn_review (courier_id, cn, cn_raw, order_ref, reason, source, notes)
  VALUES (
    v_courier_id,
    v_cn,
    NULLIF(btrim(coalesce(p_cn_raw, '')), ''),
    NULLIF(btrim(coalesce(p_order_ref, '')), ''),
    v_reason,
    'import',
    NULLIF(btrim(coalesce(p_notes, '')), '')
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION flag_cn_for_review(text, text, text, text, text) IS
  'Park a sheet CN on the review list. Does not insert shipments or couriers.';

-- A history import may link a parcel to an order that is already past Confirmed.
-- Live booking still requires Confirmed.
CREATE OR REPLACE FUNCTION shipment_orders_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  pending boolean;
  mode payment_mode;
  current_status order_status;
  deleted_at timestamptz;
BEGIN
  IF NOT NEW.is_active THEN
    RETURN NEW;
  END IF;

  SELECT o.payment_mode, o.status, o.deleted_at
    INTO mode, current_status, deleted_at
  FROM orders AS o
  WHERE o.id = NEW.order_id
  FOR SHARE;

  SELECT s.cn_pending INTO pending FROM shipments AS s WHERE s.id = NEW.shipment_id;

  IF pending AND mode IS DISTINCT FROM 'bank_prepaid' THEN
    RAISE EXCEPTION 'CN baad mein is only for prepaid orders'
      USING ERRCODE = '55000';
  END IF;
  IF deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted order cannot be booked'
      USING ERRCODE = '55000';
  END IF;
  IF current_status IS DISTINCT FROM 'confirmed'
     AND current_setting('selection.history_import', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'only a confirmed order can be booked'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

-- Sheet condition is unknown. The line records the expected pieces and posts nothing
-- until a person sets sellable, damaged, and missing.
ALTER TABLE return_receipt_lines
  ADD COLUMN condition_pending boolean NOT NULL DEFAULT false;

ALTER TABLE return_receipt_lines
  DROP CONSTRAINT return_receipt_lines_balance;

ALTER TABLE return_receipt_lines
  ADD CONSTRAINT return_receipt_lines_balance CHECK (
    (
      condition_pending
      AND qty_sellable = 0
      AND qty_damaged = 0
      AND qty_missing = 0
    )
    OR (
      NOT condition_pending
      AND qty_sellable + qty_damaged + qty_missing = qty_expected
    )
  );

COMMENT ON COLUMN return_receipt_lines.condition_pending IS
  'True when the sheet had no sellable or damaged count. Those lines post no stock.';

CREATE OR REPLACE FUNCTION return_receipt_lines_guard() RETURNS trigger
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
    OR NEW.condition_pending IS DISTINCT FROM OLD.condition_pending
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

CREATE FUNCTION import_history_shipment(
  p_order_id bigint,
  p_delivery_method delivery_method,
  p_courier_id bigint,
  p_courier_account_id bigint,
  p_cn_raw text,
  p_courier_status_raw text,
  p_status shipment_status,
  p_cn_pending boolean,
  p_hand_note text,
  p_actor bigint,
  p_booked_at timestamptz,
  p_destination_city text
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_cn text;
  v_at timestamptz;
  v_cod numeric(12, 2);
  v_city text;
  v_pieces smallint;
  v_active boolean;
  v_mode payment_mode;
  v_deleted timestamptz;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'a history shipment needs an imported order' USING ERRCODE = '55000';
  END IF;

  SELECT o.cod_amount, o.ship_city, o.payment_mode, o.deleted_at
    INTO v_cod, v_city, v_mode, v_deleted
  FROM orders AS o
  WHERE o.id = p_order_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order % does not exist', p_order_id USING ERRCODE = '55000';
  END IF;
  IF v_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted order cannot be booked' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM shipment_orders WHERE order_id = p_order_id AND is_active
  ) THEN
    RAISE EXCEPTION 'an order already has an active shipment' USING ERRCODE = '55000';
  END IF;

  v_cn := normalize_cn(p_cn_raw);
  v_at := coalesce(p_booked_at, now());
  v_active := p_status IS DISTINCT FROM 'cancelled';

  IF coalesce(p_cn_pending, false) AND v_mode IS DISTINCT FROM 'bank_prepaid' THEN
    RAISE EXCEPTION 'CN baad mein is only for prepaid orders' USING ERRCODE = '55000';
  END IF;

  SELECT GREATEST(
    1,
    LEAST(
      32767,
      coalesce((
        SELECT sum(qty)::integer
        FROM order_lines
        WHERE order_id = p_order_id AND removed_at IS NULL
      ), 1)
    )
  )::smallint
    INTO v_pieces;

  PERFORM set_config('selection.history_import', '1', true);
  PERFORM set_config('selection.shipment_status_write', '1', true);
  BEGIN
    INSERT INTO shipments (
      delivery_method,
      courier_id,
      courier_account_id,
      cn,
      cn_raw,
      courier_status_raw,
      status,
      booking_source,
      booked_at,
      picked_up_at,
      delivered_at,
      returned_at,
      cancelled_at,
      pieces,
      cod_amount,
      destination_city,
      hand_delivered_note,
      cn_pending,
      created_by
    ) VALUES (
      p_delivery_method,
      CASE WHEN p_delivery_method = 'hand_delivered' THEN NULL ELSE p_courier_id END,
      CASE WHEN p_delivery_method = 'hand_delivered' THEN NULL ELSE p_courier_account_id END,
      CASE WHEN p_delivery_method = 'hand_delivered' OR coalesce(p_cn_pending, false) THEN NULL ELSE v_cn END,
      CASE
        WHEN p_delivery_method = 'hand_delivered' OR v_cn IS NULL THEN NULL
        ELSE btrim(p_cn_raw)
      END,
      NULLIF(btrim(coalesce(p_courier_status_raw, '')), ''),
      p_status,
      'import',
      v_at,
      CASE
        WHEN p_status IN ('picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'returned') THEN v_at
        ELSE NULL
      END,
      CASE WHEN p_status = 'delivered' THEN v_at ELSE NULL END,
      CASE WHEN p_status = 'returned' THEN v_at ELSE NULL END,
      CASE WHEN p_status = 'cancelled' THEN v_at ELSE NULL END,
      v_pieces,
      coalesce(v_cod, 0),
      coalesce(NULLIF(btrim(coalesce(p_destination_city, '')), ''), v_city),
      CASE
        WHEN p_delivery_method = 'hand_delivered' THEN NULLIF(btrim(coalesce(p_hand_note, '')), '')
        ELSE NULL
      END,
      CASE
        WHEN p_delivery_method = 'courier' THEN coalesce(p_cn_pending, false)
        ELSE false
      END,
      p_actor
    )
    RETURNING id INTO v_id;

    INSERT INTO shipment_orders (
      shipment_id, order_id, is_active, linked_by, unlinked_at, unlink_reason
    ) VALUES (
      v_id,
      p_order_id,
      v_active,
      p_actor,
      CASE WHEN v_active THEN NULL ELSE v_at END,
      CASE WHEN v_active THEN NULL ELSE 'history import: cancelled booking' END
    );

    IF p_status = 'returned' THEN
      UPDATE orders
      SET courier_returned_at = v_at
      WHERE id = p_order_id
        AND courier_returned_at IS NULL;
    END IF;

    PERFORM set_config('selection.history_import', '', true);
    PERFORM set_config('selection.shipment_status_write', '', true);
  EXCEPTION
    WHEN unique_violation THEN
      PERFORM set_config('selection.history_import', '', true);
      PERFORM set_config('selection.shipment_status_write', '', true);
      RAISE EXCEPTION 'duplicate CN for this courier' USING ERRCODE = '55000';
    WHEN OTHERS THEN
      PERFORM set_config('selection.history_import', '', true);
      PERFORM set_config('selection.shipment_status_write', '', true);
      RAISE;
  END;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION import_history_shipment(
  bigint, delivery_method, bigint, bigint, text, text, shipment_status, boolean, text, bigint, timestamptz, text
) IS
  'Writes one historical parcel and its order link. Sets the status directly. Does not hand over a loadsheet and does not post stock.';

CREATE FUNCTION import_history_return(
  p_batch_no text,
  p_raw_scan text,
  p_courier_id bigint,
  p_shipment_id bigint,
  p_result return_scan_result,
  p_queue_reason return_not_found_reason,
  p_actor bigint,
  p_scanned_at timestamptz,
  p_batch_notes text,
  p_reason_note text
) RETURNS TABLE (
  scan_id bigint,
  receipt_id bigint,
  queue_id bigint,
  status_moved boolean
)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_batch bigint;
  v_scan bigint;
  v_receipt bigint;
  v_queue bigint;
  v_cn text;
  v_at timestamptz;
  v_no text;
  v_conflict boolean := false;
  v_ship_status shipment_status;
  v_ship_returned timestamptz;
  v_ship_cn text;
  v_moved integer := 0;
  v_note text;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_batch_no IS NULL OR btrim(p_batch_no) = '' THEN
    RAISE EXCEPTION 'a returns batch number is required' USING ERRCODE = '55000';
  END IF;
  IF p_raw_scan IS NULL OR btrim(p_raw_scan) = '' THEN
    RAISE EXCEPTION 'a scan is required' USING ERRCODE = '55000';
  END IF;

  v_cn := normalize_return_cn(p_raw_scan);
  IF v_cn IS NULL THEN
    RAISE EXCEPTION 'a scan is required' USING ERRCODE = '55000';
  END IF;
  v_at := coalesce(p_scanned_at, now());
  v_note := nullif(btrim(coalesce(p_reason_note, '')), '');

  SELECT id INTO v_batch FROM return_batches WHERE batch_no = btrim(p_batch_no);
  IF v_batch IS NULL THEN
    INSERT INTO return_batches (batch_no, courier_id, opened_by, opened_at, notes)
    VALUES (
      btrim(p_batch_no),
      p_courier_id,
      p_actor,
      v_at,
      nullif(btrim(coalesce(p_batch_notes, '')), '')
    )
    RETURNING id INTO v_batch;
  END IF;

  IF p_result = 'matched' THEN
    IF p_shipment_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM shipments AS s WHERE s.id = p_shipment_id AND s.cn = v_cn
    ) THEN
      RAISE EXCEPTION 'a matched scan needs the shipment for this CN' USING ERRCODE = '55000';
    END IF;

    SELECT id INTO v_receipt
    FROM return_receipts
    WHERE shipment_id = p_shipment_id AND status = 'received';

    IF v_receipt IS NOT NULL THEN
      INSERT INTO return_scans (
        batch_id, raw_scan, cn_norm, courier_id, result, shipment_id, receipt_id, scanned_by, scanned_at
      ) VALUES (
        v_batch, p_raw_scan, v_cn, p_courier_id, 'duplicate', p_shipment_id, v_receipt, p_actor, v_at
      )
      RETURNING id INTO v_scan;
      RETURN QUERY SELECT v_scan, v_receipt, NULL::bigint, false;
      RETURN;
    END IF;

    SELECT s.status, s.returned_at, s.cn
      INTO v_ship_status, v_ship_returned, v_ship_cn
    FROM shipments AS s
    WHERE s.id = p_shipment_id
    FOR UPDATE;

    v_conflict := EXISTS (
      SELECT 1
      FROM shipment_orders AS so
      JOIN orders AS o ON o.id = so.order_id
      WHERE so.shipment_id = p_shipment_id
        AND so.is_active
        AND o.status = 'delivered'
    );

    v_no := next_return_receipt_no((v_at AT TIME ZONE 'Asia/Karachi')::date);

    INSERT INTO return_receipts (
      receipt_no,
      batch_id,
      shipment_id,
      return_kind,
      return_reason,
      reason_note,
      received_at,
      received_by,
      courier_returned_at,
      status_conflict,
      status_conflict_note
    ) VALUES (
      v_no,
      v_batch,
      p_shipment_id,
      'courier_rto',
      'unknown',
      coalesce(v_note, 'Condition was not on the sheet. History import posted no stock.'),
      v_at,
      p_actor,
      (
        SELECT coalesce(v_ship_returned, min(o.courier_returned_at))
        FROM shipment_orders AS so
        JOIN orders AS o ON o.id = so.order_id
        WHERE so.shipment_id = p_shipment_id AND so.is_active
      ),
      v_conflict,
      CASE WHEN v_conflict THEN 'Parcel received while the order is Delivered.' ELSE NULL END
    )
    RETURNING id INTO v_receipt;

    INSERT INTO return_receipt_lines (
      receipt_id,
      order_line_id,
      sku_id,
      sku_text_raw,
      qty_expected,
      qty_sellable,
      qty_damaged,
      qty_missing,
      condition_note,
      condition_pending
    )
    SELECT
      v_receipt,
      ol.id,
      ol.sku_id,
      CASE WHEN ol.sku_id IS NULL THEN ol.sku_text_raw ELSE NULL END,
      ol.qty,
      0,
      0,
      0,
      'Condition was not on the sheet. History import posted no stock.',
      true
    FROM shipment_orders AS so
    JOIN order_lines AS ol ON ol.order_id = so.order_id AND ol.removed_at IS NULL
    WHERE so.shipment_id = p_shipment_id
      AND so.is_active;

    IF v_ship_status IN ('picked_up', 'in_transit', 'out_for_delivery') THEN
      PERFORM set_config('selection.shipment_status_write', '1', true);
      BEGIN
        UPDATE shipments
        SET status = 'returned',
            returned_at = coalesce(returned_at, v_at)
        WHERE id = p_shipment_id;
        PERFORM set_config('selection.shipment_status_write', '', true);
      EXCEPTION WHEN OTHERS THEN
        PERFORM set_config('selection.shipment_status_write', '', true);
        RAISE;
      END;
    END IF;

    IF NOT v_conflict THEN
      -- The order import's opening history is stamped at import time, which can
      -- be later than the scan. The new row has to sort last or the status
      -- check fails. received_at on the receipt keeps the scan time.
      INSERT INTO order_status_history (
        order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at
      )
      SELECT
        o.id,
        o.status,
        'returned'::order_status,
        'import',
        v_no,
        p_actor,
        GREATEST(
          v_at,
          coalesce(
            (SELECT max(h.changed_at) FROM order_status_history AS h WHERE h.order_id = o.id),
            v_at
          ) + interval '1 microsecond'
        )
      FROM shipment_orders AS so
      JOIN orders AS o ON o.id = so.order_id
      WHERE so.shipment_id = p_shipment_id
        AND so.is_active
        AND o.status = 'dispatched';
      GET DIAGNOSTICS v_moved = ROW_COUNT;
    END IF;

    INSERT INTO return_scans (
      batch_id, raw_scan, cn_norm, courier_id, result, shipment_id, receipt_id, scanned_by, scanned_at
    ) VALUES (
      v_batch, p_raw_scan, v_cn, p_courier_id, 'matched', p_shipment_id, v_receipt, p_actor, v_at
    )
    RETURNING id INTO v_scan;

    RETURN QUERY SELECT v_scan, v_receipt, NULL::bigint, v_moved > 0;
    RETURN;
  END IF;

  IF p_shipment_id IS NOT NULL THEN
    SELECT id INTO v_receipt
    FROM return_receipts
    WHERE shipment_id = p_shipment_id AND status = 'received';
  END IF;

  INSERT INTO return_scans (
    batch_id, raw_scan, cn_norm, courier_id, result, shipment_id, receipt_id, scanned_by, scanned_at
  ) VALUES (
    v_batch,
    p_raw_scan,
    v_cn,
    p_courier_id,
    p_result,
    p_shipment_id,
    v_receipt,
    p_actor,
    v_at
  )
  RETURNING id INTO v_scan;

  IF p_queue_reason IS NOT NULL THEN
    SELECT id INTO v_queue
    FROM return_not_found_queue
    WHERE cn_norm = v_cn AND status = 'open';
    IF v_queue IS NULL THEN
      BEGIN
        INSERT INTO return_not_found_queue (scan_id, cn_norm, courier_id, reason, first_seen_at)
        VALUES (v_scan, v_cn, p_courier_id, p_queue_reason, v_at)
        RETURNING id INTO v_queue;
      EXCEPTION WHEN unique_violation THEN
        SELECT id INTO v_queue
        FROM return_not_found_queue
        WHERE cn_norm = v_cn AND status = 'open';
      END;
    END IF;
  END IF;

  RETURN QUERY SELECT v_scan, v_receipt, v_queue, false;
END;
$$;

COMMENT ON FUNCTION import_history_return(
  text, text, bigint, bigint, return_scan_result, return_not_found_reason, bigint, timestamptz, text, text
) IS
  'Writes one historical scan. A matched CN gets a receipt whose lines wait for condition and post no stock. An unmatched CN opens the not-found queue.';
