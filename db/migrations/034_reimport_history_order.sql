-- Keep imported status history chronological.
-- Plain Postgres. No extensions.
--
-- orders_status_matches_history() reads the latest row by changed_at, then id.
-- A daily re-import that stamps a new delivered or returned row with a
-- date-only snapshot (midnight) can land earlier than an afternoon first
-- import. The order status then disagrees with that latest history row and
-- the deferred constraint fails at commit.
--
-- History time is the apply clock, never earlier than the previous row.
-- P&L still reads imported_delivery_at / imported_return_at for import-only
-- delivered and returned rows, so the business month does not depend on
-- this apply clock.

CREATE FUNCTION import_status_history_at(p_order_id bigint, p_desired timestamptz) RETURNS timestamptz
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

COMMENT ON FUNCTION import_status_history_at(bigint, timestamptz) IS
  'Apply timestamp for a new imported status row. Never earlier than the previous history row, so latest-by-changed_at stays the new status.';

CREATE OR REPLACE FUNCTION apply_imported_history_dates() RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_updated integer := 0;
  v_row record;
  v_at timestamptz;
  v_floor timestamptz;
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
    -- A later re-import row must stay after the rows already on that order.
    SELECT max(h.changed_at) + interval '1 microsecond'
      INTO v_floor
    FROM order_status_history AS h
    WHERE h.order_id = v_row.order_id
      AND h.id <> v_row.id;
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
  'Rewrites import-only delivered and returned history timestamps to the best available date, never earlier than the previous history row. Staff-changed orders are skipped.';
