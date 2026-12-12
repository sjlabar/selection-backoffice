-- Read-only courier tracking sync.
-- Plain Postgres. No extensions. This migration does not call a courier.
--
-- shipment_tracking_events stores what the courier said. courier_status_map
-- turns a verified wording into a shipment status. An unknown wording is a
-- review row, not a guess. Applying a status follows spec 4.5: forward only,
-- payment_status is never set from tracking, Dispatched and Delivered go
-- through order_status_history with change_source courier, and Returned sets
-- orders.courier_returned_at and leaves the order Dispatched.
--
-- A tracking pickup can dispatch without a loadsheet. Spec D2 treats a courier
-- pickup scan the same as a handed-over loadsheet. Stock still posts once,
-- with source key order_line:<id>:dispatch.
--
-- api_credential_ref is the name of an environment variable prefix. The secret
-- stays in the environment. api_enabled stays false until someone turns it on.

INSERT INTO permissions (code, description) VALUES
  (
    'view_courier_tracking',
    'See courier tracking sync runs, errors, and unknown statuses. Owner and Manager.'
  ),
  (
    'edit_courier_tracking',
    'Turn courier tracking on or off, and map an unknown courier status. Owner and Manager.'
  );

INSERT INTO role_permissions (role_id, permission_code)
SELECT id, 'view_courier_tracking' FROM roles WHERE code IN ('owner', 'manager');

INSERT INTO role_permissions (role_id, permission_code)
SELECT id, 'edit_courier_tracking' FROM roles WHERE code IN ('owner', 'manager');

ALTER TABLE courier_accounts DROP CONSTRAINT courier_accounts_api_off;

ALTER TABLE courier_accounts
  ADD CONSTRAINT courier_accounts_api_ref CHECK (
    NOT api_enabled
    OR (api_credential_ref IS NOT NULL AND btrim(api_credential_ref) <> '')
  );

ALTER TABLE courier_accounts
  ADD CONSTRAINT courier_accounts_api_ref_name CHECK (
    api_credential_ref IS NULL
    OR api_credential_ref ~ '^[A-Z][A-Z0-9_]{1,63}$'
  );

COMMENT ON TABLE courier_accounts IS
  'One merchant account at a courier. api_enabled defaults to false. api_credential_ref names an environment variable prefix, never the secret.';
COMMENT ON COLUMN courier_accounts.api_credential_ref IS
  'Environment variable prefix, such as LEOPARDS_203628. The sync reads LEOPARDS_203628_API_KEY and the other names for that courier. The secret is not stored here.';
COMMENT ON CONSTRAINT courier_accounts_api_ref ON courier_accounts IS
  'Tracking stays off unless a credential prefix is named. The prefix is not the secret.';

ALTER TABLE shipments DROP CONSTRAINT shipments_no_booking_ref;

ALTER TABLE shipments
  ADD CONSTRAINT shipments_no_booking_ref CHECK (courier_booking_ref IS NULL);

COMMENT ON COLUMN shipments.courier_booking_ref IS
  'Unused. This step only reads tracking. Booking is not called.';
COMMENT ON COLUMN shipments.last_tracking_sync_at IS
  'When a tracking sync last asked the courier about this CN. Null until then.';
COMMENT ON CONSTRAINT shipments_no_booking_ref ON shipments IS
  'Booking ids stay empty. Tracking sync may set last_tracking_sync_at.';

-- Exact wording, or a prefix from spec 4.5 ("Arrived at Station …", "Dispatched to <city>").
CREATE TABLE courier_status_map (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  courier_id bigint REFERENCES couriers (id),
  courier_status_raw text NOT NULL,
  status_norm text GENERATED ALWAYS AS (lower(btrim(courier_status_raw))) STORED,
  mapped_status shipment_status NOT NULL,
  match_kind text NOT NULL DEFAULT 'exact',
  is_verified boolean NOT NULL DEFAULT false,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT courier_status_map_raw_not_blank CHECK (btrim(courier_status_raw) <> ''),
  CONSTRAINT courier_status_map_kind CHECK (match_kind IN ('exact', 'prefix')),
  CONSTRAINT courier_status_map_key UNIQUE NULLS NOT DISTINCT (courier_id, status_norm, match_kind)
);

COMMENT ON TABLE courier_status_map IS
  'Courier wording to our shipment status. Only is_verified rows are applied. Anything else waits on the review list.';
COMMENT ON COLUMN courier_status_map.courier_id IS
  'Null means the wording is used for every courier, as on the sheet. A courier-specific row wins over a null row.';
COMMENT ON COLUMN courier_status_map.match_kind IS
  'exact compares the whole wording. prefix matches the start, for "Arrived at Station …" and "Dispatched to <city>".';

-- Spec 4.5, verified wordings. These are the sheet and loadsheet phrases, not guesses from a live API.
INSERT INTO courier_status_map (courier_id, courier_status_raw, mapped_status, match_kind, is_verified, notes)
VALUES
  (NULL, 'Booked', 'booked', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Pickup Request not Send', 'booked', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Pending', 'booked', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Picked Up', 'picked_up', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Picked', 'picked_up', 'exact', true, 'Spec 4.5.'),
  (NULL, 'In Transit', 'in_transit', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Out for Delivery', 'out_for_delivery', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Delivered', 'delivered', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Returned', 'returned', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Return to Shipper', 'returned', 'exact', true, 'Spec 4.5.'),
  (NULL, 'RTO', 'returned', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Cancelled', 'cancelled', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Assigned to courier', 'in_transit', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Assign to Courier', 'in_transit', 'exact', true, 'Spec 4.5.'),
  (NULL, 'Arrived at Station', 'in_transit', 'prefix', true, 'Spec 4.5. The city that follows is part of the wording.'),
  (NULL, 'Dispatched to ', 'in_transit', 'prefix', true, 'Spec 4.5. Courier "Dispatched to <city>" is in transit, not our Dispatched step.');

CREATE FUNCTION map_courier_status(p_courier_id bigint, p_raw text)
RETURNS shipment_status
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT m.mapped_status
  FROM courier_status_map AS m
  WHERE m.is_verified
    AND (m.courier_id = p_courier_id OR m.courier_id IS NULL)
    AND (
      (m.match_kind = 'exact' AND m.status_norm = lower(btrim(p_raw)))
      OR (
        m.match_kind = 'prefix'
        AND length(btrim(m.courier_status_raw)) > 0
        AND lower(btrim(p_raw)) LIKE lower(m.courier_status_raw) || '%'
      )
    )
  ORDER BY
    (m.courier_id IS NOT DISTINCT FROM p_courier_id) DESC,
    (m.match_kind = 'exact') DESC,
    length(m.status_norm) DESC,
    m.id
  LIMIT 1;
$$;

COMMENT ON FUNCTION map_courier_status(bigint, text) IS
  'Verified map only. A courier-specific row beats a shared row. Exact beats prefix. Unknown wordings return null.';

CREATE TABLE shipment_tracking_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id bigint NOT NULL REFERENCES shipments (id),
  event_at timestamptz NOT NULL,
  courier_status_raw text NOT NULL,
  mapped_status shipment_status,
  location text,
  source text NOT NULL,
  event_key text NOT NULL,
  recorded_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT shipment_tracking_events_key UNIQUE (shipment_id, event_key),
  CONSTRAINT shipment_tracking_events_source CHECK (
    source IN ('manual', 'portal_export', 'shopify', 'api', 'import')
  ),
  CONSTRAINT shipment_tracking_events_raw_not_blank CHECK (btrim(courier_status_raw) <> ''),
  CONSTRAINT shipment_tracking_events_key_not_blank CHECK (
    btrim(event_key) <> '' AND char_length(event_key) <= 128
  ),
  CONSTRAINT shipment_tracking_events_location_not_blank CHECK (
    location IS NULL OR btrim(location) <> ''
  )
);

CREATE INDEX shipment_tracking_events_ship_idx
  ON shipment_tracking_events (shipment_id, event_at);

CREATE TRIGGER shipment_tracking_events_append_only
  BEFORE UPDATE OR DELETE ON shipment_tracking_events
  FOR EACH ROW
  EXECUTE FUNCTION reject_append_only_mutation();

-- mapped_status is filled once, when a wording is mapped. The raw text stays.
CREATE OR REPLACE FUNCTION shipment_tracking_events_allow_map() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.shipment_id IS DISTINCT FROM OLD.shipment_id
      OR NEW.event_at IS DISTINCT FROM OLD.event_at
      OR NEW.courier_status_raw IS DISTINCT FROM OLD.courier_status_raw
      OR NEW.location IS DISTINCT FROM OLD.location
      OR NEW.source IS DISTINCT FROM OLD.source
      OR NEW.event_key IS DISTINCT FROM OLD.event_key
      OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'shipment_tracking_events is append-only' USING ERRCODE = '55000';
    END IF;
    IF OLD.mapped_status IS NOT NULL AND NEW.mapped_status IS DISTINCT FROM OLD.mapped_status THEN
      RAISE EXCEPTION 'a mapped tracking status is not changed' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'shipment_tracking_events is append-only' USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER shipment_tracking_events_append_only ON shipment_tracking_events;

CREATE TRIGGER shipment_tracking_events_append_only
  BEFORE UPDATE OR DELETE ON shipment_tracking_events
  FOR EACH ROW
  EXECUTE FUNCTION shipment_tracking_events_allow_map();

COMMENT ON TABLE shipment_tracking_events IS
  'Append-only tracking inbox. source api is the tracking sync. event_key stops the same scan being stored twice. mapped_status stays null until the wording is verified.';

CREATE TABLE courier_status_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  courier_id bigint NOT NULL REFERENCES couriers (id),
  courier_status_raw text NOT NULL,
  status_norm text GENERATED ALWAYS AS (lower(btrim(courier_status_raw))) STORED,
  sample_cn text,
  sample_shipment_id bigint REFERENCES shipments (id),
  seen_count integer NOT NULL DEFAULT 1,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'open',
  mapped_status shipment_status,
  resolved_by bigint REFERENCES users (id),
  resolved_at timestamptz,
  notes text,

  CONSTRAINT courier_status_reviews_raw_not_blank CHECK (btrim(courier_status_raw) <> ''),
  CONSTRAINT courier_status_reviews_seen CHECK (seen_count > 0),
  CONSTRAINT courier_status_reviews_status CHECK (status IN ('open', 'mapped')),
  CONSTRAINT courier_status_reviews_resolved CHECK (
    status = 'open'
    OR (resolved_at IS NOT NULL AND mapped_status IS NOT NULL AND resolved_by IS NOT NULL)
  ),
  CONSTRAINT courier_status_reviews_key UNIQUE (courier_id, status_norm)
);

CREATE INDEX courier_status_reviews_open_idx
  ON courier_status_reviews (last_seen_at)
  WHERE status = 'open';

COMMENT ON TABLE courier_status_reviews IS
  'Courier wordings the verified map does not know. They are not guessed. Mapping one row writes courier_status_map.';

CREATE TABLE courier_tracking_sync_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running',
  trigger text NOT NULL,
  shipments_considered integer NOT NULL DEFAULT 0,
  events_inserted integer NOT NULL DEFAULT 0,
  events_duplicate integer NOT NULL DEFAULT 0,
  unknown_statuses integer NOT NULL DEFAULT 0,
  http_calls integer NOT NULL DEFAULT 0,
  accounts_skipped integer NOT NULL DEFAULT 0,
  error_summary text,
  notes text,

  CONSTRAINT courier_tracking_sync_runs_status CHECK (
    status IN ('running', 'finished', 'partial', 'failed')
  ),
  CONSTRAINT courier_tracking_sync_runs_trigger CHECK (trigger IN ('cli', 'app')),
  CONSTRAINT courier_tracking_sync_runs_counts CHECK (
    shipments_considered >= 0
    AND events_inserted >= 0
    AND events_duplicate >= 0
    AND unknown_statuses >= 0
    AND http_calls >= 0
    AND accounts_skipped >= 0
  ),
  CONSTRAINT courier_tracking_sync_runs_finished CHECK (
    status = 'running' OR finished_at IS NOT NULL
  )
);

CREATE INDEX courier_tracking_sync_runs_started_idx
  ON courier_tracking_sync_runs (started_at DESC);

COMMENT ON TABLE courier_tracking_sync_runs IS
  'One pass of pnpm couriers:sync-tracking, or a later scheduled call. It does not book or cancel.';

CREATE TABLE courier_tracking_sync_accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES courier_tracking_sync_runs (id),
  courier_account_id bigint NOT NULL REFERENCES courier_accounts (id),
  status text NOT NULL,
  shipments_picked integer NOT NULL DEFAULT 0,
  events_inserted integer NOT NULL DEFAULT 0,
  events_duplicate integer NOT NULL DEFAULT 0,
  unknown_statuses integer NOT NULL DEFAULT 0,
  http_calls integer NOT NULL DEFAULT 0,
  error_summary text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,

  CONSTRAINT courier_tracking_sync_accounts_status CHECK (
    status IN ('finished', 'partial', 'failed', 'skipped')
  ),
  CONSTRAINT courier_tracking_sync_accounts_counts CHECK (
    shipments_picked >= 0
    AND events_inserted >= 0
    AND events_duplicate >= 0
    AND unknown_statuses >= 0
    AND http_calls >= 0
  ),
  CONSTRAINT courier_tracking_sync_accounts_finished CHECK (finished_at IS NOT NULL)
);

CREATE INDEX courier_tracking_sync_accounts_account_idx
  ON courier_tracking_sync_accounts (courier_account_id, started_at DESC);

COMMENT ON TABLE courier_tracking_sync_accounts IS
  'The last result for one merchant account inside a tracking sync run.';

CREATE INDEX shipments_tracking_open_idx
  ON shipments (courier_account_id, status)
  WHERE delivery_method = 'courier'
    AND cn IS NOT NULL
    AND status IN ('booked', 'picked_up', 'in_transit', 'out_for_delivery');

-- Direct jumps the shipment graph already allows, plus booked → delivered
-- by way of in_transit. booked → returned is not applied: a return is only
-- after pickup. A step that is not in this list is stored and left as-is.
CREATE FUNCTION tracking_status_steps(
  from_status shipment_status,
  to_status shipment_status
) RETURNS shipment_status[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN from_status = to_status THEN ARRAY[]::shipment_status[]
    WHEN shipment_status_moves_forward(from_status, to_status) THEN ARRAY[to_status]
    WHEN from_status = 'booked' AND to_status = 'delivered' THEN
      ARRAY['in_transit'::shipment_status, 'delivered'::shipment_status]
    ELSE ARRAY[]::shipment_status[]
  END;
$$;

COMMENT ON FUNCTION tracking_status_steps(shipment_status, shipment_status) IS
  'Forward steps only. booked to delivered goes through in_transit so the order can be Dispatched, then Delivered. A backward wording returns no steps.';

CREATE FUNCTION record_api_tracking_event(
  p_shipment_id bigint,
  p_event_at timestamptz,
  p_raw text,
  p_location text,
  p_event_key text,
  p_actor bigint
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_mapped shipment_status;
  v_courier bigint;
  v_cn text;
  v_norm text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_raw IS NULL OR btrim(p_raw) = '' THEN
    RAISE EXCEPTION 'a tracking event needs the courier wording' USING ERRCODE = '55000';
  END IF;
  IF p_event_key IS NULL OR btrim(p_event_key) = '' THEN
    RAISE EXCEPTION 'a tracking event needs a dedupe key' USING ERRCODE = '55000';
  END IF;

  SELECT s.courier_id, s.cn
    INTO v_courier, v_cn
  FROM shipments AS s
  WHERE s.id = p_shipment_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment % does not exist', p_shipment_id USING ERRCODE = '55000';
  END IF;

  v_mapped := map_courier_status(v_courier, p_raw);

  INSERT INTO shipment_tracking_events (
    shipment_id, event_at, courier_status_raw, mapped_status, location, source, event_key, recorded_by
  ) VALUES (
    p_shipment_id,
    p_event_at,
    btrim(p_raw),
    v_mapped,
    NULLIF(btrim(coalesce(p_location, '')), ''),
    'api',
    p_event_key,
    p_actor
  )
  ON CONFLICT (shipment_id, event_key) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    RETURN 'duplicate';
  END IF;

  IF v_mapped IS NOT NULL OR v_courier IS NULL THEN
    RETURN 'inserted';
  END IF;

  v_norm := lower(btrim(p_raw));
  INSERT INTO courier_status_reviews (
    courier_id, courier_status_raw, sample_cn, sample_shipment_id
  ) VALUES (
    v_courier, btrim(p_raw), v_cn, p_shipment_id
  )
  ON CONFLICT (courier_id, status_norm) DO UPDATE
  SET
    seen_count = courier_status_reviews.seen_count + 1,
    last_seen_at = now(),
    sample_cn = EXCLUDED.sample_cn,
    sample_shipment_id = EXCLUDED.sample_shipment_id
  WHERE courier_status_reviews.status = 'open';

  RETURN 'unknown';
END;
$$;

COMMENT ON FUNCTION record_api_tracking_event(bigint, timestamptz, text, text, text, bigint) IS
  'Stores one API tracking event. The same shipment and event_key is a duplicate. An unmapped wording opens or refreshes a review row.';

-- Spec 4.5. payment_status is not in any UPDATE in this function.
CREATE FUNCTION apply_tracking_status(p_shipment_id bigint, p_actor bigint)
RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status shipment_status;
  v_event record;
  v_step shipment_status;
  v_steps shipment_status[];
  v_order record;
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
            order_id, from_status, to_status, change_source, source_detail, changed_by
          )
          SELECT
            o.id,
            'confirmed'::order_status,
            'dispatched'::order_status,
            'courier',
            v_detail,
            p_actor
          FROM shipment_orders AS so
          JOIN orders AS o ON o.id = so.order_id
          WHERE so.shipment_id = p_shipment_id
            AND so.is_active
            AND o.status = 'confirmed';
          PERFORM set_config('selection.tracking_status', '', true);
        END IF;
      ELSIF v_step = 'delivered' THEN
        INSERT INTO order_status_history (
          order_id, from_status, to_status, change_source, source_detail, changed_by
        )
        SELECT
          o.id,
          'dispatched'::order_status,
          'delivered'::order_status,
          'courier',
          v_detail,
          p_actor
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
  'Moves the shipment forward from API events and applies spec 4.5 to the order. Does not set payment_status. A wording that would move backward is stored only.';

CREATE FUNCTION map_unknown_courier_status(
  p_review_id bigint,
  p_mapped shipment_status,
  p_actor bigint
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_courier bigint;
  v_raw text;
  v_norm text;
  v_status text;
  v_existing shipment_status;
  v_verified boolean;
  v_ship bigint;
  v_errors text := '';
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_mapped IS NULL THEN
    RAISE EXCEPTION 'pick a status' USING ERRCODE = '55000';
  END IF;

  SELECT courier_id, courier_status_raw, status_norm, status
    INTO v_courier, v_raw, v_norm, v_status
  FROM courier_status_reviews
  WHERE id = p_review_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'that unknown status is not on the list' USING ERRCODE = '55000';
  END IF;
  IF v_status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'that wording is already mapped' USING ERRCODE = '55000';
  END IF;

  SELECT mapped_status, is_verified
    INTO v_existing, v_verified
  FROM courier_status_map
  WHERE courier_id = v_courier
    AND status_norm = v_norm
    AND match_kind = 'exact';

  IF FOUND THEN
    IF NOT v_verified OR v_existing IS DISTINCT FROM p_mapped THEN
      RAISE EXCEPTION 'that wording is already mapped' USING ERRCODE = '55000';
    END IF;
  ELSE
    INSERT INTO courier_status_map (
      courier_id, courier_status_raw, mapped_status, match_kind, is_verified, notes
    ) VALUES (
      v_courier, v_raw, p_mapped, 'exact', true, 'Mapped from the unknown-status list.'
    );
  END IF;

  UPDATE shipment_tracking_events AS e
  SET mapped_status = p_mapped
  FROM shipments AS s
  WHERE e.shipment_id = s.id
    AND s.courier_id = v_courier
    AND lower(btrim(e.courier_status_raw)) = v_norm
    AND e.mapped_status IS NULL;

  UPDATE courier_status_reviews
  SET
    status = 'mapped',
    mapped_status = p_mapped,
    resolved_by = p_actor,
    resolved_at = now()
  WHERE id = p_review_id;

  FOR v_ship IN
    SELECT DISTINCT e.shipment_id
    FROM shipment_tracking_events AS e
    JOIN shipments AS s ON s.id = e.shipment_id
    WHERE s.courier_id = v_courier
      AND lower(btrim(e.courier_status_raw)) = v_norm
      AND e.source = 'api'
      AND e.mapped_status = p_mapped
  LOOP
    BEGIN
      PERFORM apply_tracking_status(v_ship, p_actor);
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM ILIKE '%stock would go below 0%'
        OR SQLERRM ILIKE '%tracking cannot move an order%'
      THEN
        v_errors := v_errors || SQLERRM || E'\n';
      ELSE
        RAISE;
      END IF;
    END;
  END LOOP;

  RETURN NULLIF(btrim(v_errors), '');
END;
$$;

COMMENT ON FUNCTION map_unknown_courier_status(bigint, shipment_status, bigint) IS
  'Writes a verified courier-specific map row, fills events that were waiting, and applies spec 4.5. A stock block is reported and does not undo the map.';

-- Tracking pickup is spec D2: courier tracking that shows pickup dispatches
-- the order. The loadsheet path is unchanged.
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

COMMENT ON FUNCTION order_dispatch_requires_handover() IS
  'Confirmed becomes Dispatched only from a handed-over loadsheet, a hand delivery, or a tracking sync that already moved the parcel past booked.';
