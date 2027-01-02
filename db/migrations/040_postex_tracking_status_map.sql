-- PostEx tracking wordings, history codes, and delivery-date rules.
-- Plain Postgres. This migration does not call a courier.
--
-- Live returns end with code 0006 and the message "Returned at Merchant Warehouse".
-- The stored wording stays the message. If that wording is unmapped, the numeric
-- code is tried next. 0002 and "Un-Assigned By Me" are not mapped: they did not
-- appear on the live parcels checked for this change, so they stay on review.
-- Intermediate scans stay in transit or out for delivery. A later delivery scan
-- replaces an earlier delivered_at. Unknown wordings still go to the review list.

DELETE FROM courier_status_map AS m
USING couriers AS c
WHERE m.courier_id = c.id
  AND c.code = 'postex'
  AND m.status_norm IN ('0002', 'un-assigned by me', 'unbooked');

INSERT INTO courier_status_map (
  courier_id, courier_status_raw, mapped_status, match_kind, is_verified, notes
)
SELECT
  c.id,
  v.raw,
  v.mapped::shipment_status,
  v.kind,
  true,
  v.notes
FROM couriers AS c
CROSS JOIN (
  VALUES
    ('0001', 'booked', 'exact', 'Guide v4.1.9: At Merchant''s Warehouse.'),
    ('0003', 'in_transit', 'exact', 'Guide v4.1.9: At PostEx Warehouse.'),
    ('0004', 'in_transit', 'exact', 'Guide v4.1.9: Package on Route.'),
    ('0005', 'delivered', 'exact', 'Guide v4.1.9: Delivered.'),
    ('0006', 'returned', 'exact', 'Live returns end with 0006, Returned at Merchant Warehouse.'),
    ('0007', 'returned', 'exact', 'Guide v4.1.9 history code 0007 is Returned.'),
    ('0008', 'out_for_delivery', 'exact', 'Guide v4.1.9: Delivery Under Review. Not delivered.'),
    ('0013', 'out_for_delivery', 'exact', 'Guide v4.1.9: Attempt Made. Not delivered.'),
    ('At Merchant''s Warehouse', 'booked', 'exact', 'Guide v4.1.9 history message for 0001.'),
    ('At Merchant’s Warehouse', 'booked', 'exact', 'Guide spelling with a curly apostrophe.'),
    ('At PostEx Warehouse', 'in_transit', 'exact', 'Guide v4.1.9 history message for 0003.'),
    ('Package on Route', 'in_transit', 'exact', 'Guide v4.1.9 history message for 0004.'),
    ('Package on Root', 'in_transit', 'exact', 'Guide v4.1.9 printed this typo for Package on Route.'),
    ('Delivered', 'delivered', 'exact', 'Guide v4.1.9 history message for 0005.'),
    ('Delivered to Customer', 'delivered', 'exact', 'Live PostEx delivered wording.'),
    ('Returned', 'returned', 'exact', 'Live PostEx current status when the parcel is back.'),
    ('Returned at Merchant Warehouse', 'returned', 'exact', 'Live 0006 return wording.'),
    ('Delivery Under Review', 'out_for_delivery', 'exact', 'Guide v4.1.9 history message for 0008.'),
    ('Attempt Made', 'out_for_delivery', 'prefix', 'Guide v4.1.9: Attempt Made: Reason Here.'),
    ('Booked', 'booked', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('PostEx WareHouse', 'in_transit', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('PostEx Warehouse', 'in_transit', 'exact', 'Guide warehouse spelling.'),
    ('Out For Delivery', 'out_for_delivery', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('Enroute for Delivery', 'out_for_delivery', 'exact', 'Live out-for-delivery wording.'),
    ('Picked By PostEx', 'picked_up', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('Out For Return', 'in_transit', 'exact', 'Guide v4.1.9: return journey, not yet returned.'),
    ('Attempted', 'out_for_delivery', 'exact', 'Guide v4.1.9 get-order-status. Not delivered.'),
    ('Waiting for Delivery', 'in_transit', 'exact', 'Live scan while the parcel waits for a rider.'),
    ('Waiting for Return', 'in_transit', 'exact', 'Return journey. Not the final returned scan.'),
    ('En-Route to PostEx warehouse', 'in_transit', 'exact', 'Guide v4.1.9 get-order-status.'),
    ('En-Route to ', 'in_transit', 'prefix', 'Live PostEx current status, city follows.'),
    ('En-route to ', 'in_transit', 'prefix', 'Live PostEx current status, city follows.'),
    ('En Route to Merchant', 'in_transit', 'prefix', 'Return journey. Not the final returned scan.'),
    ('At ', 'booked', 'prefix', 'Live 0001 wording: At {store} Warehouse.'),
    ('Received at ', 'in_transit', 'prefix', 'Live 0003 wording: Received at {city} Warehouse.'),
    ('Departed to PostEx', 'picked_up', 'prefix', 'Live 0031: Departed to PostEx. Warehouse.'),
    ('Departed to ', 'in_transit', 'prefix', 'Live 0033: Departed to {city}.'),
    ('Arrived at Transit Hub', 'in_transit', 'prefix', 'Live transit scan. City or hub text follows.'),
    ('Return in Transit', 'in_transit', 'prefix', 'Return journey. Does not mark the parcel returned.'),
    ('Returned in Transit', 'in_transit', 'prefix', 'Return journey. Does not mark the parcel returned.')
) AS v(raw, mapped, kind, notes)
WHERE c.code = 'postex'
ON CONFLICT ON CONSTRAINT courier_status_map_key DO NOTHING;

DROP FUNCTION IF EXISTS record_api_tracking_events(bigint[], timestamptz[], text[], text[], text[], bigint);

CREATE FUNCTION record_api_tracking_events(
  p_shipment_id bigint[],
  p_event_at timestamptz[],
  p_raw text[],
  p_location text[],
  p_event_key text[],
  p_actor bigint,
  p_code text[] DEFAULT NULL
) RETURNS TABLE(inserted integer, duplicate integer, unknown integer)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_inserted integer := 0;
  v_duplicate integer := 0;
  v_unknown integer := 0;
  v_row record;
  v_id bigint;
  v_mapped shipment_status;
  v_courier bigint;
  v_cn text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_shipment_id IS NULL OR cardinality(p_shipment_id) = 0 THEN
    inserted := 0;
    duplicate := 0;
    unknown := 0;
    RETURN NEXT;
    RETURN;
  END IF;
  IF cardinality(p_shipment_id) IS DISTINCT FROM cardinality(p_event_at)
    OR cardinality(p_shipment_id) IS DISTINCT FROM cardinality(p_raw)
    OR cardinality(p_shipment_id) IS DISTINCT FROM cardinality(p_location)
    OR cardinality(p_shipment_id) IS DISTINCT FROM cardinality(p_event_key)
    OR (p_code IS NOT NULL AND cardinality(p_shipment_id) IS DISTINCT FROM cardinality(p_code))
  THEN
    RAISE EXCEPTION 'tracking event arrays must be the same length' USING ERRCODE = '55000';
  END IF;

  FOR v_row IN
    SELECT *
    FROM unnest(
      p_shipment_id,
      p_event_at,
      p_raw,
      p_location,
      p_event_key,
      coalesce(p_code, array_fill(NULL::text, ARRAY[cardinality(p_shipment_id)]))
    ) AS e(shipment_id, event_at, raw, location, event_key, code)
  LOOP
    IF v_row.raw IS NULL OR btrim(v_row.raw) = '' THEN
      RAISE EXCEPTION 'a tracking event needs the courier wording' USING ERRCODE = '55000';
    END IF;
    IF v_row.event_key IS NULL OR btrim(v_row.event_key) = '' THEN
      RAISE EXCEPTION 'a tracking event needs a dedupe key' USING ERRCODE = '55000';
    END IF;

    SELECT canonical_courier_id(s.courier_id), s.cn
      INTO v_courier, v_cn
    FROM shipments AS s
    WHERE s.id = v_row.shipment_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'shipment % does not exist', v_row.shipment_id USING ERRCODE = '55000';
    END IF;

    v_mapped := map_courier_status(v_courier, v_row.raw);
    IF v_mapped IS NULL AND v_row.code IS NOT NULL AND btrim(v_row.code) <> '' THEN
      v_mapped := map_courier_status(v_courier, v_row.code);
    END IF;

    INSERT INTO shipment_tracking_events (
      shipment_id, event_at, courier_status_raw, mapped_status, location, source, event_key, recorded_by
    ) VALUES (
      v_row.shipment_id,
      v_row.event_at,
      btrim(v_row.raw),
      v_mapped,
      NULLIF(btrim(coalesce(v_row.location, '')), ''),
      'api',
      v_row.event_key,
      p_actor
    )
    ON CONFLICT (shipment_id, event_key) DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
      v_duplicate := v_duplicate + 1;
      CONTINUE;
    END IF;

    IF v_mapped IS NOT NULL OR v_courier IS NULL THEN
      v_inserted := v_inserted + 1;
      CONTINUE;
    END IF;

    INSERT INTO courier_status_reviews (
      courier_id, courier_status_raw, sample_cn, sample_shipment_id
    ) VALUES (
      v_courier, btrim(v_row.raw), v_cn, v_row.shipment_id
    )
    ON CONFLICT (courier_id, status_norm) DO UPDATE
    SET
      seen_count = courier_status_reviews.seen_count + 1,
      last_seen_at = now(),
      sample_cn = EXCLUDED.sample_cn,
      sample_shipment_id = EXCLUDED.sample_shipment_id
    WHERE courier_status_reviews.status = 'open';

    v_unknown := v_unknown + 1;
  END LOOP;

  inserted := v_inserted;
  duplicate := v_duplicate;
  unknown := v_unknown;
  RETURN NEXT;
END;
$$;

COMMENT ON FUNCTION record_api_tracking_events(bigint[], timestamptz[], text[], text[], text[], bigint, text[]) IS
  'Stores a batch of API tracking events. Maps the courier wording first, then the numeric code when the wording is unmapped. An unmapped wording opens or refreshes a review row.';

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
    IF v_event.mapped_status = 'delivered' AND v_status = 'delivered' THEN
      PERFORM set_config('selection.shipment_status_write', '1', true);
      UPDATE shipments
      SET delivered_at = v_event.event_at
      WHERE id = p_shipment_id
        AND (delivered_at IS NULL OR delivered_at < v_event.event_at);
      PERFORM set_config('selection.shipment_status_write', '', true);
      CONTINUE;
    END IF;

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
          WHEN v_step = 'delivered' THEN v_event.event_at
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
  'Moves the shipment forward from API events and applies spec 4.5 to the order. A later delivery scan replaces an earlier delivered_at. Does not set payment_status. A wording that would move backward is stored only.';

CREATE OR REPLACE FUNCTION imported_delivery_at(p_order_id bigint) RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    (
      SELECT max(e.event_at)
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
  'Best delivery timestamp: the latest delivered tracking scan, else COD statement date, else shipment delivered_at, else order date.';
