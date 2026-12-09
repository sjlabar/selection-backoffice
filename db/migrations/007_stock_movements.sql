-- Stock locations and append-only movements (04).
-- On-hand stock is the sum of movements. There is no quantity column on skus.
-- Plain Postgres. No extensions. No Shopify credentials and no HTTP.
--
-- Shopify stock push is one way (software -> Shopify) and stays off.
-- shopify_inventory_sync is only a queue. Nothing in this migration calls Shopify.
-- return_receipt is a movement type only. The warehouse scan is step 5.
-- return_receipt_id, party_bill_line_id, and production_lot_id have no foreign
-- key until those tables exist.

CREATE TYPE stock_location_type AS ENUM (
  'warehouse',
  'printing_factory',
  'dhobi',
  'cutting',
  'damaged',
  'other'
);

CREATE TYPE stock_movement_type AS ENUM (
  'opening_balance',
  'purchase',
  'production_lot_receipt',
  'sale_dispatch',
  'return_receipt',
  'wholesale_sale',
  'wholesale_return',
  'adjustment',
  'transfer'
);

CREATE TYPE stock_source_type AS ENUM (
  'import',
  'purchase_doc',
  'order_line',
  'return_receipt',
  'party_bill_line',
  'production_lot',
  'stock_count',
  'transfer',
  'manual'
);

CREATE TYPE stock_adjustment_status AS ENUM ('pending', 'approved', 'rejected');

CREATE TYPE stock_opening_issue AS ENUM (
  'negative_qty',
  'blank_qty',
  'sku_not_matched',
  'mixed_cell'
);

CREATE TYPE stock_opening_status AS ENUM (
  'open',
  'counted',
  'confirmed_zero',
  'mapped',
  'ignored'
);

CREATE TYPE shopify_sync_status AS ENUM (
  'pending',
  'sending',
  'sent',
  'failed',
  'skipped',
  'superseded'
);

CREATE TYPE shopify_sync_trigger AS ENUM (
  'movement',
  'order_demand',
  'reconcile',
  'manual',
  'sync_enabled'
);

CREATE TABLE stock_locations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL,
  name text NOT NULL,
  location_type stock_location_type NOT NULL,
  is_sellable boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT stock_locations_code_key UNIQUE (code),
  CONSTRAINT stock_locations_code_format CHECK (code ~ '^[A-Z0-9]+(-[A-Z0-9]+)*$'),
  CONSTRAINT stock_locations_name_not_blank CHECK (btrim(name) <> '')
);

COMMENT ON TABLE stock_locations IS
  'Where a piece can sit. Only sellable locations count for dispatch and for a future Shopify push.';
COMMENT ON COLUMN stock_locations.is_sellable IS
  'True only for warehouse stock that can be dispatched. Damaged and production locations stay false.';

CREATE TABLE stock_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku_id bigint NOT NULL REFERENCES skus (id),
  location_id bigint NOT NULL REFERENCES stock_locations (id),
  movement_type stock_movement_type NOT NULL,
  qty integer NOT NULL,

  source_type stock_source_type NOT NULL,
  source_id bigint,
  source_ref text,
  source_key text NOT NULL,

  order_line_id bigint REFERENCES order_lines (id),
  return_receipt_id bigint,
  party_bill_line_id bigint,
  production_lot_id bigint,

  transfer_id uuid,
  reverses_movement_id bigint REFERENCES stock_movements (id),

  approval_status stock_adjustment_status,
  approved_by bigint REFERENCES users (id),
  approved_at timestamptz,
  reason text,
  negative_override boolean NOT NULL DEFAULT false,

  occurred_at timestamptz NOT NULL,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT stock_movements_qty_nonzero CHECK (qty <> 0),
  CONSTRAINT stock_movements_source_key_not_blank CHECK (btrim(source_key) <> ''),
  CONSTRAINT stock_movements_sign CHECK (
    reverses_movement_id IS NOT NULL
    OR (
      movement_type IN (
        'purchase',
        'production_lot_receipt',
        'return_receipt',
        'wholesale_return'
      )
      AND qty > 0
    )
    OR (movement_type IN ('sale_dispatch', 'wholesale_sale') AND qty < 0)
    OR (movement_type = 'opening_balance' AND qty >= 0)
    OR (movement_type IN ('adjustment', 'transfer'))
  ),
  CONSTRAINT stock_movements_reversal_not_self CHECK (
    reverses_movement_id IS NULL OR reverses_movement_id <> id
  ),
  CONSTRAINT stock_movements_adjustment_approval CHECK (
    movement_type <> 'adjustment'
    OR (
      approval_status IS NOT NULL
      AND reason IS NOT NULL
      AND btrim(reason) <> ''
      AND (approval_status <> 'approved' OR approved_by IS NOT NULL)
    )
  ),
  CONSTRAINT stock_movements_override_reason CHECK (
    NOT negative_override OR (reason IS NOT NULL AND btrim(reason) <> '')
  ),
  CONSTRAINT stock_movements_transfer_pair CHECK (
    (movement_type = 'transfer') = (transfer_id IS NOT NULL)
  ),
  CONSTRAINT stock_movements_source_key UNIQUE (source_type, source_key, sku_id, location_id)
);

CREATE INDEX stock_movements_sku_loc_idx
  ON stock_movements (sku_id, location_id, occurred_at);

CREATE INDEX stock_movements_order_line_idx
  ON stock_movements (order_line_id)
  WHERE order_line_id IS NOT NULL;

CREATE INDEX stock_movements_transfer_idx
  ON stock_movements (transfer_id)
  WHERE transfer_id IS NOT NULL;

CREATE INDEX stock_movements_pending_adjustment_idx
  ON stock_movements (created_at, id)
  WHERE movement_type = 'adjustment' AND approval_status = 'pending';

CREATE UNIQUE INDEX stock_movements_opening_key
  ON stock_movements (sku_id, location_id)
  WHERE movement_type = 'opening_balance';

CREATE UNIQUE INDEX stock_movements_reversal_once
  ON stock_movements (reverses_movement_id)
  WHERE reverses_movement_id IS NOT NULL;

COMMENT ON TABLE stock_movements IS
  'Append-only. A mistake is a new reversing row, not an edit. Pending adjustments do not count.';
COMMENT ON COLUMN stock_movements.qty IS
  'Signed pieces. Positive is in, negative is out.';
COMMENT ON COLUMN stock_movements.source_key IS
  'Stable key of the business event. The same event cannot post twice.';
COMMENT ON COLUMN stock_movements.return_receipt_id IS
  'Filled when the returns scan exists (step 5). No foreign key yet.';
COMMENT ON COLUMN stock_movements.negative_override IS
  'True when a manager or the owner allowed this outgoing row to take stock below 0.';

CREATE TABLE stock_opening_review (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sheet_sku_text text NOT NULL,
  sheet_qty_text text,
  issue stock_opening_issue NOT NULL,
  sku_id bigint REFERENCES skus (id),
  counted_qty integer,
  status stock_opening_status NOT NULL DEFAULT 'open',
  resolved_by bigint REFERENCES users (id),
  resolved_at timestamptz,
  note text,
  snapshot_taken_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT stock_opening_review_row_key UNIQUE (sheet_sku_text, snapshot_taken_at),
  CONSTRAINT stock_opening_review_sheet_sku_not_blank CHECK (btrim(sheet_sku_text) <> ''),
  CONSTRAINT stock_opening_review_counted_nonneg CHECK (
    counted_qty IS NULL OR counted_qty >= 0
  )
);

COMMENT ON TABLE stock_opening_review IS
  'Sheet rows that must not become opening stock as written: negative, blank, unmatched, or mixed.';

CREATE TABLE shopify_inventory_sync (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku_id bigint NOT NULL REFERENCES skus (id),
  shopify_inventory_item_id bigint,
  shopify_location_id bigint,
  trigger shopify_sync_trigger NOT NULL,
  trigger_movement_id bigint REFERENCES stock_movements (id),
  qty_software_available integer,
  qty_sent integer,
  qty_shopify_before integer,
  status shopify_sync_status NOT NULL DEFAULT 'pending',
  attempts smallint NOT NULL DEFAULT 0,
  last_error text,
  not_before timestamptz NOT NULL DEFAULT now(),
  queued_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,

  CONSTRAINT shopify_sync_qty_nonneg CHECK (
    (qty_sent IS NULL OR qty_sent >= 0)
    AND (qty_software_available IS NULL OR qty_software_available >= 0)
  ),
  CONSTRAINT shopify_sync_attempts_nonneg CHECK (attempts >= 0)
);

CREATE UNIQUE INDEX shopify_sync_one_open_per_sku
  ON shopify_inventory_sync (sku_id)
  WHERE status IN ('pending', 'sending');

CREATE INDEX shopify_sync_due_idx
  ON shopify_inventory_sync (status, not_before);

CREATE INDEX shopify_sync_sku_time_idx
  ON shopify_inventory_sync (sku_id, queued_at DESC);

COMMENT ON TABLE shopify_inventory_sync IS
  'Outbox for a future one-way stock push. This step queues rows only when the global switch is on. It does not call Shopify and stores no credentials.';

-- Counting rows only. Pending and rejected adjustments are excluded.
CREATE VIEW stock_on_hand_by_location AS
SELECT
  m.sku_id,
  m.location_id,
  sum(m.qty) AS qty_on_hand,
  max(m.occurred_at) AS last_movement_at
FROM stock_movements AS m
WHERE m.approval_status IS NULL OR m.approval_status = 'approved'
GROUP BY m.sku_id, m.location_id;

COMMENT ON VIEW stock_on_hand_by_location IS
  'Current pieces of one SKU at one location. Derived from movements.';

CREATE VIEW stock_current AS
SELECT
  s.id AS sku_id,
  s.sku_code,
  coalesce(sum(m.qty) FILTER (WHERE l.is_sellable), 0) AS qty_sellable,
  coalesce(sum(m.qty), 0) AS qty_all_locations,
  coalesce((
    SELECT sum(ol.qty)
    FROM order_lines AS ol
    JOIN orders AS o ON o.id = ol.order_id
    WHERE ol.sku_id = s.id
      AND ol.removed_at IS NULL
      AND o.deleted_at IS NULL
      AND o.status IN ('placed', 'confirmed')
  ), 0) AS qty_open_demand,
  coalesce(sum(m.qty) FILTER (WHERE l.is_sellable), 0)
    - coalesce((
      SELECT sum(ol.qty)
      FROM order_lines AS ol
      JOIN orders AS o ON o.id = ol.order_id
      WHERE ol.sku_id = s.id
        AND ol.removed_at IS NULL
        AND o.deleted_at IS NULL
        AND o.status IN ('placed', 'confirmed')
    ), 0) AS qty_available
FROM skus AS s
LEFT JOIN stock_movements AS m
  ON m.sku_id = s.id
 AND (m.approval_status IS NULL OR m.approval_status = 'approved')
LEFT JOIN stock_locations AS l ON l.id = m.location_id
GROUP BY s.id, s.sku_code;

COMMENT ON VIEW stock_current IS
  'Sellable on hand, open demand (placed or confirmed), and available. Available can be below on hand. It is not a stored balance.';

CREATE VIEW stock_negative_or_zero AS
SELECT *
FROM stock_current
WHERE qty_sellable <= 0;

COMMENT ON VIEW stock_negative_or_zero IS
  'Sellable on hand is zero or negative. Open demand can make available negative while on hand is still above zero; that SKU is not listed here.';

CREATE FUNCTION user_has_permission(p_user_id bigint, p_permission text) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM users AS u
    JOIN role_permissions AS rp ON rp.role_id = u.role_id
    WHERE u.id = p_user_id
      AND u.is_active
      AND rp.permission_code = p_permission
  );
$$;

CREATE FUNCTION user_role_code(p_user_id bigint) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT r.code
  FROM users AS u
  JOIN roles AS r ON r.id = u.role_id
  WHERE u.id = p_user_id
    AND u.is_active;
$$;

-- Outgoing rows that count toward on-hand cannot cross below 0
-- unless a manager or the owner set negative_override and a reason.
CREATE FUNCTION enforce_negative_stock(
  p_sku_id bigint,
  p_location_id bigint,
  p_qty integer,
  p_negative_override boolean,
  p_reason text,
  p_approved_by bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_on_hand integer;
  v_sku_code text;
  v_location_name text;
BEGIN
  IF p_qty >= 0 THEN
    RETURN;
  END IF;

  PERFORM 1 FROM skus WHERE id = p_sku_id FOR UPDATE;

  SELECT coalesce(sum(m.qty), 0)::integer
    INTO v_on_hand
  FROM stock_movements AS m
  WHERE m.sku_id = p_sku_id
    AND m.location_id = p_location_id
    AND (m.approval_status IS NULL OR m.approval_status = 'approved');

  SELECT s.sku_code, l.name
    INTO v_sku_code, v_location_name
  FROM skus AS s
  CROSS JOIN stock_locations AS l
  WHERE s.id = p_sku_id
    AND l.id = p_location_id;

  IF coalesce(v_on_hand, 0) + p_qty >= 0 THEN
    IF p_negative_override THEN
      RAISE EXCEPTION 'negative-stock override is only for a movement that would go below 0'
        USING ERRCODE = '55000';
    END IF;
    RETURN;
  END IF;

  IF NOT p_negative_override
    OR p_reason IS NULL
    OR btrim(p_reason) = ''
    OR p_approved_by IS NULL
  THEN
    RAISE EXCEPTION
      'stock would go below 0 for % at % (on hand %, this movement %). A manager or the owner can override with a reason.',
      coalesce(v_sku_code, p_sku_id::text),
      coalesce(v_location_name, p_location_id::text),
      coalesce(v_on_hand, 0),
      p_qty
      USING ERRCODE = '55000';
  END IF;

  IF NOT user_has_permission(p_approved_by, 'approve') THEN
    RAISE EXCEPTION 'only a manager or the owner can override negative stock'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE FUNCTION stock_movements_before_write() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'stock_movements is append-only' USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF current_setting('selection.stock_approval', true) IS DISTINCT FROM '1' THEN
      RAISE EXCEPTION 'stock_movements is append-only' USING ERRCODE = '55000';
    END IF;
    IF OLD.movement_type IS DISTINCT FROM 'adjustment'
      OR OLD.approval_status IS DISTINCT FROM 'pending'
    THEN
      RAISE EXCEPTION 'stock_movements is append-only' USING ERRCODE = '55000';
    END IF;
    IF NEW.approval_status IS NULL
      OR NEW.approval_status NOT IN ('approved', 'rejected')
    THEN
      RAISE EXCEPTION 'an adjustment can only be approved or rejected'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.sku_id IS DISTINCT FROM OLD.sku_id
      OR NEW.location_id IS DISTINCT FROM OLD.location_id
      OR NEW.movement_type IS DISTINCT FROM OLD.movement_type
      OR NEW.qty IS DISTINCT FROM OLD.qty
      OR NEW.source_type IS DISTINCT FROM OLD.source_type
      OR NEW.source_id IS DISTINCT FROM OLD.source_id
      OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
      OR NEW.source_key IS DISTINCT FROM OLD.source_key
      OR NEW.order_line_id IS DISTINCT FROM OLD.order_line_id
      OR NEW.return_receipt_id IS DISTINCT FROM OLD.return_receipt_id
      OR NEW.party_bill_line_id IS DISTINCT FROM OLD.party_bill_line_id
      OR NEW.production_lot_id IS DISTINCT FROM OLD.production_lot_id
      OR NEW.transfer_id IS DISTINCT FROM OLD.transfer_id
      OR NEW.reverses_movement_id IS DISTINCT FROM OLD.reverses_movement_id
      OR NEW.reason IS DISTINCT FROM OLD.reason
      OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
      OR NEW.created_by IS DISTINCT FROM OLD.created_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'only the approval of a pending adjustment can change'
        USING ERRCODE = '55000';
    END IF;
    IF OLD.negative_override AND NOT NEW.negative_override THEN
      RAISE EXCEPTION 'a negative-stock override cannot be removed'
        USING ERRCODE = '55000';
    END IF;
    IF NOT user_has_permission(NEW.approved_by, 'approve') THEN
      RAISE EXCEPTION 'only a manager or the owner can approve a stock adjustment'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.approved_by = OLD.created_by
      AND user_role_code(NEW.approved_by) IS DISTINCT FROM 'owner'
    THEN
      RAISE EXCEPTION 'the approver must be a different person, unless they are the owner'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NEW.movement_type IN ('sale_dispatch', 'wholesale_sale')
    AND NEW.reverses_movement_id IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM stock_locations
      WHERE id = NEW.location_id
        AND is_sellable
    )
  THEN
    RAISE EXCEPTION 'a sale leaves from a sellable location' USING ERRCODE = '55000';
  END IF;

  IF NEW.qty < 0
    AND (NEW.approval_status IS NULL OR NEW.approval_status = 'approved')
  THEN
    PERFORM enforce_negative_stock(
      NEW.sku_id,
      NEW.location_id,
      NEW.qty,
      NEW.negative_override,
      NEW.reason,
      NEW.approved_by
    );
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER stock_movements_before_write
  BEFORE INSERT OR UPDATE OR DELETE ON stock_movements
  FOR EACH ROW
  EXECUTE FUNCTION stock_movements_before_write();

CREATE FUNCTION stock_movements_audit_override() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.negative_override AND (TG_OP = 'INSERT' OR NOT OLD.negative_override) THEN
    INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
    VALUES (
      'stock_movements',
      NEW.id,
      CASE WHEN TG_OP = 'INSERT' THEN 'insert' ELSE 'update' END,
      jsonb_build_object(
        'movement_type', NEW.movement_type,
        'sku_id', NEW.sku_id,
        'location_id', NEW.location_id,
        'qty', NEW.qty,
        'negative_override', true,
        'source_key', NEW.source_key,
        'approved_by', NEW.approved_by
      ),
      NEW.reason,
      NEW.approved_by
    );
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER stock_movements_audit_override
  AFTER INSERT OR UPDATE ON stock_movements
  FOR EACH ROW
  EXECUTE FUNCTION stock_movements_audit_override();

-- A transfer is two rows. Checked at commit so the pair can be inserted one row at a time.
CREATE FUNCTION stock_transfer_must_balance() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count integer;
  v_sum integer;
  v_skus integer;
  v_locs integer;
BEGIN
  SELECT
    count(*)::integer,
    coalesce(sum(qty), 0)::integer,
    count(DISTINCT sku_id)::integer,
    count(DISTINCT location_id)::integer
    INTO v_count, v_sum, v_skus, v_locs
  FROM stock_movements
  WHERE transfer_id = NEW.transfer_id;

  IF v_count <> 2 OR v_sum <> 0 OR v_skus <> 1 OR v_locs <> 2 THEN
    RAISE EXCEPTION 'a transfer needs two rows, one SKU, two locations, and quantities that sum to 0'
      USING ERRCODE = '55000';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER stock_movements_transfer_balanced
  AFTER INSERT ON stock_movements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.transfer_id IS NOT NULL)
  EXECUTE FUNCTION stock_transfer_must_balance();

-- Queues one open row per SKU. No-ops while shopify_inventory_sync_enabled is not 'true'.
-- Does not connect to Shopify. qty is left null until a later sender computes it.
CREATE FUNCTION queue_shopify_inventory_sync(
  p_sku_id bigint,
  p_trigger shopify_sync_trigger,
  p_movement_id bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_enabled text;
  v_item bigint;
  v_sku_on boolean;
  v_secs_text text;
  v_secs integer;
BEGIN
  SELECT value
    INTO v_enabled
  FROM app_settings
  WHERE key = 'shopify_inventory_sync_enabled';

  IF v_enabled IS DISTINCT FROM 'true' THEN
    RETURN;
  END IF;

  SELECT shopify_inventory_item_id, shopify_stock_sync_enabled
    INTO v_item, v_sku_on
  FROM skus
  WHERE id = p_sku_id;

  IF NOT FOUND OR v_sku_on IS NOT TRUE OR v_item IS NULL THEN
    RETURN;
  END IF;

  SELECT value
    INTO v_secs_text
  FROM app_settings
  WHERE key = 'shopify_sync_debounce_seconds';

  IF v_secs_text ~ '^[0-9]+$' THEN
    v_secs := v_secs_text::integer;
  ELSE
    v_secs := 60;
  END IF;

  INSERT INTO shopify_inventory_sync (
    sku_id,
    shopify_inventory_item_id,
    trigger,
    trigger_movement_id,
    status,
    not_before
  )
  VALUES (
    p_sku_id,
    v_item,
    p_trigger,
    p_movement_id,
    'pending',
    now() + (v_secs * interval '1 second')
  )
  ON CONFLICT (sku_id) WHERE status IN ('pending', 'sending')
  DO UPDATE SET
    not_before = greatest(shopify_inventory_sync.not_before, excluded.not_before),
    trigger = excluded.trigger,
    trigger_movement_id = coalesce(
      excluded.trigger_movement_id,
      shopify_inventory_sync.trigger_movement_id
    );
END;
$$;

COMMENT ON FUNCTION queue_shopify_inventory_sync(bigint, shopify_sync_trigger, bigint) IS
  'Queues a stock push while the global switch is on. Does not call Shopify.';

CREATE FUNCTION stock_movements_queue_shopify() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_sellable boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.approval_status IS DISTINCT FROM 'approved'
      OR OLD.approval_status IS NOT DISTINCT FROM 'approved'
    THEN
      RETURN NULL;
    END IF;
  ELSIF NEW.approval_status IS NOT NULL AND NEW.approval_status IS DISTINCT FROM 'approved' THEN
    RETURN NULL;
  END IF;

  SELECT is_sellable
    INTO v_sellable
  FROM stock_locations
  WHERE id = NEW.location_id;

  IF v_sellable THEN
    PERFORM queue_shopify_inventory_sync(NEW.sku_id, 'movement', NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER stock_movements_queue_shopify
  AFTER INSERT OR UPDATE OF approval_status ON stock_movements
  FOR EACH ROW
  EXECUTE FUNCTION stock_movements_queue_shopify();

CREATE FUNCTION queue_shopify_for_order(p_order_id bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_sku bigint;
  v_enabled text;
BEGIN
  SELECT value
    INTO v_enabled
  FROM app_settings
  WHERE key = 'shopify_inventory_sync_enabled';

  IF v_enabled IS DISTINCT FROM 'true' THEN
    RETURN;
  END IF;

  FOR v_sku IN
    SELECT DISTINCT ol.sku_id
    FROM order_lines AS ol
    WHERE ol.order_id = p_order_id
      AND ol.sku_id IS NOT NULL
      AND ol.removed_at IS NULL
  LOOP
    PERFORM queue_shopify_inventory_sync(v_sku, 'order_demand', NULL);
  END LOOP;
END;
$$;

CREATE FUNCTION order_lines_queue_shopify() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.sku_id IS NOT NULL AND NEW.removed_at IS NULL THEN
      PERFORM queue_shopify_inventory_sync(NEW.sku_id, 'order_demand', NULL);
    END IF;
    RETURN NULL;
  END IF;

  IF NEW.sku_id IS DISTINCT FROM OLD.sku_id
    OR NEW.qty IS DISTINCT FROM OLD.qty
    OR NEW.removed_at IS DISTINCT FROM OLD.removed_at
  THEN
    IF OLD.sku_id IS NOT NULL THEN
      PERFORM queue_shopify_inventory_sync(OLD.sku_id, 'order_demand', NULL);
    END IF;
    IF NEW.sku_id IS NOT NULL AND NEW.sku_id IS DISTINCT FROM OLD.sku_id THEN
      PERFORM queue_shopify_inventory_sync(NEW.sku_id, 'order_demand', NULL);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER order_lines_queue_shopify
  AFTER INSERT OR UPDATE OF sku_id, qty, removed_at ON order_lines
  FOR EACH ROW
  EXECUTE FUNCTION order_lines_queue_shopify();

CREATE FUNCTION order_status_history_queue_shopify() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.to_status IN ('placed', 'confirmed')
    OR NEW.from_status IN ('placed', 'confirmed')
  THEN
    PERFORM queue_shopify_for_order(NEW.order_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER order_status_history_queue_shopify
  AFTER INSERT ON order_status_history
  FOR EACH ROW
  EXECUTE FUNCTION order_status_history_queue_shopify();

CREATE FUNCTION post_stock_movement(
  p_sku_id bigint,
  p_location_id bigint,
  p_movement_type stock_movement_type,
  p_qty integer,
  p_source_type stock_source_type,
  p_source_key text,
  p_source_id bigint DEFAULT NULL,
  p_source_ref text DEFAULT NULL,
  p_order_line_id bigint DEFAULT NULL,
  p_transfer_id uuid DEFAULT NULL,
  p_reverses_movement_id bigint DEFAULT NULL,
  p_approval_status stock_adjustment_status DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_negative_override boolean DEFAULT false,
  p_approved_by bigint DEFAULT NULL,
  p_occurred_at timestamptz DEFAULT NULL,
  p_actor bigint DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_existing_id bigint;
  v_existing_qty integer;
  v_existing_type stock_movement_type;
  v_on_hand integer;
  v_override boolean := false;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_key text := btrim(coalesce(p_source_key, ''));
  v_id bigint;
BEGIN
  IF v_key = '' THEN
    RAISE EXCEPTION 'a stock movement needs a source key' USING ERRCODE = '55000';
  END IF;
  IF p_qty = 0 THEN
    RAISE EXCEPTION 'stock quantity cannot be 0' USING ERRCODE = '55000';
  END IF;

  SELECT id, qty, movement_type
    INTO v_existing_id, v_existing_qty, v_existing_type
  FROM stock_movements
  WHERE source_type = p_source_type
    AND source_key = v_key
    AND sku_id = p_sku_id
    AND location_id = p_location_id;

  IF FOUND THEN
    IF v_existing_qty IS DISTINCT FROM p_qty
      OR v_existing_type IS DISTINCT FROM p_movement_type
    THEN
      RAISE EXCEPTION 'this stock event was already posted with a different quantity'
        USING ERRCODE = '55000';
    END IF;
    RETURN v_existing_id;
  END IF;

  IF p_qty < 0
    AND (p_approval_status IS NULL OR p_approval_status = 'approved')
    AND p_negative_override
  THEN
    PERFORM 1 FROM skus WHERE id = p_sku_id FOR UPDATE;
    SELECT coalesce(sum(qty), 0)::integer
      INTO v_on_hand
    FROM stock_movements
    WHERE sku_id = p_sku_id
      AND location_id = p_location_id
      AND (approval_status IS NULL OR approval_status = 'approved');
    IF v_on_hand + p_qty < 0 THEN
      v_override := true;
    END IF;
  END IF;

  BEGIN
    INSERT INTO stock_movements (
      sku_id,
      location_id,
      movement_type,
      qty,
      source_type,
      source_id,
      source_ref,
      source_key,
      order_line_id,
      transfer_id,
      reverses_movement_id,
      approval_status,
      approved_by,
      reason,
      negative_override,
      occurred_at,
      created_by
    )
    VALUES (
      p_sku_id,
      p_location_id,
      p_movement_type,
      p_qty,
      p_source_type,
      p_source_id,
      p_source_ref,
      v_key,
      p_order_line_id,
      p_transfer_id,
      p_reverses_movement_id,
      p_approval_status,
      CASE WHEN v_override THEN p_approved_by ELSE NULL END,
      CASE
        WHEN p_approval_status IS NOT NULL OR v_override THEN v_reason
        ELSE NULL
      END,
      v_override,
      coalesce(p_occurred_at, now()),
      p_actor
    )
    RETURNING id INTO v_id;
  EXCEPTION
    WHEN unique_violation THEN
      SELECT id, qty, movement_type
        INTO v_existing_id, v_existing_qty, v_existing_type
      FROM stock_movements
      WHERE source_type = p_source_type
        AND source_key = v_key
        AND sku_id = p_sku_id
        AND location_id = p_location_id;
      IF FOUND
        AND v_existing_qty = p_qty
        AND v_existing_type = p_movement_type
      THEN
        RETURN v_existing_id;
      END IF;
      RAISE;
  END;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION post_stock_movement(
  bigint, bigint, stock_movement_type, integer, stock_source_type, text,
  bigint, text, bigint, uuid, bigint, stock_adjustment_status, text, boolean, bigint, timestamptz, bigint
) IS
  'Inserts one movement. The same source key, SKU, and location returns the existing row.';

CREATE FUNCTION post_opening_balance(
  p_sku_id bigint,
  p_location_id bigint,
  p_qty integer,
  p_source_key text,
  p_source_ref text,
  p_occurred_at timestamptz,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'an opening balance must be a positive count' USING ERRCODE = '55000';
  END IF;
  RETURN post_stock_movement(
    p_sku_id => p_sku_id,
    p_location_id => p_location_id,
    p_movement_type => 'opening_balance',
    p_qty => p_qty,
    p_source_type => 'import',
    p_source_key => p_source_key,
    p_source_ref => p_source_ref,
    p_occurred_at => p_occurred_at,
    p_actor => p_actor
  );
END;
$$;

CREATE FUNCTION post_stock_transfer(
  p_sku_id bigint,
  p_from_location_id bigint,
  p_to_location_id bigint,
  p_qty integer,
  p_actor bigint,
  p_occurred_at timestamptz DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_negative_override boolean DEFAULT false,
  p_approved_by bigint DEFAULT NULL,
  p_transfer_id uuid DEFAULT NULL,
  p_source_ref text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_transfer uuid := coalesce(p_transfer_id, gen_random_uuid());
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'transfer quantity must be positive' USING ERRCODE = '55000';
  END IF;
  IF p_from_location_id IS NOT DISTINCT FROM p_to_location_id THEN
    RAISE EXCEPTION 'a transfer needs two locations' USING ERRCODE = '55000';
  END IF;

  PERFORM 1 FROM skus WHERE id = p_sku_id FOR UPDATE;

  PERFORM post_stock_movement(
    p_sku_id => p_sku_id,
    p_location_id => p_from_location_id,
    p_movement_type => 'transfer',
    p_qty => -p_qty,
    p_source_type => 'transfer',
    p_source_key => 'transfer:' || v_transfer::text || ':out',
    p_source_ref => p_source_ref,
    p_transfer_id => v_transfer,
    p_reason => p_reason,
    p_negative_override => p_negative_override,
    p_approved_by => p_approved_by,
    p_occurred_at => p_occurred_at,
    p_actor => p_actor
  );
  PERFORM post_stock_movement(
    p_sku_id => p_sku_id,
    p_location_id => p_to_location_id,
    p_movement_type => 'transfer',
    p_qty => p_qty,
    p_source_type => 'transfer',
    p_source_key => 'transfer:' || v_transfer::text || ':in',
    p_source_ref => p_source_ref,
    p_transfer_id => v_transfer,
    p_occurred_at => p_occurred_at,
    p_actor => p_actor
  );
  RETURN v_transfer;
END;
$$;

CREATE FUNCTION post_stock_reversal(
  p_movement_id bigint,
  p_actor bigint,
  p_reason text,
  p_negative_override boolean DEFAULT false,
  p_approved_by bigint DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old stock_movements%ROWTYPE;
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'a reversal needs a reason' USING ERRCODE = '55000';
  END IF;

  SELECT *
    INTO v_old
  FROM stock_movements
  WHERE id = p_movement_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock movement % does not exist', p_movement_id USING ERRCODE = '55000';
  END IF;
  IF v_old.movement_type = 'transfer' THEN
    RAISE EXCEPTION 'reverse a transfer by posting the opposite transfer'
      USING ERRCODE = '55000';
  END IF;
  IF v_old.approval_status IS NOT NULL AND v_old.approval_status IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'only a movement that counts can be reversed' USING ERRCODE = '55000';
  END IF;

  RETURN post_stock_movement(
    p_sku_id => v_old.sku_id,
    p_location_id => v_old.location_id,
    p_movement_type => v_old.movement_type,
    p_qty => -v_old.qty,
    p_source_type => v_old.source_type,
    p_source_key => 'reversal:' || v_old.id::text,
    p_source_id => v_old.id,
    p_source_ref => btrim(p_reason),
    p_order_line_id => v_old.order_line_id,
    p_reverses_movement_id => v_old.id,
    p_reason => btrim(p_reason),
    p_negative_override => p_negative_override,
    p_approved_by => p_approved_by,
    p_occurred_at => now(),
    p_actor => p_actor
  );
END;
$$;

CREATE FUNCTION request_stock_adjustment(
  p_sku_id bigint,
  p_location_id bigint,
  p_qty integer,
  p_reason text,
  p_actor bigint,
  p_occurred_at timestamptz DEFAULT NULL,
  p_source_key text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_key text := nullif(btrim(coalesce(p_source_key, '')), '');
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'an adjustment needs a reason' USING ERRCODE = '55000';
  END IF;
  IF p_qty = 0 THEN
    RAISE EXCEPTION 'stock quantity cannot be 0' USING ERRCODE = '55000';
  END IF;

  RETURN post_stock_movement(
    p_sku_id => p_sku_id,
    p_location_id => p_location_id,
    p_movement_type => 'adjustment',
    p_qty => p_qty,
    p_source_type => 'manual',
    p_source_key => coalesce(v_key, 'manual:' || gen_random_uuid()::text),
    p_approval_status => 'pending',
    p_reason => btrim(p_reason),
    p_occurred_at => p_occurred_at,
    p_actor => p_actor
  );
END;
$$;

COMMENT ON FUNCTION request_stock_adjustment(bigint, bigint, integer, text, bigint, timestamptz, text) IS
  'Parks a count correction. It does not change on-hand until a manager or the owner approves it.';

CREATE FUNCTION decide_stock_adjustment(
  p_movement_id bigint,
  p_decision text,
  p_actor bigint,
  p_negative_override boolean DEFAULT false
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_type stock_movement_type;
  v_status stock_adjustment_status;
  v_qty integer;
  v_sku bigint;
  v_location bigint;
  v_created_by bigint;
  v_on_hand integer;
  v_override boolean := false;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'an adjustment can only be approved or rejected' USING ERRCODE = '55000';
  END IF;
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;

  SELECT movement_type, approval_status, qty, sku_id, location_id, created_by
    INTO v_type, v_status, v_qty, v_sku, v_location, v_created_by
  FROM stock_movements
  WHERE id = p_movement_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock movement % does not exist', p_movement_id USING ERRCODE = '55000';
  END IF;
  IF v_type IS DISTINCT FROM 'adjustment' OR v_status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'this adjustment is already decided' USING ERRCODE = '55000';
  END IF;

  IF p_decision = 'approved' AND v_qty < 0 AND p_negative_override THEN
    PERFORM 1 FROM skus WHERE id = v_sku FOR UPDATE;
    SELECT coalesce(sum(qty), 0)::integer
      INTO v_on_hand
    FROM stock_movements
    WHERE sku_id = v_sku
      AND location_id = v_location
      AND (approval_status IS NULL OR approval_status = 'approved');
    IF v_on_hand + v_qty < 0 THEN
      v_override := true;
    END IF;
  END IF;

  PERFORM set_config('selection.stock_approval', '1', true);
  BEGIN
    UPDATE stock_movements
    SET
      approval_status = p_decision::stock_adjustment_status,
      approved_by = p_actor,
      approved_at = now(),
      negative_override = v_override
    WHERE id = p_movement_id;
    PERFORM set_config('selection.stock_approval', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.stock_approval', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION decide_stock_adjustment(bigint, text, bigint, boolean) IS
  'Approves or rejects a pending adjustment. Approved rows then count. Rejected rows never do.';

-- One sale_dispatch per live order line that has a SKU. Lines with no SKU are skipped.
-- Repeating the call does not post again: source key order_line:<id>:dispatch.
CREATE FUNCTION post_dispatch_stock(
  p_shipment_ids bigint[],
  p_occurred_at timestamptz,
  p_actor bigint,
  p_negative_override boolean DEFAULT false,
  p_override_reason text DEFAULT NULL,
  p_override_by bigint DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_wh bigint;
  v_line record;
BEGIN
  SELECT id
    INTO v_wh
  FROM stock_locations
  WHERE code = 'WH'
    AND is_active
    AND is_sellable;

  IF v_wh IS NULL THEN
    RAISE EXCEPTION 'warehouse location WH is missing' USING ERRCODE = '55000';
  END IF;

  FOR v_line IN
    SELECT
      ol.id AS order_line_id,
      ol.sku_id,
      ol.qty,
      o.order_no,
      s.cn,
      s.cn_pending
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    JOIN orders AS o ON o.id = so.order_id
    JOIN order_lines AS ol
      ON ol.order_id = o.id
     AND ol.removed_at IS NULL
     AND ol.sku_id IS NOT NULL
    WHERE s.id = ANY (p_shipment_ids)
    ORDER BY ol.sku_id, ol.id
  LOOP
    PERFORM post_stock_movement(
      p_sku_id => v_line.sku_id,
      p_location_id => v_wh,
      p_movement_type => 'sale_dispatch',
      p_qty => -v_line.qty,
      p_source_type => 'order_line',
      p_source_key => 'order_line:' || v_line.order_line_id::text || ':dispatch',
      p_source_id => v_line.order_line_id,
      p_source_ref => v_line.order_no
        || CASE
          WHEN v_line.cn IS NOT NULL THEN ' CN ' || v_line.cn
          WHEN v_line.cn_pending THEN ' CN pending'
          ELSE ''
        END,
      p_order_line_id => v_line.order_line_id,
      p_reason => p_override_reason,
      p_negative_override => coalesce(p_negative_override, false),
      p_approved_by => p_override_by,
      p_occurred_at => p_occurred_at,
      p_actor => p_actor
    );
  END LOOP;
END;
$$;

COMMENT ON FUNCTION post_dispatch_stock(bigint[], timestamptz, bigint, boolean, text, bigint) IS
  'Posts sale_dispatch for each matched order line on the parcels. Idempotent by source key.';

DROP FUNCTION hand_over_loadsheet(bigint, text, timestamptz, bigint);

CREATE FUNCTION hand_over_loadsheet(
  p_loadsheet_id bigint,
  p_handed_over_to text,
  p_pickup_at timestamptz,
  p_actor bigint,
  p_negative_override boolean DEFAULT false,
  p_override_reason text DEFAULT NULL,
  p_override_by bigint DEFAULT NULL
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

  PERFORM post_dispatch_stock(
    ARRAY(SELECT s.id FROM shipments AS s WHERE s.loadsheet_id = p_loadsheet_id),
    v_pickup,
    p_actor,
    coalesce(p_negative_override, false),
    p_override_reason,
    p_override_by
  );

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

COMMENT ON FUNCTION hand_over_loadsheet(bigint, text, timestamptz, bigint, boolean, text, bigint) IS
  'Hands over the loadsheet and posts sale_dispatch once per order line. Blocks stock below 0 unless a manager or the owner overrides with a reason.';

DROP FUNCTION hand_over_hand_delivery(bigint, timestamptz, bigint);

CREATE FUNCTION hand_over_hand_delivery(
  p_shipment_id bigint,
  p_pickup_at timestamptz,
  p_actor bigint,
  p_negative_override boolean DEFAULT false,
  p_override_reason text DEFAULT NULL,
  p_override_by bigint DEFAULT NULL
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

  PERFORM post_dispatch_stock(
    ARRAY[p_shipment_id],
    v_pickup,
    p_actor,
    coalesce(p_negative_override, false),
    p_override_reason,
    p_override_by
  );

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

COMMENT ON FUNCTION hand_over_hand_delivery(bigint, timestamptz, bigint, boolean, text, bigint) IS
  'Hands over a hand delivery and posts sale_dispatch once per order line. Same negative-stock rule as a loadsheet.';

COMMENT ON FUNCTION mark_courier_returned(bigint, timestamptz, bigint) IS
  'Sets the courier-returned flag and the shipment to returned. Does not change order status and does not post stock. return_receipt waits for the warehouse scan.';

INSERT INTO stock_locations (code, name, location_type, is_sellable, notes) VALUES
  (
    'WH',
    'Warehouse',
    'warehouse',
    true,
    'Sellable stock. The only location a future Shopify push would use.'
  ),
  (
    'DMG',
    'Damaged',
    'damaged',
    false,
    'Damaged returned pieces. Not sellable. Never pushed to Shopify.'
  ),
  (
    'AK-PRINT',
    'AK Printing',
    'printing_factory',
    false,
    'Printing factory. Not sellable. Never pushed to Shopify.'
  ),
  (
    'AW-PRINT',
    'Abdul Waleed Printing',
    'printing_factory',
    false,
    'Printing factory. Not sellable. Never pushed to Shopify.'
  ),
  (
    'ATT-PRINT',
    'ATT Printing',
    'printing_factory',
    false,
    'Printing-factory code from the stock spec. Not sellable. Never pushed to Shopify.'
  ),
  (
    'EMB',
    'Embroidery',
    'other',
    false,
    'Embroidery. The location-type list has no embroidery value, so this row is other. Not sellable.'
  ),
  (
    'CUT',
    'Cutting',
    'cutting',
    false,
    'Cutting. Not sellable. Never pushed to Shopify.'
  ),
  (
    'DHOBI',
    'Dhobi',
    'dhobi',
    false,
    'Dhobi. Not sellable. Never pushed to Shopify.'
  );

INSERT INTO users (email, display_name, role_id, kind, notes)
SELECT
  'owner.placeholder@selection.pk',
  'Owner placeholder',
  id,
  'person',
  'Placeholder acting user until sign-in exists. Not a real person.'
FROM roles
WHERE code = 'owner';

INSERT INTO users (email, display_name, role_id, kind, notes)
SELECT
  'manager.placeholder@selection.pk',
  'Manager placeholder',
  id,
  'person',
  'Placeholder acting user until sign-in exists. Not a real person.'
FROM roles
WHERE code = 'manager';
