-- Sonic and Trax are one courier. Confirmed by the owner on 23 Dec 2026.
-- Trax's merchant platform is sonic.pk. The Trax account is 002272.
--
-- The sonic row stays so old shipments, loadsheets, returns, and imports that
-- already point at it keep their foreign keys and their Sonic label. New picks
-- use Trax. sonic.alias_of_id points at Trax. Tracking and booking stay off.
-- This migration does not call a courier.

ALTER TABLE couriers
  ADD COLUMN alias_of_id bigint REFERENCES couriers (id);

ALTER TABLE couriers
  ADD CONSTRAINT couriers_alias_not_self CHECK (
    alias_of_id IS NULL OR alias_of_id <> id
  );

COMMENT ON COLUMN couriers.alias_of_id IS
  'When set, this row is another name for that courier. Sonic is an alias of Trax.';

UPDATE couriers AS sonic
SET
  alias_of_id = trax.id,
  cn_pattern = coalesce(sonic.cn_pattern, trax.cn_pattern),
  shopify_tracking_company = 'Trax',
  notes = 'Same courier as Trax. Merchant platform sonic.pk. Account 002272. Owner confirmation 23 Dec 2026. Old rows keep the Sonic label.'
FROM couriers AS trax
WHERE sonic.code = 'sonic'
  AND trax.code = 'trax';

UPDATE couriers
SET notes = 'Account 002272. Merchant platform sonic.pk. Sonic is the same courier. Owner confirmation 23 Dec 2026.'
WHERE code = 'trax';

CREATE FUNCTION canonical_courier_id(p_courier_id bigint) RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(c.alias_of_id, c.id)
  FROM couriers AS c
  WHERE c.id = p_courier_id;
$$;

COMMENT ON FUNCTION canonical_courier_id(bigint) IS
  'Trax for a Sonic row. Any other courier is unchanged.';

CREATE FUNCTION courier_ids_same_family(p_left bigint, p_right bigint) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT p_left IS NOT NULL
    AND p_right IS NOT NULL
    AND canonical_courier_id(p_left) = canonical_courier_id(p_right);
$$;

COMMENT ON FUNCTION courier_ids_same_family(bigint, bigint) IS
  'True when both ids are the same courier, including Sonic and Trax.';

-- A CN already stored on Sonic or Trax cannot be stored again on the other name.
-- Existing pairs, if any, stay. The older unique index still covers one courier_id.
CREATE FUNCTION shipments_reject_alias_cn() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.cn IS NULL OR NEW.courier_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM shipments AS s
    WHERE s.cn = NEW.cn
      AND s.id IS DISTINCT FROM NEW.id
      AND courier_ids_same_family(s.courier_id, NEW.courier_id)
      AND s.courier_id IS DISTINCT FROM NEW.courier_id
  ) THEN
    RAISE EXCEPTION 'duplicate key value violates unique constraint "shipments_courier_cn_key"'
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER shipments_reject_alias_cn
  BEFORE INSERT OR UPDATE OF courier_id, cn ON shipments
  FOR EACH ROW
  EXECUTE FUNCTION shipments_reject_alias_cn();

CREATE OR REPLACE FUNCTION shipments_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  courier_active boolean;
  sheet_courier bigint;
  sheet_status loadsheet_status;
BEGIN
  IF NEW.courier_id IS NOT NULL AND (
    TG_OP = 'INSERT' OR NEW.courier_id IS DISTINCT FROM OLD.courier_id
  ) THEN
    SELECT is_active INTO courier_active FROM couriers WHERE id = NEW.courier_id;
    IF courier_active IS NOT TRUE THEN
      RAISE EXCEPTION 'this courier cannot be picked'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NEW.courier_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM courier_accounts AS a
    WHERE a.id = NEW.courier_account_id
      AND courier_ids_same_family(a.courier_id, NEW.courier_id)
  ) THEN
    RAISE EXCEPTION 'that account is not for this courier'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.status IS DISTINCT FROM 'booked'
     AND current_setting('selection.shipment_status_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'a shipment starts as booked'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
    IF current_setting('selection.shipment_status_write', true) IS DISTINCT FROM '1' THEN
      RAISE EXCEPTION 'shipments.status changes only through handover or a courier status'
        USING ERRCODE = '55000';
    END IF;
    IF NOT shipment_status_moves_forward(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'shipment status cannot move from % to %', OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND (
    NEW.picked_up_at IS DISTINCT FROM OLD.picked_up_at
    OR NEW.returned_at IS DISTINCT FROM OLD.returned_at
    OR NEW.delivered_at IS DISTINCT FROM OLD.delivered_at
    OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
  ) AND current_setting('selection.shipment_status_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'shipment times change only through handover or a courier status'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.loadsheet_id IS NOT NULL AND (
    TG_OP = 'INSERT' OR NEW.loadsheet_id IS DISTINCT FROM OLD.loadsheet_id
  ) THEN
    IF current_setting('selection.loadsheet_edit', true) IS DISTINCT FROM '1' THEN
      RAISE EXCEPTION 'a shipment joins a loadsheet only through the loadsheet functions'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.delivery_method = 'hand_delivered' THEN
      RAISE EXCEPTION 'a hand delivery is not put on a courier loadsheet'
        USING ERRCODE = '55000';
    END IF;
    SELECT l.courier_id, l.status
      INTO sheet_courier, sheet_status
    FROM loadsheets AS l
    WHERE l.id = NEW.loadsheet_id;
    IF NOT courier_ids_same_family(sheet_courier, NEW.courier_id) THEN
      RAISE EXCEPTION 'shipment courier does not match the loadsheet'
        USING ERRCODE = '55000';
    END IF;
    IF sheet_status IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'loadsheet is closed'
        USING ERRCODE = '55000';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.loadsheet_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM loadsheets AS l
      WHERE l.id = OLD.loadsheet_id AND l.status <> 'open'
    ) THEN
      RAISE EXCEPTION 'loadsheet is closed'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NEW.cn_pending AND EXISTS (
    SELECT 1
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id
    WHERE so.shipment_id = NEW.id
      AND so.is_active
      AND o.payment_mode <> 'bank_prepaid'
  ) THEN
    RAISE EXCEPTION 'CN baad mein is only for prepaid orders'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION loadsheets_guard_status() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.courier_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM courier_accounts AS a
    WHERE a.id = NEW.courier_account_id
      AND courier_ids_same_family(a.courier_id, NEW.courier_id)
  ) THEN
    RAISE EXCEPTION 'that account is not for this courier'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
    IF current_setting('selection.dispatch_handover', true) IS DISTINCT FROM '1' THEN
      RAISE EXCEPTION 'a loadsheet is handed over only through hand_over_loadsheet'
        USING ERRCODE = '55000';
    END IF;
    IF OLD.status <> 'open' THEN
      RAISE EXCEPTION 'loadsheet is closed'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION add_shipments_to_loadsheet(
  p_loadsheet_id bigint,
  p_shipment_ids bigint[],
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status loadsheet_status;
  v_courier bigint;
  v_shipment_id bigint;
  v_old_sheet bigint;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_shipment_ids IS NULL OR cardinality(p_shipment_ids) = 0 THEN
    RAISE EXCEPTION 'pick at least one parcel' USING ERRCODE = '55000';
  END IF;

  SELECT status, courier_id
    INTO v_status, v_courier
  FROM loadsheets
  WHERE id = p_loadsheet_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'loadsheet % does not exist', p_loadsheet_id USING ERRCODE = '55000';
  END IF;
  IF v_status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'loadsheet is closed' USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('selection.loadsheet_edit', '1', true);
  BEGIN
    FOREACH v_shipment_id IN ARRAY p_shipment_ids LOOP
      SELECT loadsheet_id INTO v_old_sheet
      FROM shipments
      WHERE id = v_shipment_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'shipment % does not exist', v_shipment_id USING ERRCODE = '55000';
      END IF;
      IF EXISTS (
        SELECT 1 FROM shipments
        WHERE id = v_shipment_id AND delivery_method = 'hand_delivered'
      ) THEN
        RAISE EXCEPTION 'a hand delivery is not put on a courier loadsheet'
          USING ERRCODE = '55000';
      END IF;

      UPDATE shipments
      SET loadsheet_id = p_loadsheet_id
      WHERE id = v_shipment_id
        AND status = 'booked'
        AND delivery_method = 'courier'
        AND courier_ids_same_family(courier_id, v_courier);

      IF NOT FOUND THEN
        RAISE EXCEPTION 'only a booked parcel for this courier can join the loadsheet'
          USING ERRCODE = '55000';
      END IF;

      IF v_old_sheet IS NOT NULL AND v_old_sheet IS DISTINCT FROM p_loadsheet_id THEN
        INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, reason, changed_by)
        VALUES (
          'shipments',
          v_shipment_id,
          'update',
          jsonb_build_object('loadsheet_id', v_old_sheet),
          jsonb_build_object('loadsheet_id', p_loadsheet_id),
          'moved to another open loadsheet',
          p_actor
        );
      END IF;
    END LOOP;
    PERFORM set_config('selection.loadsheet_edit', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.loadsheet_edit', '', true);
    RAISE;
  END;
END;
$$;

CREATE OR REPLACE FUNCTION book_api_shipment(
  p_order_ids bigint[],
  p_courier_id bigint,
  p_courier_account_id bigint,
  p_cn_raw text,
  p_actor bigint,
  p_courier_booking_ref text,
  p_label_url text,
  p_pieces smallint DEFAULT 1,
  p_weight_grams integer DEFAULT NULL,
  p_destination_city text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_account_courier bigint;
  v_active boolean;
  v_booking boolean;
  v_label text;
  v_ref text;
BEGIN
  IF p_courier_account_id IS NULL THEN
    RAISE EXCEPTION 'pick a courier account' USING ERRCODE = '55000';
  END IF;
  IF normalize_cn(p_cn_raw) IS NULL THEN
    RAISE EXCEPTION 'the courier did not return a CN' USING ERRCODE = '55000';
  END IF;

  SELECT courier_id, is_active, booking_api_enabled
    INTO v_account_courier, v_active, v_booking
  FROM courier_accounts
  WHERE id = p_courier_account_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'pick a courier account' USING ERRCODE = '55000';
  END IF;
  IF NOT courier_ids_same_family(v_account_courier, p_courier_id) THEN
    RAISE EXCEPTION 'that account is not for this courier' USING ERRCODE = '55000';
  END IF;
  IF v_active IS NOT TRUE THEN
    RAISE EXCEPTION 'that account is not active' USING ERRCODE = '55000';
  END IF;
  IF v_booking IS NOT TRUE THEN
    RAISE EXCEPTION 'booking API is off for this account' USING ERRCODE = '55000';
  END IF;

  v_id := book_shipment(
    p_order_ids,
    'courier',
    p_courier_id,
    p_courier_account_id,
    p_cn_raw,
    false,
    NULL,
    p_actor,
    p_pieces,
    p_weight_grams,
    p_destination_city,
    NULL
  );

  v_ref := NULLIF(btrim(coalesce(p_courier_booking_ref, '')), '');
  v_label := NULLIF(btrim(coalesce(p_label_url, '')), '');
  IF v_label IS NOT NULL AND v_label !~ '^https://' THEN
    v_label := NULL;
  END IF;

  UPDATE shipments
  SET
    booking_source = 'api',
    courier_booking_ref = v_ref,
    label_url = v_label
  WHERE id = v_id;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION map_courier_status(p_courier_id bigint, p_raw text)
RETURNS shipment_status
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT m.mapped_status
  FROM courier_status_map AS m
  WHERE m.is_verified
    AND (
      m.courier_id = canonical_courier_id(p_courier_id)
      OR m.courier_id = p_courier_id
      OR m.courier_id IS NULL
    )
    AND (
      (m.match_kind = 'exact' AND m.status_norm = lower(btrim(p_raw)))
      OR (
        m.match_kind = 'prefix'
        AND length(btrim(m.courier_status_raw)) > 0
        AND lower(btrim(p_raw)) LIKE lower(m.courier_status_raw) || '%'
      )
    )
  ORDER BY
    (m.courier_id IS NOT DISTINCT FROM canonical_courier_id(p_courier_id)) DESC,
    (m.courier_id IS NOT DISTINCT FROM p_courier_id) DESC,
    (m.match_kind = 'exact') DESC,
    length(m.status_norm) DESC,
    m.id
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION record_api_tracking_event(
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

  SELECT canonical_courier_id(s.courier_id), s.cn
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

CREATE OR REPLACE FUNCTION map_unknown_courier_status(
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

  v_courier := canonical_courier_id(v_courier);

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
    AND courier_ids_same_family(s.courier_id, v_courier)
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
    WHERE courier_ids_same_family(s.courier_id, v_courier)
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

CREATE OR REPLACE FUNCTION record_return_scan(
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
      AND courier_ids_same_family(s.courier_id, p_courier_id);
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
    AND c.alias_of_id IS NULL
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

-- Sonic parcels with no account use Trax 002272. Tracking and booking stay off.
UPDATE shipments AS s
SET courier_account_id = a.id
FROM couriers AS sonic
JOIN couriers AS trax ON trax.code = 'trax'
JOIN courier_accounts AS a ON a.courier_id = trax.id AND a.account_no = '002272' AND a.is_active
WHERE sonic.code = 'sonic'
  AND s.courier_id = sonic.id
  AND s.courier_account_id IS NULL
  AND s.delivery_method = 'courier';

CREATE OR REPLACE VIEW settlements_delivered_not_paid AS
SELECT
  s.id AS shipment_id,
  s.cn,
  c.name AS courier,
  s.delivered_at,
  min(o.order_date) AS order_date,
  COALESCE(s.delivered_at::date, min(o.order_date)) AS aging_from_date,
  (s.delivered_at IS NULL) AS aging_from_order_date,
  (now()::date - COALESCE(s.delivered_at::date, min(o.order_date))) AS days_waiting,
  (
    (now()::date - COALESCE(s.delivered_at::date, min(o.order_date)))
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
GROUP BY s.id, c.name;
