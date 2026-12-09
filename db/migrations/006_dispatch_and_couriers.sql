-- Dispatch, CN, and couriers (05), Phase 1 step 3.
-- Plain Postgres. No extensions. No courier API calls.
--
-- An order becomes Dispatched only when a loadsheet is handed over, or when a
-- hand delivery is handed over. Booking a CN does not change the order.
-- Prepaid orders may be handed over with cn_pending. COD orders may not.
-- A courier Returned sets orders.courier_returned_at and leaves the order
-- Dispatched. Stock and the warehouse return scan are later steps.
--
-- Not in this migration, on purpose:
--   courier_charge_rules (estimates for courier payments, item 7)
--   shipment_tracking_events and courier_status_map (tracking inbox; Phase 1
--   types the CN by hand, and the Returned rule is mark_courier_returned)
-- The Leopards non-COD account number is not known, so it is not seeded.

CREATE TYPE courier_account_type AS ENUM ('cod', 'non_cod', 'mixed');

CREATE TYPE delivery_method AS ENUM ('courier', 'hand_delivered');

CREATE TYPE shipment_status AS ENUM (
  'booked',
  'picked_up',
  'in_transit',
  'out_for_delivery',
  'delivered',
  'returned',
  'cancelled',
  'lost'
);

CREATE TYPE shipment_booking_source AS ENUM ('manual_portal', 'import', 'api');

CREATE TYPE loadsheet_status AS ENUM ('open', 'handed_over', 'cancelled');

-- Trim, drop a leading apostrophe, drop spaces, upper-case.
-- Empty becomes NULL. The unique key stores this value.
CREATE FUNCTION normalize_cn(raw text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(
    upper(
      regexp_replace(
        regexp_replace(btrim(coalesce(raw, '')), '^[''‘’]+', ''),
        '[[:space:]]',
        '',
        'g'
      )
    ),
    ''
  );
$$;

COMMENT ON FUNCTION normalize_cn(text) IS
  'CN as stored: trimmed, leading apostrophe removed, spaces removed, upper-case.';

-- Later events may skip a step. They may not move backwards.
-- Cancelled is only before pickup. lost is kept for a later claim step.
CREATE FUNCTION shipment_status_moves_forward(
  from_status shipment_status,
  to_status shipment_status
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE from_status
    WHEN 'booked' THEN to_status IN ('picked_up', 'in_transit', 'out_for_delivery', 'cancelled')
    WHEN 'picked_up' THEN to_status IN ('in_transit', 'out_for_delivery', 'delivered', 'returned', 'lost')
    WHEN 'in_transit' THEN to_status IN ('out_for_delivery', 'delivered', 'returned', 'lost')
    WHEN 'out_for_delivery' THEN to_status IN ('delivered', 'returned', 'lost')
    ELSE false
  END;
$$;

CREATE TABLE couriers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL,
  name text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  cn_pattern text,
  shopify_tracking_company text,
  api_supported boolean,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT couriers_code_key UNIQUE (code),
  CONSTRAINT couriers_name_key UNIQUE (name),
  CONSTRAINT couriers_code_format CHECK (code ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT couriers_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT couriers_no_other CHECK (lower(btrim(name)) <> 'other' AND code <> 'other')
);

COMMENT ON TABLE couriers IS
  'Allowed couriers. There is no Other row. Inactive couriers cannot be picked for a new booking.';
COMMENT ON COLUMN couriers.cn_pattern IS
  'Warning only. A CN that does not match can still be saved.';
COMMENT ON COLUMN couriers.api_supported IS
  'NULL means not verified. No courier API is called in Phase 1.';

-- Sonic is active: shipments have started (D1, 9 Dec 2026).
INSERT INTO couriers (code, name, is_active, cn_pattern, shopify_tracking_company, notes) VALUES
  ('mnp', 'M&P', true, '^[0-9]{15}$', 'M&P', 'COD only (plan).'),
  (
    'leopards',
    'Leopards',
    true,
    '^MX[0-9]{10}$',
    'Leopards',
    'COD and non-COD. Second account MX01 is Multan pickup. The non-COD account number is not known yet.'
  ),
  ('tcs', 'TCS', true, '^[0-9]{12}$', 'TCS', NULL),
  ('postex', 'PostEx', true, '^[0-9]{14}$', 'PostEx', 'The sheet also spells this Postex.'),
  ('trax', 'Trax', true, '^[0-9]{14,15}$', 'Trax', 'Used sometimes. 14 or 15 digits.'),
  ('sonic', 'Sonic', true, NULL, 'Sonic', 'Active. Sonic shipments have started.');

CREATE TABLE courier_accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  courier_id bigint NOT NULL REFERENCES couriers (id),
  account_no text NOT NULL,
  account_name text,
  account_type courier_account_type NOT NULL DEFAULT 'cod',
  pickup_city text,
  cn_prefix text,
  is_active boolean NOT NULL DEFAULT true,
  api_enabled boolean NOT NULL DEFAULT false,
  api_credential_ref text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT courier_accounts_no_key UNIQUE (courier_id, account_no),
  CONSTRAINT courier_accounts_no_not_blank CHECK (btrim(account_no) <> ''),
  CONSTRAINT courier_accounts_api_off CHECK (
    NOT api_enabled AND api_credential_ref IS NULL
  )
);

COMMENT ON TABLE courier_accounts IS
  'One merchant account at a courier. api_enabled stays false until Phase 4.';
COMMENT ON CONSTRAINT courier_accounts_api_off ON courier_accounts IS
  'Phase 1 has no courier API credentials and no API booking.';

INSERT INTO courier_accounts (
  courier_id, account_no, account_name, account_type, pickup_city, cn_prefix, notes
)
SELECT
  c.id,
  v.account_no,
  v.account_name,
  v.account_type::courier_account_type,
  v.pickup_city,
  v.cn_prefix,
  v.notes
FROM (
  VALUES
    (
      'mnp',
      '18A675',
      NULL::text,
      'cod',
      NULL::text,
      NULL::text,
      'Account named on the orders sheet.'
    ),
    (
      'leopards',
      '203628',
      'SELECTION.PK NEW',
      'cod',
      NULL::text,
      'MX75',
      'Account on the Leopards loadsheet. Non-COD account number is not known yet.'
    ),
    (
      'leopards',
      'MX01',
      'Leopards Multan pickup',
      'cod',
      'Multan',
      'MX01',
      'Second Leopards account. Pending Tasks named the Multan pickup MX01.'
    )
) AS v(code, account_no, account_name, account_type, pickup_city, cn_prefix, notes)
JOIN couriers AS c ON c.code = v.code;

-- Acting user for dispatch writes until sign-in exists (W1). Not example data.
INSERT INTO users (email, display_name, role_id, kind, notes)
SELECT
  'dispatch.placeholder@selection.pk',
  'Dispatch placeholder',
  id,
  'person',
  'Placeholder acting user until sign-in exists. Not a real person.'
FROM roles
WHERE code = 'warehouse';

CREATE TABLE loadsheets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  loadsheet_no text NOT NULL,
  courier_id bigint NOT NULL REFERENCES couriers (id),
  courier_account_id bigint REFERENCES courier_accounts (id),
  courier_challan_no text,
  status loadsheet_status NOT NULL DEFAULT 'open',
  pickup_at timestamptz,
  printed_at timestamptz,
  handed_over_to text,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT loadsheets_no_key UNIQUE (loadsheet_no),
  CONSTRAINT loadsheets_no_format CHECK (
    loadsheet_no ~ '^LS-[0-9]{6}-[0-9]{2,}$'
    OR loadsheet_no ~ '^LS-EX-[0-9]+$'
  ),
  CONSTRAINT loadsheets_challan_not_blank CHECK (
    courier_challan_no IS NULL OR btrim(courier_challan_no) <> ''
  ),
  CONSTRAINT loadsheets_handover_fields CHECK (
    status <> 'handed_over'
    OR (
      pickup_at IS NOT NULL
      AND handed_over_to IS NOT NULL
      AND btrim(handed_over_to) <> ''
    )
  )
);

CREATE UNIQUE INDEX loadsheets_challan_key
  ON loadsheets (courier_id, courier_challan_no)
  WHERE courier_challan_no IS NOT NULL;

CREATE FUNCTION reject_kept_row_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION '% rows are not deleted', TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER loadsheets_reject_delete
  BEFORE DELETE ON loadsheets
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

CREATE FUNCTION loadsheets_guard_status() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.courier_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM courier_accounts AS a
    WHERE a.id = NEW.courier_account_id
      AND a.courier_id = NEW.courier_id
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

CREATE TRIGGER loadsheets_guard_account
  BEFORE INSERT OR UPDATE ON loadsheets
  FOR EACH ROW
  EXECUTE FUNCTION loadsheets_guard_status();

COMMENT ON TABLE loadsheets IS
  'One handover batch for one courier. Handed over is what sets the orders to Dispatched.';
COMMENT ON COLUMN loadsheets.loadsheet_no IS
  'Our number, LS-YYMMDD-NN. LS-EX- numbers are example rows only.';

CREATE FUNCTION next_loadsheet_no(p_on date) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prefix text;
  v_n integer;
BEGIN
  v_prefix := 'LS-' || to_char(p_on, 'YYMMDD') || '-';
  PERFORM pg_advisory_xact_lock(hashtext('loadsheet:' || v_prefix)::bigint);
  SELECT coalesce(max((substring(loadsheet_no FROM length(v_prefix) + 1))::integer), 0) + 1
    INTO v_n
  FROM loadsheets
  WHERE loadsheet_no ~ ('^' || v_prefix || '[0-9]+$');
  RETURN v_prefix || lpad(v_n::text, 2, '0');
END;
$$;

COMMENT ON FUNCTION next_loadsheet_no(date) IS
  'Next LS-YYMMDD-NN for that Asia/Karachi date. Example LS-EX numbers are ignored.';

CREATE TABLE shipments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_method delivery_method NOT NULL DEFAULT 'courier',
  courier_id bigint REFERENCES couriers (id),
  courier_account_id bigint REFERENCES courier_accounts (id),
  cn text,
  cn_raw text,
  status shipment_status NOT NULL DEFAULT 'booked',
  booking_source shipment_booking_source NOT NULL DEFAULT 'manual_portal',
  booked_at timestamptz NOT NULL DEFAULT now(),
  picked_up_at timestamptz,
  delivered_at timestamptz,
  returned_at timestamptz,
  cancelled_at timestamptz,
  pieces smallint NOT NULL DEFAULT 1,
  weight_grams integer,
  cod_amount numeric(12, 2) NOT NULL DEFAULT 0,
  destination_city text,
  service_type text,
  replaces_shipment_id bigint REFERENCES shipments (id),
  rebook_reason text,
  loadsheet_id bigint REFERENCES loadsheets (id),
  courier_booking_ref text,
  last_tracking_sync_at timestamptz,
  hand_delivered_note text,
  cn_pending boolean NOT NULL DEFAULT false,
  cn_added_at timestamptz,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT shipments_courier_cn CHECK (
    (
      delivery_method = 'courier'
      AND courier_id IS NOT NULL
      AND cn IS NOT NULL
      AND btrim(cn) <> ''
      AND NOT cn_pending
      AND hand_delivered_note IS NULL
    )
    OR (
      delivery_method = 'courier'
      AND courier_id IS NOT NULL
      AND cn IS NULL
      AND cn_pending
      AND hand_delivered_note IS NULL
    )
    OR (
      delivery_method = 'hand_delivered'
      AND courier_id IS NULL
      AND courier_account_id IS NULL
      AND cn IS NULL
      AND NOT cn_pending
      AND hand_delivered_note IS NOT NULL
      AND btrim(hand_delivered_note) <> ''
      AND loadsheet_id IS NULL
    )
  ),
  CONSTRAINT shipments_cod_nonneg CHECK (cod_amount >= 0),
  CONSTRAINT shipments_pieces_positive CHECK (pieces > 0),
  CONSTRAINT shipments_weight_pos CHECK (weight_grams IS NULL OR weight_grams > 0),
  CONSTRAINT shipments_rebook_not_self CHECK (
    replaces_shipment_id IS NULL OR replaces_shipment_id <> id
  ),
  CONSTRAINT shipments_rebook_reason CHECK (
    replaces_shipment_id IS NULL OR (
      rebook_reason IS NOT NULL AND btrim(rebook_reason) <> ''
    )
  ),
  CONSTRAINT shipments_cn_added CHECK (cn_added_at IS NULL OR cn IS NOT NULL),
  CONSTRAINT shipments_no_booking_ref CHECK (
    courier_booking_ref IS NULL AND last_tracking_sync_at IS NULL
  )
);

-- One CN per courier, including cancelled and rebooked rows.
-- Import does not catch this index: duplicates go to shipment_cn_review instead.
CREATE UNIQUE INDEX shipments_courier_cn_key
  ON shipments (courier_id, cn)
  WHERE cn IS NOT NULL;

CREATE INDEX shipments_status_booked_idx ON shipments (status, booked_at);
CREATE INDEX shipments_cn_idx ON shipments (cn);
CREATE INDEX shipments_loadsheet_idx ON shipments (loadsheet_id);

CREATE TRIGGER shipments_set_updated_at
  BEFORE UPDATE ON shipments
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER shipments_reject_delete
  BEFORE DELETE ON shipments
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

CREATE FUNCTION shipments_guard() RETURNS trigger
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
      AND a.courier_id = NEW.courier_id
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
    IF sheet_courier IS DISTINCT FROM NEW.courier_id THEN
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

CREATE TRIGGER shipments_guard
  BEFORE INSERT OR UPDATE ON shipments
  FOR EACH ROW
  EXECUTE FUNCTION shipments_guard();

COMMENT ON TABLE shipments IS
  'One parcel. Booking leaves the order Confirmed. Handover sets Dispatched. Rows are not deleted.';
COMMENT ON COLUMN shipments.cn IS
  'normalize_cn output. Unique per courier, including cancelled shipments.';
COMMENT ON COLUMN shipments.cn_pending IS
  'Prepaid only. The order may be Dispatched before the CN is typed. cn_added_at is when it was.';
COMMENT ON COLUMN shipments.hand_delivered_note IS
  'Required for hand delivery. Who delivered it.';
COMMENT ON COLUMN shipments.weight_grams IS
  'Loadsheet weight. The sample 500.00 is stored as 500 grams until the unit is confirmed.';
COMMENT ON COLUMN shipments.courier_booking_ref IS
  'Unused in Phase 1. Courier APIs are Phase 4.';
COMMENT ON CONSTRAINT shipments_no_booking_ref ON shipments IS
  'Phase 1 does not store courier API booking ids or tracking sync times.';

CREATE TABLE shipment_orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id bigint NOT NULL REFERENCES shipments (id),
  order_id bigint NOT NULL REFERENCES orders (id),
  is_active boolean NOT NULL DEFAULT true,
  linked_by bigint REFERENCES users (id),
  linked_at timestamptz NOT NULL DEFAULT now(),
  unlinked_at timestamptz,
  unlink_reason text,

  CONSTRAINT shipment_orders_pair_key UNIQUE (shipment_id, order_id),
  CONSTRAINT shipment_orders_unlink CHECK (is_active OR unlinked_at IS NOT NULL)
);

CREATE UNIQUE INDEX shipment_orders_one_active_per_order
  ON shipment_orders (order_id)
  WHERE is_active;

CREATE INDEX shipment_orders_shipment_idx ON shipment_orders (shipment_id);

CREATE TRIGGER shipment_orders_reject_delete
  BEFORE DELETE ON shipment_orders
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

CREATE FUNCTION shipment_orders_guard() RETURNS trigger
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
  IF deleted_at IS NOT NULL OR current_status IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'only a confirmed order can be booked'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER shipment_orders_guard
  BEFORE INSERT OR UPDATE ON shipment_orders
  FOR EACH ROW
  EXECUTE FUNCTION shipment_orders_guard();

COMMENT ON TABLE shipment_orders IS
  'Which orders are in the parcel. One active shipment per order. One parcel may hold sibling orders.';

-- A prepaid booking cannot be turned into COD while the CN is still blank.
CREATE FUNCTION orders_cod_needs_cn() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.payment_mode = 'cod' AND (
    TG_OP = 'INSERT' OR NEW.payment_mode IS DISTINCT FROM OLD.payment_mode
  ) AND EXISTS (
    SELECT 1
    FROM shipment_orders AS so
    JOIN shipments AS s ON s.id = so.shipment_id
    WHERE so.order_id = NEW.id
      AND so.is_active
      AND s.cn_pending
  ) THEN
    RAISE EXCEPTION 'CN baad mein is only for prepaid orders'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_cod_needs_cn
  BEFORE INSERT OR UPDATE OF payment_mode ON orders
  FOR EACH ROW
  EXECUTE FUNCTION orders_cod_needs_cn();

-- Import parks a duplicate, an unknown courier, or a CN with no courier here.
-- It does not insert a second shipments row, so the unique CN key is not hit.
CREATE TABLE shipment_cn_review (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  courier_id bigint REFERENCES couriers (id),
  cn text,
  cn_raw text,
  order_ref text,
  reason text NOT NULL,
  source text NOT NULL DEFAULT 'import',
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT shipment_cn_review_reason CHECK (
    reason IN ('duplicate_cn', 'unknown_courier', 'cn_without_courier')
  ),
  CONSTRAINT shipment_cn_review_source CHECK (source IN ('import', 'manual'))
);

CREATE INDEX shipment_cn_review_cn_idx ON shipment_cn_review (courier_id, cn);

COMMENT ON TABLE shipment_cn_review IS
  'Import review list for duplicate CNs and courier values that are not in couriers. Inserting here does not create a shipment.';

CREATE FUNCTION flag_cn_for_review(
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
  IF p_reason NOT IN ('duplicate_cn', 'unknown_courier', 'cn_without_courier') THEN
    RAISE EXCEPTION 'review reason must be duplicate_cn, unknown_courier, or cn_without_courier'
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
  IF v_courier_id IS NULL AND v_cn IS NULL THEN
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
  'Park a sheet CN on the review list. Does not insert shipments, so a duplicate does not fail the load.';

CREATE VIEW shipments_booked_not_picked_up AS
SELECT
  s.id AS shipment_id,
  s.cn,
  s.cn_pending,
  s.delivery_method,
  s.hand_delivered_note,
  c.name AS courier,
  c.code AS courier_code,
  s.booked_at,
  now() - s.booked_at AS waiting,
  array_agg(o.order_no ORDER BY o.order_no) FILTER (WHERE o.id IS NOT NULL) AS order_nos
FROM shipments AS s
LEFT JOIN couriers AS c ON c.id = s.courier_id
LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
LEFT JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
WHERE s.status = 'booked'
GROUP BY s.id, c.name, c.code;

COMMENT ON VIEW shipments_booked_not_picked_up IS
  'Booked parcels still in the warehouse. Booking alone does not dispatch the order.';

CREATE VIEW shipments_cn_pending AS
SELECT
  s.id AS shipment_id,
  s.courier_id,
  c.name AS courier,
  c.code AS courier_code,
  c.cn_pattern,
  s.status AS shipment_status,
  s.booked_at,
  s.picked_up_at,
  array_agg(o.order_no ORDER BY o.order_no) AS order_nos
FROM shipments AS s
JOIN couriers AS c ON c.id = s.courier_id
JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
WHERE s.cn_pending
  AND s.status <> 'cancelled'
GROUP BY s.id, c.id;

COMMENT ON VIEW shipments_cn_pending IS
  'Prepaid parcels whose CN is still blank, booked or already dispatched.';

-- Confirmed → Dispatched is refused unless hand_over_loadsheet or
-- hand_over_hand_delivery set selection.dispatch_handover and the parcel
-- already qualifies. The opening history row of an import is not a handover.
CREATE FUNCTION order_dispatch_requires_handover() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  ready boolean;
BEGIN
  IF NEW.to_status IS DISTINCT FROM 'dispatched' OR NEW.from_status IS NULL THEN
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

CREATE TRIGGER order_status_history_dispatch_guard
  BEFORE INSERT ON order_status_history
  FOR EACH ROW
  EXECUTE FUNCTION order_dispatch_requires_handover();

CREATE FUNCTION book_shipment(
  p_order_ids bigint[],
  p_delivery_method delivery_method,
  p_courier_id bigint,
  p_courier_account_id bigint,
  p_cn_raw text,
  p_cn_pending boolean,
  p_hand_note text,
  p_actor bigint,
  p_pieces smallint DEFAULT 1,
  p_weight_grams integer DEFAULT NULL,
  p_destination_city text DEFAULT NULL,
  p_booked_at timestamptz DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_cn text;
  v_id bigint;
  v_cod numeric(12, 2);
  v_city text;
  v_count integer;
  v_confirmed integer;
  v_cod_orders integer;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_order_ids IS NULL OR cardinality(p_order_ids) = 0 THEN
    RAISE EXCEPTION 'pick at least one order' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_order_ids) AS order_id WHERE order_id IS NULL) THEN
    RAISE EXCEPTION 'pick at least one order' USING ERRCODE = '55000';
  END IF;
  IF (
    SELECT count(DISTINCT order_id) FROM unnest(p_order_ids) AS order_id
  ) <> cardinality(p_order_ids) THEN
    RAISE EXCEPTION 'the same order was picked twice' USING ERRCODE = '55000';
  END IF;

  PERFORM 1 FROM orders WHERE id = ANY (p_order_ids) FOR UPDATE;

  SELECT
    count(*),
    count(*) FILTER (WHERE status = 'confirmed' AND deleted_at IS NULL),
    count(*) FILTER (WHERE payment_mode = 'cod')
  INTO v_count, v_confirmed, v_cod_orders
  FROM orders
  WHERE id = ANY (p_order_ids);

  IF v_count <> cardinality(p_order_ids) OR v_confirmed <> cardinality(p_order_ids) THEN
    RAISE EXCEPTION 'only a confirmed order can be booked' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM shipment_orders
    WHERE order_id = ANY (p_order_ids) AND is_active
  ) THEN
    RAISE EXCEPTION 'an order already has an active shipment' USING ERRCODE = '55000';
  END IF;

  v_cn := normalize_cn(p_cn_raw);

  IF p_delivery_method = 'hand_delivered' THEN
    IF p_courier_id IS NOT NULL
       OR p_courier_account_id IS NOT NULL
       OR v_cn IS NOT NULL
       OR coalesce(p_cn_pending, false) THEN
      RAISE EXCEPTION 'hand delivery has no courier and no CN' USING ERRCODE = '55000';
    END IF;
    IF p_hand_note IS NULL OR btrim(p_hand_note) = '' THEN
      RAISE EXCEPTION 'hand delivery needs a note' USING ERRCODE = '55000';
    END IF;
  ELSE
    IF p_courier_id IS NULL THEN
      RAISE EXCEPTION 'pick a courier' USING ERRCODE = '55000';
    END IF;
    IF coalesce(p_cn_pending, false) THEN
      IF v_cn IS NOT NULL THEN
        RAISE EXCEPTION 'a pending CN is blank until it is typed in' USING ERRCODE = '55000';
      END IF;
      IF v_cod_orders > 0 THEN
        RAISE EXCEPTION 'CN baad mein is only for prepaid orders' USING ERRCODE = '55000';
      END IF;
    ELSIF v_cn IS NULL THEN
      IF v_cod_orders > 0 THEN
        RAISE EXCEPTION 'a COD order needs a CN' USING ERRCODE = '55000';
      END IF;
      RAISE EXCEPTION 'a prepaid order needs a CN, or tick CN baad mein' USING ERRCODE = '55000';
    END IF;
  END IF;

  SELECT coalesce(sum(cod_amount), 0), min(ship_city)
    INTO v_cod, v_city
  FROM orders
  WHERE id = ANY (p_order_ids);

  INSERT INTO shipments (
    delivery_method,
    courier_id,
    courier_account_id,
    cn,
    cn_raw,
    status,
    booking_source,
    booked_at,
    pieces,
    weight_grams,
    cod_amount,
    destination_city,
    hand_delivered_note,
    cn_pending,
    created_by
  ) VALUES (
    p_delivery_method,
    CASE WHEN p_delivery_method = 'hand_delivered' THEN NULL ELSE p_courier_id END,
    CASE WHEN p_delivery_method = 'hand_delivered' THEN NULL ELSE p_courier_account_id END,
    v_cn,
    CASE WHEN v_cn IS NULL THEN NULL ELSE btrim(p_cn_raw) END,
    'booked',
    'manual_portal',
    coalesce(p_booked_at, now()),
    coalesce(p_pieces, 1),
    p_weight_grams,
    v_cod,
    coalesce(NULLIF(btrim(coalesce(p_destination_city, '')), ''), v_city),
    CASE
      WHEN p_delivery_method = 'hand_delivered' THEN btrim(p_hand_note)
      ELSE NULL
    END,
    CASE
      WHEN p_delivery_method = 'courier' THEN coalesce(p_cn_pending, false)
      ELSE false
    END,
    p_actor
  )
  RETURNING id INTO v_id;

  INSERT INTO shipment_orders (shipment_id, order_id, linked_by)
  SELECT v_id, order_id, p_actor
  FROM unnest(p_order_ids) AS order_id;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION book_shipment(bigint[], delivery_method, bigint, bigint, text, boolean, text, bigint, smallint, integer, text, timestamptz) IS
  'Books a parcel and leaves every linked order Confirmed.';

CREATE FUNCTION add_shipment_cn(
  p_shipment_id bigint,
  p_cn_raw text,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_cn text;
  v_pending boolean;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  v_cn := normalize_cn(p_cn_raw);
  IF v_cn IS NULL THEN
    RAISE EXCEPTION 'a CN is required' USING ERRCODE = '55000';
  END IF;

  SELECT cn_pending INTO v_pending
  FROM shipments
  WHERE id = p_shipment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment % does not exist', p_shipment_id USING ERRCODE = '55000';
  END IF;
  IF NOT v_pending THEN
    RAISE EXCEPTION 'this shipment already has a CN' USING ERRCODE = '55000';
  END IF;

  UPDATE shipments
  SET
    cn = v_cn,
    cn_raw = btrim(p_cn_raw),
    cn_pending = false,
    cn_added_at = now()
  WHERE id = p_shipment_id;
END;
$$;

COMMENT ON FUNCTION add_shipment_cn(bigint, text, bigint) IS
  'Types a CN that was left pending. Does not change the order status. The unique CN key still applies.';

CREATE FUNCTION create_loadsheet(
  p_courier_id bigint,
  p_courier_account_id bigint,
  p_actor bigint,
  p_loadsheet_no text DEFAULT NULL,
  p_courier_challan_no text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_no text;
  v_active boolean;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  SELECT is_active INTO v_active FROM couriers WHERE id = p_courier_id;
  IF v_active IS NOT TRUE THEN
    RAISE EXCEPTION 'this courier cannot be picked' USING ERRCODE = '55000';
  END IF;

  v_no := NULLIF(btrim(coalesce(p_loadsheet_no, '')), '');
  IF v_no IS NULL THEN
    v_no := next_loadsheet_no((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Karachi')::date);
  END IF;

  INSERT INTO loadsheets (
    loadsheet_no,
    courier_id,
    courier_account_id,
    courier_challan_no,
    created_by
  ) VALUES (
    v_no,
    p_courier_id,
    p_courier_account_id,
    NULLIF(btrim(coalesce(p_courier_challan_no, '')), ''),
    p_actor
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE FUNCTION add_shipments_to_loadsheet(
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
        AND courier_id = v_courier;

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

COMMENT ON FUNCTION add_shipments_to_loadsheet(bigint, bigint[], bigint) IS
  'Puts booked parcels on an open loadsheet. Moving off another open loadsheet writes audit_log.';

CREATE FUNCTION hand_over_loadsheet(
  p_loadsheet_id bigint,
  p_handed_over_to text,
  p_pickup_at timestamptz,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status loadsheet_status;
  v_no text;
  v_pickup timestamptz;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_handed_over_to IS NULL OR btrim(p_handed_over_to) = '' THEN
    RAISE EXCEPTION 'handed over to is required' USING ERRCODE = '55000';
  END IF;

  SELECT status, loadsheet_no
    INTO v_status, v_no
  FROM loadsheets
  WHERE id = p_loadsheet_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'loadsheet % does not exist', p_loadsheet_id USING ERRCODE = '55000';
  END IF;
  IF v_status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'loadsheet is closed' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM shipments WHERE loadsheet_id = p_loadsheet_id) THEN
    RAISE EXCEPTION 'loadsheet has no parcels' USING ERRCODE = '55000';
  END IF;

  PERFORM 1 FROM shipments WHERE loadsheet_id = p_loadsheet_id FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM shipments
    WHERE loadsheet_id = p_loadsheet_id
      AND (status IS DISTINCT FROM 'booked' OR delivery_method IS DISTINCT FROM 'courier')
  ) THEN
    RAISE EXCEPTION 'only booked courier parcels can be handed over' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM shipments AS s
    WHERE s.loadsheet_id = p_loadsheet_id
      AND NOT EXISTS (
        SELECT 1 FROM shipment_orders AS so
        WHERE so.shipment_id = s.id AND so.is_active
      )
  ) THEN
    RAISE EXCEPTION 'a parcel on this loadsheet has no order' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    JOIN orders AS o ON o.id = so.order_id
    WHERE s.loadsheet_id = p_loadsheet_id
      AND (o.deleted_at IS NOT NULL OR o.status IS DISTINCT FROM 'confirmed')
  ) THEN
    RAISE EXCEPTION 'only a confirmed order can be dispatched at handover' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    JOIN orders AS o ON o.id = so.order_id
    WHERE s.loadsheet_id = p_loadsheet_id
      AND o.payment_mode = 'cod'
      AND (s.cn IS NULL OR s.cn_pending)
  ) THEN
    RAISE EXCEPTION 'a COD order needs a CN before dispatch' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM shipments
    WHERE loadsheet_id = p_loadsheet_id
      AND cn IS NULL
      AND NOT cn_pending
  ) THEN
    RAISE EXCEPTION 'Courier aur CN ke baghair Dispatched nahi ho sakta' USING ERRCODE = '55000';
  END IF;

  v_pickup := coalesce(p_pickup_at, now());

  UPDATE shipments AS s
  SET cod_amount = (
    SELECT coalesce(sum(o.cod_amount), 0)
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id
    WHERE so.shipment_id = s.id AND so.is_active
  )
  WHERE s.loadsheet_id = p_loadsheet_id;

  PERFORM set_config('selection.dispatch_handover', '1', true);
  PERFORM set_config('selection.shipment_status_write', '1', true);
  BEGIN
    UPDATE loadsheets
    SET
      status = 'handed_over',
      pickup_at = v_pickup,
      handed_over_to = btrim(p_handed_over_to)
    WHERE id = p_loadsheet_id;

    UPDATE shipments
    SET status = 'picked_up', picked_up_at = v_pickup
    WHERE loadsheet_id = p_loadsheet_id;

    INSERT INTO order_status_history (
      order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at
    )
    SELECT
      o.id,
      'confirmed'::order_status,
      'dispatched'::order_status,
      'courier',
      'loadsheet ' || v_no || ' handed over',
      p_actor,
      v_pickup
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    JOIN orders AS o ON o.id = so.order_id
    WHERE s.loadsheet_id = p_loadsheet_id;

    PERFORM set_config('selection.dispatch_handover', '', true);
    PERFORM set_config('selection.shipment_status_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.dispatch_handover', '', true);
    PERFORM set_config('selection.shipment_status_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION hand_over_loadsheet(bigint, text, timestamptz, bigint) IS
  'Marks the loadsheet handed over, the parcels picked up, and each order Dispatched in this transaction.';

CREATE FUNCTION hand_over_hand_delivery(
  p_shipment_id bigint,
  p_pickup_at timestamptz,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_method delivery_method;
  v_status shipment_status;
  v_note text;
  v_pickup timestamptz;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;

  SELECT delivery_method, status, hand_delivered_note
    INTO v_method, v_status, v_note
  FROM shipments
  WHERE id = p_shipment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment % does not exist', p_shipment_id USING ERRCODE = '55000';
  END IF;
  IF v_method IS DISTINCT FROM 'hand_delivered' THEN
    RAISE EXCEPTION 'hand this parcel over on its loadsheet' USING ERRCODE = '55000';
  END IF;
  IF v_status IS DISTINCT FROM 'booked' THEN
    RAISE EXCEPTION 'this hand delivery is already handed over' USING ERRCODE = '55000';
  END IF;
  IF v_note IS NULL OR btrim(v_note) = '' THEN
    RAISE EXCEPTION 'hand delivery needs a note' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id
    WHERE so.shipment_id = p_shipment_id
      AND so.is_active
      AND (o.deleted_at IS NOT NULL OR o.status IS DISTINCT FROM 'confirmed')
  ) THEN
    RAISE EXCEPTION 'only a confirmed order can be dispatched at handover' USING ERRCODE = '55000';
  END IF;

  v_pickup := coalesce(p_pickup_at, now());
  PERFORM set_config('selection.dispatch_handover', '1', true);
  PERFORM set_config('selection.shipment_status_write', '1', true);
  BEGIN
    UPDATE shipments
    SET status = 'picked_up', picked_up_at = v_pickup
    WHERE id = p_shipment_id;

    INSERT INTO order_status_history (
      order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at
    )
    SELECT
      o.id,
      'confirmed'::order_status,
      'dispatched'::order_status,
      'courier',
      'hand delivery: ' || v_note,
      p_actor,
      v_pickup
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id
    WHERE so.shipment_id = p_shipment_id
      AND so.is_active;

    PERFORM set_config('selection.dispatch_handover', '', true);
    PERFORM set_config('selection.shipment_status_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.dispatch_handover', '', true);
    PERFORM set_config('selection.shipment_status_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION hand_over_hand_delivery(bigint, timestamptz, bigint) IS
  'Hands over a hand delivery. There is no loadsheet. The order becomes Dispatched.';

-- Courier Returned is a flag. The order stays Dispatched until the warehouse scan.
CREATE FUNCTION mark_courier_returned(
  p_shipment_id bigint,
  p_at timestamptz,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status shipment_status;
  v_at timestamptz;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;

  SELECT status INTO v_status FROM shipments WHERE id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment % does not exist', p_shipment_id USING ERRCODE = '55000';
  END IF;
  IF v_status NOT IN ('picked_up', 'in_transit', 'out_for_delivery') THEN
    RAISE EXCEPTION 'courier returned applies after pickup' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM shipment_orders AS so
    JOIN orders AS o ON o.id = so.order_id
    WHERE so.shipment_id = p_shipment_id
      AND so.is_active
      AND o.status IS DISTINCT FROM 'dispatched'
  ) THEN
    RAISE EXCEPTION 'courier returned applies to a dispatched order' USING ERRCODE = '55000';
  END IF;

  v_at := coalesce(p_at, now());
  PERFORM set_config('selection.shipment_status_write', '1', true);
  BEGIN
    UPDATE shipments
    SET status = 'returned', returned_at = v_at
    WHERE id = p_shipment_id;
    PERFORM set_config('selection.shipment_status_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.shipment_status_write', '', true);
    RAISE;
  END;

  UPDATE orders AS o
  SET courier_returned_at = v_at
  FROM shipment_orders AS so
  WHERE so.order_id = o.id
    AND so.shipment_id = p_shipment_id
    AND so.is_active
    AND o.courier_returned_at IS NULL;
END;
$$;

COMMENT ON FUNCTION mark_courier_returned(bigint, timestamptz, bigint) IS
  'Sets the courier-returned flag and the shipment to returned. Does not write order_status_history.';
