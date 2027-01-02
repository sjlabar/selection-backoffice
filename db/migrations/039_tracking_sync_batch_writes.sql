-- Faster courier tracking writes for a high-latency database.
-- Plain Postgres. This migration does not call a courier.
--
-- The previous sync stored one tracking event per round-trip and applied each
-- shipment separately, then committed a whole account at once. On a remote
-- database that blew past Hostinger's 120-second request limit and saved
-- nothing. These functions keep the same event, review, and forward-only
-- apply rules, but accept a batch in one call.
--
-- courier_tracking_apply_reviews lists a parcel whose courier already reported
-- Delivered or Returned while the shipment or order did not move. The next
-- successful apply closes the row. Nothing here guesses a status.

CREATE FUNCTION record_api_tracking_events(
  p_shipment_id bigint[],
  p_event_at timestamptz[],
  p_raw text[],
  p_location text[],
  p_event_key text[],
  p_actor bigint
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
  THEN
    RAISE EXCEPTION 'tracking event arrays must be the same length' USING ERRCODE = '55000';
  END IF;

  FOR v_row IN
    SELECT *
    FROM unnest(p_shipment_id, p_event_at, p_raw, p_location, p_event_key)
      AS e(shipment_id, event_at, raw, location, event_key)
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

COMMENT ON FUNCTION record_api_tracking_events(bigint[], timestamptz[], text[], text[], text[], bigint) IS
  'Stores a batch of API tracking events. The same shipment and event_key is a duplicate. An unmapped wording opens or refreshes a review row.';

CREATE FUNCTION apply_tracking_status_many(
  p_shipment_ids bigint[],
  p_actor bigint
) RETURNS TABLE(shipment_id bigint, result text, error text)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_result text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_shipment_ids IS NULL THEN
    RETURN;
  END IF;

  FOREACH v_id IN ARRAY p_shipment_ids LOOP
    BEGIN
      v_result := apply_tracking_status(v_id, p_actor);
      shipment_id := v_id;
      result := v_result;
      error := NULL;
      RETURN NEXT;
    EXCEPTION WHEN OTHERS THEN
      shipment_id := v_id;
      result := NULL;
      error := SQLERRM;
      RETURN NEXT;
    END;
  END LOOP;
END;
$$;

COMMENT ON FUNCTION apply_tracking_status_many(bigint[], bigint) IS
  'Applies tracking status for each shipment. One failure is returned on that row and does not undo the others.';

CREATE TABLE courier_tracking_apply_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id bigint NOT NULL REFERENCES shipments (id),
  order_id bigint REFERENCES orders (id),
  cn text NOT NULL,
  courier_status_raw text,
  shipment_status shipment_status NOT NULL,
  order_status text,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,

  CONSTRAINT courier_tracking_apply_reviews_cn_not_blank CHECK (btrim(cn) <> ''),
  CONSTRAINT courier_tracking_apply_reviews_reason_not_blank CHECK (btrim(reason) <> ''),
  CONSTRAINT courier_tracking_apply_reviews_status CHECK (status IN ('open', 'resolved')),
  CONSTRAINT courier_tracking_apply_reviews_resolved CHECK (
    status = 'open' OR resolved_at IS NOT NULL
  )
);

CREATE UNIQUE INDEX courier_tracking_apply_reviews_open_ship_idx
  ON courier_tracking_apply_reviews (shipment_id)
  WHERE status = 'open';

CREATE INDEX courier_tracking_apply_reviews_open_idx
  ON courier_tracking_apply_reviews (last_seen_at)
  WHERE status = 'open';

COMMENT ON TABLE courier_tracking_apply_reviews IS
  'Parcels whose courier reported Delivered or Returned, but the shipment or order did not move. The next successful apply closes the row.';
