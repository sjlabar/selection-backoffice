-- Tracking-driven status dates for P&L and delivered-not-paid.
-- Plain Postgres. This migration does not call a courier.
--
-- apply_tracking_status already writes shipments.delivered_at from the courier
-- event time. order_status_history.changed_at was left at the column default
-- now(), which is the sync clock. P&L reads that history timestamp, so a
-- December delivery synced in January landed in January.
--
-- New courier history rows use the tracking event time (already parsed as
-- Asia/Karachi). If the courier gave no time, the sync clock is used. The
-- stamp is never earlier than the previous history row, so latest-by-changed_at
-- stays the new status.
--
-- Live PostEx tracking has already written courier history at sync time.
-- This repair rewrites only those courier dispatched and delivered stamps
-- from stored API events. Staff, import, Shopify, and returns-scan rows stay.

CREATE FUNCTION tracking_status_history_at(p_order_id bigint, p_desired timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT GREATEST(
    coalesce(p_desired, now()),
    coalesce(
      (SELECT max(h.changed_at) FROM order_status_history AS h WHERE h.order_id = p_order_id),
      coalesce(p_desired, now())
    ) + interval '1 microsecond'
  );
$$;

COMMENT ON FUNCTION tracking_status_history_at(bigint, timestamptz) IS
  'Courier event time for a new tracking status row. Falls back to now() when the event has no time. Never earlier than the previous history row.';

CREATE OR REPLACE FUNCTION order_status_history_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (
       current_setting('selection.import_date_repair', true) = '1'
       OR current_setting('selection.tracking_date_repair', true) = '1'
     )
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

COMMENT ON FUNCTION order_status_history_append_only() IS
  'History stays append-only. Date repair may change only changed_at, and only while selection.import_date_repair or selection.tracking_date_repair is 1.';

CREATE OR REPLACE FUNCTION apply_tracking_status(p_shipment_id bigint, p_actor bigint)
RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status shipment_status;
  v_event record;
  v_step shipment_status;
  v_steps shipment_status[];
  v_applied boolean := false;
  v_held boolean := false;
  v_detail text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;

  SELECT status
    INTO v_status
  FROM shipments
  WHERE id = p_shipment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment % does not exist', p_shipment_id USING ERRCODE = '55000';
  END IF;

  FOR v_event IN
    SELECT event_at, courier_status_raw, mapped_status
    FROM shipment_tracking_events
    WHERE shipment_id = p_shipment_id
      AND mapped_status IS NOT NULL
      AND source = 'api'
    ORDER BY event_at, id
  LOOP
    v_steps := tracking_status_steps(v_status, v_event.mapped_status);
    IF cardinality(v_steps) = 0 THEN
      IF v_event.mapped_status IS DISTINCT FROM v_status THEN
        v_held := true;
      END IF;
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM shipment_orders AS so
      JOIN orders AS o ON o.id = so.order_id
      WHERE so.shipment_id = p_shipment_id
        AND so.is_active
        AND o.deleted_at IS NULL
        AND o.status NOT IN ('confirmed', 'dispatched', 'delivered', 'returned')
    ) THEN
      RAISE EXCEPTION 'tracking cannot move an order that is not confirmed'
        USING ERRCODE = '55000';
    END IF;

    FOREACH v_step IN ARRAY v_steps LOOP
      IF NOT shipment_status_moves_forward(v_status, v_step) THEN
        RAISE EXCEPTION 'shipment status cannot move from % to %', v_status, v_step
          USING ERRCODE = '55000';
      END IF;

      PERFORM set_config('selection.shipment_status_write', '1', true);
      UPDATE shipments
      SET
        status = v_step,
        picked_up_at = CASE
          WHEN v_step IN ('picked_up', 'in_transit', 'out_for_delivery') AND picked_up_at IS NULL
            THEN v_event.event_at
          ELSE picked_up_at
        END,
        delivered_at = CASE
          WHEN v_step = 'delivered' AND delivered_at IS NULL THEN v_event.event_at
          ELSE delivered_at
        END,
        returned_at = CASE
          WHEN v_step = 'returned' AND returned_at IS NULL THEN v_event.event_at
          ELSE returned_at
        END,
        cancelled_at = CASE
          WHEN v_step = 'cancelled' AND cancelled_at IS NULL THEN v_event.event_at
          ELSE cancelled_at
        END
      WHERE id = p_shipment_id;
      PERFORM set_config('selection.shipment_status_write', '', true);
      v_status := v_step;

      v_detail := 'tracking ' || v_event.courier_status_raw;

      IF v_step IN ('picked_up', 'in_transit', 'out_for_delivery') THEN
        IF EXISTS (
          SELECT 1
          FROM shipment_orders AS so
          JOIN orders AS o ON o.id = so.order_id
          WHERE so.shipment_id = p_shipment_id
            AND so.is_active
            AND o.status = 'confirmed'
        ) THEN
          PERFORM post_dispatch_stock(
            ARRAY[p_shipment_id],
            v_event.event_at,
            p_actor,
            false,
            NULL,
            NULL
          );
          PERFORM set_config('selection.tracking_status', '1', true);
          INSERT INTO order_status_history (
            order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at
          )
          SELECT
            o.id,
            'confirmed'::order_status,
            'dispatched'::order_status,
            'courier',
            v_detail,
            p_actor,
            tracking_status_history_at(o.id, v_event.event_at)
          FROM shipment_orders AS so
          JOIN orders AS o ON o.id = so.order_id
          WHERE so.shipment_id = p_shipment_id
            AND so.is_active
            AND o.status = 'confirmed';
          PERFORM set_config('selection.tracking_status', '', true);
        END IF;
      ELSIF v_step = 'delivered' THEN
        INSERT INTO order_status_history (
          order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at
        )
        SELECT
          o.id,
          'dispatched'::order_status,
          'delivered'::order_status,
          'courier',
          v_detail,
          p_actor,
          tracking_status_history_at(o.id, v_event.event_at)
        FROM shipment_orders AS so
        JOIN orders AS o ON o.id = so.order_id
        WHERE so.shipment_id = p_shipment_id
          AND so.is_active
          AND o.status = 'dispatched';
      ELSIF v_step = 'returned' THEN
        UPDATE orders AS o
        SET courier_returned_at = v_event.event_at
        FROM shipment_orders AS so
        WHERE so.order_id = o.id
          AND so.shipment_id = p_shipment_id
          AND so.is_active
          AND o.courier_returned_at IS NULL;
      ELSIF v_step = 'cancelled' THEN
        UPDATE shipment_orders
        SET
          is_active = false,
          unlinked_at = now(),
          unlink_reason = 'booking cancelled before pickup'
        WHERE shipment_id = p_shipment_id
          AND is_active;
      END IF;
    END LOOP;

    v_applied := true;
  END LOOP;

  PERFORM set_config('selection.shipment_status_write', '', true);
  PERFORM set_config('selection.tracking_status', '', true);

  IF v_held THEN
    RETURN 'held';
  END IF;
  IF v_applied THEN
    RETURN 'applied';
  END IF;
  RETURN 'unchanged';
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('selection.shipment_status_write', '', true);
  PERFORM set_config('selection.tracking_status', '', true);
  RAISE;
END;
$$;

COMMENT ON FUNCTION apply_tracking_status(bigint, bigint) IS
  'Moves the shipment forward from API events and applies spec 4.5 to the order. History and shipment dates use the courier event time. Does not set payment_status. A wording that would move backward is stored only.';

CREATE FUNCTION repair_courier_tracking_history_dates() RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_updated integer := 0;
  v_row record;
  v_at timestamptz;
  v_floor timestamptz;
BEGIN
  PERFORM set_config('selection.tracking_date_repair', '1', true);

  -- History ids follow insert order. Repair earlier rows first, and floor
  -- only against rows already written before this one.
  FOR v_row IN
    SELECT h.id, h.order_id, h.to_status
    FROM order_status_history AS h
    JOIN orders AS o ON o.id = h.order_id
    WHERE o.deleted_at IS NULL
      AND h.change_source = 'courier'
      AND h.to_status IN ('dispatched', 'delivered')
    ORDER BY h.order_id, h.id
  LOOP
    IF v_row.to_status = 'dispatched' THEN
      SELECT coalesce(
        (
          SELECT min(e.event_at)
          FROM shipment_orders AS so
          JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
          WHERE so.order_id = v_row.order_id
            AND e.source = 'api'
            AND e.mapped_status IN ('picked_up', 'in_transit', 'out_for_delivery')
        ),
        (
          SELECT min(e.event_at)
          FROM shipment_orders AS so
          JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
          WHERE so.order_id = v_row.order_id
            AND e.source = 'api'
            AND e.mapped_status = 'delivered'
        )
      )
        INTO v_at;
    ELSE
      SELECT min(e.event_at)
        INTO v_at
      FROM shipment_orders AS so
      JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
      WHERE so.order_id = v_row.order_id
        AND e.source = 'api'
        AND e.mapped_status = 'delivered';
    END IF;

    IF v_at IS NULL THEN
      CONTINUE;
    END IF;

    SELECT max(h.changed_at) + interval '1 microsecond'
      INTO v_floor
    FROM order_status_history AS h
    WHERE h.order_id = v_row.order_id
      AND h.id < v_row.id;

    IF v_floor IS NOT NULL AND v_at < v_floor THEN
      v_at := v_floor;
    END IF;

    UPDATE order_status_history
    SET changed_at = v_at
    WHERE id = v_row.id
      AND changed_at IS DISTINCT FROM v_at;
    IF FOUND THEN
      v_updated := v_updated + 1;
    END IF;
  END LOOP;

  PERFORM set_config('selection.tracking_date_repair', '', true);
  RETURN v_updated;
END;
$$;

COMMENT ON FUNCTION repair_courier_tracking_history_dates() IS
  'Rewrites courier dispatched and delivered history stamps from stored API tracking events. Leaves the rows chronological.';

SELECT repair_courier_tracking_history_dates();
