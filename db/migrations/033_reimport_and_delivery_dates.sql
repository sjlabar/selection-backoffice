-- Daily sheet re-import dates, and a one-time fix for history already imported.
-- Plain Postgres. No extensions.
--
-- P&L reads the Asia/Karachi month of order_status_history.changed_at.
-- The first history import stamped that row with the import time, so nearly
-- every imported delivered order landed in the snapshot month. The sheet has
-- no delivery-date column. The best date already in the database is:
--   1. a courier tracking event for that step, when one exists
--   2. else the matched courier statement date
--   3. else shipments.delivered_at / returned_at
--   4. else the order date
--
-- This migration writes that date onto import-only history. An order with any
-- later staff, courier, Shopify, or returns-scan history is left alone.
-- Shipment delivered_at / returned_at move only when a tracking or statement
-- date is present, so an existing Aug–Dec shipment date is kept when that is
-- still the best value.
--
-- Courier ageing and the home delivered-not-paid count read the same date.
--
-- Date repair must not DISABLE TRIGGER. ALTER TABLE takes AccessExclusiveLock
-- on order_status_history until commit. A daily import holds that lock for the
-- whole run, and a Shopify webhook that has already inserted the order then
-- waits to insert history. If the importer is also waiting on that order
-- number, the two sessions deadlock. Repair instead sets
-- selection.import_date_repair and may change only changed_at.

CREATE FUNCTION order_status_history_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND current_setting('selection.import_date_repair', true) = '1'
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.order_id IS NOT DISTINCT FROM OLD.order_id
     AND NEW.from_status IS NOT DISTINCT FROM OLD.from_status
     AND NEW.to_status IS NOT DISTINCT FROM OLD.to_status
     AND NEW.change_source IS NOT DISTINCT FROM OLD.change_source
     AND NEW.source_detail IS NOT DISTINCT FROM OLD.source_detail
     AND NEW.changed_by IS NOT DISTINCT FROM OLD.changed_by
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'order_status_history is append-only'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER order_status_history_append_only ON order_status_history;

CREATE TRIGGER order_status_history_append_only
  BEFORE UPDATE OR DELETE ON order_status_history
  FOR EACH ROW
  EXECUTE FUNCTION order_status_history_append_only();

COMMENT ON FUNCTION order_status_history_append_only() IS
  'History stays append-only. Date repair may change only changed_at, and only while selection.import_date_repair is 1.';

-- Daily re-import writes Dispatched through order_status_history with
-- change_source import. Live handover still requires a loadsheet. History
-- import already records Dispatched on the opening row; a later sheet move
-- is the same history path, not a warehouse handover.
CREATE OR REPLACE FUNCTION order_dispatch_requires_handover() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  ready boolean;
BEGIN
  IF NEW.to_status IS DISTINCT FROM 'dispatched' OR NEW.from_status IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.change_source = 'import' AND current_setting('selection.history_import', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF current_setting('selection.tracking_status', true) = '1' THEN
    SELECT EXISTS (
      SELECT 1
      FROM shipment_orders AS so
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE so.order_id = NEW.order_id
        AND so.is_active
        AND s.delivery_method = 'courier'
        AND s.courier_id IS NOT NULL
        AND s.cn IS NOT NULL
        AND NOT s.cn_pending
        AND s.status IN ('picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'returned')
    ) INTO ready;
    IF NOT ready THEN
      RAISE EXCEPTION 'Courier aur CN ke baghair Dispatched nahi ho sakta'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF current_setting('selection.dispatch_handover', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'an order becomes Dispatched only at handover'
      USING ERRCODE = '55000';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM shipment_orders AS so
    JOIN shipments AS s ON s.id = so.shipment_id
    JOIN orders AS o ON o.id = so.order_id
    LEFT JOIN loadsheets AS l ON l.id = s.loadsheet_id
    WHERE so.order_id = NEW.order_id
      AND so.is_active
      AND s.status IN ('picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'returned')
      AND (
        (
          s.delivery_method = 'courier'
          AND s.courier_id IS NOT NULL
          AND l.status = 'handed_over'
          AND (
            (s.cn IS NOT NULL AND NOT s.cn_pending)
            OR (
              s.cn_pending
              AND s.cn IS NULL
              AND o.payment_mode = 'bank_prepaid'
            )
          )
        )
        OR (
          s.delivery_method = 'hand_delivered'
          AND s.courier_id IS NULL
          AND s.cn IS NULL
          AND s.loadsheet_id IS NULL
          AND s.hand_delivered_note IS NOT NULL
          AND btrim(s.hand_delivered_note) <> ''
        )
      )
  ) INTO ready;

  IF NOT ready THEN
    RAISE EXCEPTION 'Courier aur CN ke baghair Dispatched nahi ho sakta'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION order_history_is_import_only(p_order_id bigint) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM order_status_history WHERE order_id = p_order_id
  ) AND NOT EXISTS (
    SELECT 1
    FROM order_status_history
    WHERE order_id = p_order_id
      AND change_source IS DISTINCT FROM 'import'
  );
$$;

COMMENT ON FUNCTION order_history_is_import_only(bigint) IS
  'True when every status row was written by a sheet import. Staff, courier, Shopify, and returns-scan rows make this false.';

CREATE FUNCTION imported_delivery_at(p_order_id bigint) RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    (
      SELECT min(e.event_at)
      FROM shipment_orders AS so
      JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
      WHERE so.order_id = p_order_id
        AND e.mapped_status = 'delivered'
    ),
    (
      SELECT (min(st.statement_date)::timestamp + time '12:00') AT TIME ZONE 'Asia/Karachi'
      FROM shipment_orders AS so
      JOIN settlement_lines AS l ON l.shipment_id = so.shipment_id
      JOIN courier_settlements AS st ON st.id = l.settlement_id
      WHERE so.order_id = p_order_id
        AND l.match_status = 'matched'
        AND NOT l.is_void
        AND st.status IS DISTINCT FROM 'voided'
        AND st.statement_date IS NOT NULL
        AND l.line_type = 'cod_payment'
        AND l.cod_collected > 0
    ),
    (
      SELECT s.delivered_at
      FROM shipment_orders AS so
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE so.order_id = p_order_id
        AND s.delivered_at IS NOT NULL
      ORDER BY so.is_active DESC, s.id
      LIMIT 1
    ),
    (
      SELECT (o.order_date::timestamp + time '12:00') AT TIME ZONE 'Asia/Karachi'
      FROM orders AS o
      WHERE o.id = p_order_id
    )
  );
$$;

COMMENT ON FUNCTION imported_delivery_at(bigint) IS
  'Best delivery timestamp for imported history: tracking, else COD statement date, else shipment delivered_at, else order date.';

CREATE FUNCTION imported_return_at(p_order_id bigint) RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    (
      SELECT min(e.event_at)
      FROM shipment_orders AS so
      JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
      WHERE so.order_id = p_order_id
        AND e.mapped_status = 'returned'
    ),
    (
      SELECT (min(st.statement_date)::timestamp + time '12:00') AT TIME ZONE 'Asia/Karachi'
      FROM shipment_orders AS so
      JOIN settlement_lines AS l ON l.shipment_id = so.shipment_id
      JOIN courier_settlements AS st ON st.id = l.settlement_id
      WHERE so.order_id = p_order_id
        AND l.match_status = 'matched'
        AND NOT l.is_void
        AND st.status IS DISTINCT FROM 'voided'
        AND st.statement_date IS NOT NULL
        AND l.line_type = 'return_charge'
    ),
    (
      SELECT s.returned_at
      FROM shipment_orders AS so
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE so.order_id = p_order_id
        AND s.returned_at IS NOT NULL
      ORDER BY so.is_active DESC, s.id
      LIMIT 1
    ),
    (
      SELECT (o.order_date::timestamp + time '12:00') AT TIME ZONE 'Asia/Karachi'
      FROM orders AS o
      WHERE o.id = p_order_id
    )
  );
$$;

COMMENT ON FUNCTION imported_return_at(bigint) IS
  'Best return timestamp for imported history: tracking, else return-charge statement date, else shipment returned_at, else order date.';

CREATE FUNCTION apply_imported_history_dates() RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_updated integer := 0;
  v_row record;
  v_at timestamptz;
  v_track_or_statement boolean;
BEGIN
  -- History is append-only in the app. This repair rewrites only the timestamp
  -- on import-sourced delivered and returned rows. A session flag, not
  -- ALTER TABLE, so a concurrent Shopify insert is not blocked on AccessExclusiveLock.
  PERFORM set_config('selection.import_date_repair', '1', true);

  FOR v_row IN
    SELECT h.id, h.order_id, h.to_status
    FROM order_status_history AS h
    JOIN orders AS o ON o.id = h.order_id
    WHERE o.deleted_at IS NULL
      AND h.change_source = 'import'
      AND h.to_status IN ('delivered', 'returned')
      AND order_history_is_import_only(h.order_id)
  LOOP
    v_at := CASE v_row.to_status
      WHEN 'delivered' THEN imported_delivery_at(v_row.order_id)
      ELSE imported_return_at(v_row.order_id)
    END;
    IF v_at IS NULL THEN
      CONTINUE;
    END IF;
    UPDATE order_status_history
    SET changed_at = v_at
    WHERE id = v_row.id
      AND changed_at IS DISTINCT FROM v_at;
    IF FOUND THEN
      v_updated := v_updated + 1;
    END IF;
  END LOOP;

  PERFORM set_config('selection.import_date_repair', '', true);

  PERFORM set_config('selection.shipment_status_write', '1', true);
  PERFORM set_config('selection.history_import', '1', true);

  FOR v_row IN
    SELECT s.id, s.status, so.order_id
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id
    WHERE s.booking_source = 'import'
      AND order_history_is_import_only(so.order_id)
  LOOP
    IF v_row.status = 'delivered' THEN
      v_at := imported_delivery_at(v_row.order_id);
      SELECT EXISTS (
        SELECT 1
        FROM shipment_tracking_events AS e
        WHERE e.shipment_id = v_row.id AND e.mapped_status = 'delivered'
      ) OR EXISTS (
        SELECT 1
        FROM settlement_lines AS l
        JOIN courier_settlements AS st ON st.id = l.settlement_id
        WHERE l.shipment_id = v_row.id
          AND l.match_status = 'matched'
          AND NOT l.is_void
          AND st.status IS DISTINCT FROM 'voided'
          AND st.statement_date IS NOT NULL
          AND l.line_type = 'cod_payment'
          AND l.cod_collected > 0
      ) INTO v_track_or_statement;
      IF v_track_or_statement AND v_at IS NOT NULL THEN
        UPDATE shipments
        SET delivered_at = v_at
        WHERE id = v_row.id
          AND delivered_at IS DISTINCT FROM v_at;
      END IF;
    ELSIF v_row.status = 'returned' THEN
      v_at := imported_return_at(v_row.order_id);
      SELECT EXISTS (
        SELECT 1
        FROM shipment_tracking_events AS e
        WHERE e.shipment_id = v_row.id AND e.mapped_status = 'returned'
      ) OR EXISTS (
        SELECT 1
        FROM settlement_lines AS l
        JOIN courier_settlements AS st ON st.id = l.settlement_id
        WHERE l.shipment_id = v_row.id
          AND l.match_status = 'matched'
          AND NOT l.is_void
          AND st.status IS DISTINCT FROM 'voided'
          AND st.statement_date IS NOT NULL
          AND l.line_type = 'return_charge'
      ) INTO v_track_or_statement;
      IF v_track_or_statement AND v_at IS NOT NULL THEN
        UPDATE shipments
        SET returned_at = v_at
        WHERE id = v_row.id
          AND returned_at IS DISTINCT FROM v_at;
      END IF;
    END IF;
  END LOOP;

  PERFORM set_config('selection.shipment_status_write', '', true);
  PERFORM set_config('selection.history_import', '', true);
  RETURN v_updated;
END;
$$;

COMMENT ON FUNCTION apply_imported_history_dates() IS
  'Rewrites import-only delivered and returned history timestamps to the best available date. Staff-changed orders are skipped.';

-- Repair rows already imported on live. Safe to run again: matching dates stay.
SELECT apply_imported_history_dates();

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
      WHEN h.change_source = 'import'
       AND h.to_status = 'delivered'
       AND order_history_is_import_only(o.id)
        THEN imported_delivery_at(o.id)
      WHEN h.change_source = 'import'
       AND h.to_status = 'returned'
       AND order_history_is_import_only(o.id)
        THEN imported_return_at(o.id)
      ELSE h.changed_at
    END AS changed_at,
    pkt_month(
      CASE
        WHEN h.change_source = 'import'
         AND h.to_status = 'delivered'
         AND order_history_is_import_only(o.id)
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
  'Delivered, returned, and cancelled orders by Asia/Karachi month. Import-only delivered and returned rows use the best available courier, shipment, or order date.';

CREATE OR REPLACE VIEW settlements_delivered_not_paid AS
SELECT
  s.id AS shipment_id,
  s.cn,
  c.name AS courier,
  COALESCE(
    CASE
      WHEN so_one.order_id IS NOT NULL AND order_history_is_import_only(so_one.order_id)
        THEN imported_delivery_at(so_one.order_id)
      ELSE s.delivered_at
    END,
    s.delivered_at
  ) AS delivered_at,
  min(o.order_date) AS order_date,
  COALESCE(
    (
      CASE
        WHEN so_one.order_id IS NOT NULL AND order_history_is_import_only(so_one.order_id)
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
        WHEN so_one.order_id IS NOT NULL AND order_history_is_import_only(so_one.order_id)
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
          WHEN so_one.order_id IS NOT NULL AND order_history_is_import_only(so_one.order_id)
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
            WHEN so_one.order_id IS NOT NULL AND order_history_is_import_only(so_one.order_id)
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
  'Delivered COD with no live COD payment. Ageing uses the best imported delivery date when the order history is still import-only.';
