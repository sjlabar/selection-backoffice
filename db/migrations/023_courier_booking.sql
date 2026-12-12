-- Courier API booking and loadsheet. Plain Postgres. This migration does not call a courier.
--
-- booking_api_enabled is separate from api_enabled. Tracking can be on while
-- booking stays off, and the other way around. Both stay off until someone
-- turns that switch on. The credential prefix is still an environment variable
-- name, never the secret.
--
-- book_api_shipment stores the CN with booking_source api and leaves the order
-- Confirmed. Spec D2: Dispatched is still pickup / loadsheet handover.
-- cancel_booked_shipment is the local half of a cancel. The app calls it only
-- after the courier accepts the cancel. It does not change the order status.

ALTER TABLE courier_accounts
  ADD COLUMN booking_api_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE courier_accounts
  ADD CONSTRAINT courier_accounts_booking_ref CHECK (
    NOT booking_api_enabled
    OR (api_credential_ref IS NOT NULL AND btrim(api_credential_ref) <> '')
  );

COMMENT ON COLUMN courier_accounts.booking_api_enabled IS
  'API booking and loadsheet for this account. Default false. Independent of api_enabled (tracking).';
COMMENT ON CONSTRAINT courier_accounts_booking_ref ON courier_accounts IS
  'Booking stays off unless a credential prefix is named. The prefix is not the secret.';

COMMENT ON COLUMN couriers.api_supported IS
  'NULL means the merchant API is not verified. Booking stays off until booking_api_enabled is turned on.';

ALTER TABLE shipments DROP CONSTRAINT shipments_no_booking_ref;

ALTER TABLE shipments
  ADD COLUMN label_url text;

ALTER TABLE shipments
  ADD CONSTRAINT shipments_api_booking_ref CHECK (
    booking_source = 'api'
    OR (courier_booking_ref IS NULL AND label_url IS NULL)
  );

ALTER TABLE shipments
  ADD CONSTRAINT shipments_label_url_https CHECK (
    label_url IS NULL OR label_url ~ '^https://'
  );

COMMENT ON COLUMN shipments.courier_booking_ref IS
  'Courier booking id from an API book call. Empty for a CN typed by hand.';
COMMENT ON COLUMN shipments.label_url IS
  'HTTPS label returned by the courier. Empty when the API returns only a PDF or nothing; the slip is printed from our data.';
COMMENT ON CONSTRAINT shipments_api_booking_ref ON shipments IS
  'A booking id or label URL is stored only when booking_source is api.';

ALTER TABLE loadsheets
  ADD COLUMN courier_slip_url text;

ALTER TABLE loadsheets
  ADD CONSTRAINT loadsheets_slip_url_https CHECK (
    courier_slip_url IS NULL OR courier_slip_url ~ '^https://'
  );

COMMENT ON COLUMN loadsheets.courier_slip_url IS
  'HTTPS loadsheet slip returned by the courier. Empty when the loadsheet was typed here or the API returned only a PDF.';

CREATE TABLE courier_api_calls (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  courier_account_id bigint NOT NULL REFERENCES courier_accounts (id),
  shipment_id bigint REFERENCES shipments (id),
  action text NOT NULL,
  request_summary text NOT NULL,
  response_summary text NOT NULL,
  http_status integer,
  ok boolean NOT NULL,
  called_by bigint NOT NULL REFERENCES users (id),
  called_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT courier_api_calls_action CHECK (action IN ('book', 'cancel', 'loadsheet')),
  CONSTRAINT courier_api_calls_request_not_blank CHECK (btrim(request_summary) <> ''),
  CONSTRAINT courier_api_calls_response_not_blank CHECK (btrim(response_summary) <> ''),
  CONSTRAINT courier_api_calls_http CHECK (
    http_status IS NULL OR http_status BETWEEN 100 AND 599
  )
);

CREATE INDEX courier_api_calls_account_idx
  ON courier_api_calls (courier_account_id, called_at DESC, id DESC);

CREATE TRIGGER courier_api_calls_append_only
  BEFORE UPDATE OR DELETE ON courier_api_calls
  FOR EACH ROW
  EXECUTE FUNCTION reject_append_only_mutation();

COMMENT ON TABLE courier_api_calls IS
  'One row per courier book, cancel, or loadsheet HTTP call. The summary has no secret. Rows are not updated.';
COMMENT ON COLUMN courier_api_calls.request_summary IS
  'Method, host, path, and the fields we sent, with keys and passwords removed.';
COMMENT ON COLUMN courier_api_calls.response_summary IS
  'Courier response with secrets removed. A PDF body is not stored.';

CREATE FUNCTION book_api_shipment(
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
  IF v_account_courier IS DISTINCT FROM p_courier_id THEN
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

COMMENT ON FUNCTION book_api_shipment(bigint[], bigint, bigint, text, bigint, text, text, smallint, integer, text) IS
  'Stores an API CN and leaves every linked order Confirmed. COD is the sum of the orders. A duplicate CN is rejected.';

CREATE FUNCTION cancel_booked_shipment(
  p_shipment_id bigint,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status shipment_status;
  v_source shipment_booking_source;
  v_sheet bigint;
  v_sheet_status loadsheet_status;
  v_method delivery_method;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;

  SELECT status, booking_source, loadsheet_id, delivery_method
    INTO v_status, v_source, v_sheet, v_method
  FROM shipments
  WHERE id = p_shipment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'that parcel was not found' USING ERRCODE = '55000';
  END IF;
  IF v_method IS DISTINCT FROM 'courier' OR v_source IS DISTINCT FROM 'api' THEN
    RAISE EXCEPTION 'only an API booking can be cancelled here' USING ERRCODE = '55000';
  END IF;
  IF v_status IS DISTINCT FROM 'booked' THEN
    RAISE EXCEPTION 'only a booked parcel can be cancelled' USING ERRCODE = '55000';
  END IF;

  IF v_sheet IS NOT NULL THEN
    SELECT status INTO v_sheet_status FROM loadsheets WHERE id = v_sheet;
    IF v_sheet_status IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'this parcel is already on a handed-over loadsheet' USING ERRCODE = '55000';
    END IF;
  END IF;

  PERFORM set_config('selection.shipment_status_write', '1', true);
  BEGIN
    UPDATE shipments
    SET
      status = 'cancelled',
      cancelled_at = now(),
      loadsheet_id = NULL
    WHERE id = p_shipment_id;

    IF v_sheet IS NOT NULL THEN
      INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, reason, changed_by)
      VALUES (
        'shipments',
        p_shipment_id,
        'update',
        jsonb_build_object('loadsheet_id', v_sheet),
        jsonb_build_object('loadsheet_id', NULL),
        'removed from an open loadsheet when the API booking was cancelled',
        p_actor
      );
    END IF;

    UPDATE shipment_orders
    SET
      is_active = false,
      unlinked_at = now(),
      unlink_reason = 'booking cancelled before pickup'
    WHERE shipment_id = p_shipment_id
      AND is_active;

    PERFORM set_config('selection.shipment_status_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.shipment_status_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION cancel_booked_shipment(bigint, bigint) IS
  'Cancels a booked API parcel and unlinks the order. The order stays Confirmed. Call this only after the courier accepts the cancel.';
