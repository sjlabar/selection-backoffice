-- Opening stock is a physical count at cutover (04 section 5, 10 A.1.7, A.4 item 10, A.5).
-- A session is draft, then submitted, then approved.
-- Draft and submitted lines do not change stock_movements.
-- Approval posts one opening_balance per SKU and location, or a pending adjustment
-- when that SKU and location already has movements.
-- Open stock_opening_review rows block turning Shopify stock sync on.
-- Plain Postgres. No extensions. No Shopify calls and no credentials.

ALTER TYPE stock_opening_issue ADD VALUE IF NOT EXISTS 'zero_qty';
ALTER TYPE stock_opening_issue ADD VALUE IF NOT EXISTS 'non_numeric_qty';
ALTER TYPE stock_opening_issue ADD VALUE IF NOT EXISTS 'duplicate_line';
ALTER TYPE stock_opening_issue ADD VALUE IF NOT EXISTS 'not_counted';
ALTER TYPE stock_opening_issue ADD VALUE IF NOT EXISTS 'unknown_location';

ALTER TABLE stock_opening_review
  ADD COLUMN location_id bigint REFERENCES stock_locations (id),
  ADD COLUMN source_key text;

UPDATE stock_opening_review
SET source_key = 'opening:review:' || id::text
WHERE source_key IS NULL OR btrim(source_key) = '';

ALTER TABLE stock_opening_review
  ALTER COLUMN source_key SET NOT NULL;

ALTER TABLE stock_opening_review
  DROP CONSTRAINT stock_opening_review_row_key;

ALTER TABLE stock_opening_review
  ADD CONSTRAINT stock_opening_review_source_key UNIQUE (source_key, snapshot_taken_at),
  ADD CONSTRAINT stock_opening_review_source_key_not_blank CHECK (btrim(source_key) <> '');

COMMENT ON TABLE stock_opening_review IS
  'Count rows that must not become opening stock as written: negative, blank, zero, non-numeric, duplicate, unmatched, unknown location, or not counted.';

CREATE TYPE stock_count_status AS ENUM ('draft', 'submitted', 'approved');

CREATE TYPE stock_count_disposition AS ENUM ('opening', 'review', 'adjustment', 'matched');

CREATE TABLE stock_count_sessions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status stock_count_status NOT NULL DEFAULT 'draft',
  source_name text NOT NULL,
  snapshot_taken_at timestamptz NOT NULL,
  import_run_id bigint REFERENCES import_runs (id),
  notes text,
  created_by bigint REFERENCES users (id),
  submitted_by bigint REFERENCES users (id),
  submitted_at timestamptz,
  approved_by bigint REFERENCES users (id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT stock_count_sessions_source_not_blank CHECK (btrim(source_name) <> ''),
  CONSTRAINT stock_count_sessions_source_key UNIQUE (source_name),
  CONSTRAINT stock_count_sessions_submitted CHECK (
    status = 'draft' OR (submitted_by IS NOT NULL AND submitted_at IS NOT NULL)
  ),
  CONSTRAINT stock_count_sessions_approved CHECK (
    status <> 'approved' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)
  )
);

COMMENT ON TABLE stock_count_sessions IS
  'One physical count. Stock changes only when a manager or the owner approves it.';

CREATE TABLE stock_count_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id bigint NOT NULL REFERENCES stock_count_sessions (id) ON DELETE CASCADE,
  sku_text text NOT NULL,
  sku_id bigint REFERENCES skus (id),
  location_text text NOT NULL,
  location_id bigint REFERENCES stock_locations (id),
  qty_text text,
  counted_qty integer,
  source_key text NOT NULL,
  sheet_row integer,
  disposition stock_count_disposition NOT NULL,
  issue stock_opening_issue,
  on_hand_qty integer,
  difference_qty integer,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT stock_count_lines_sku_text_not_blank CHECK (btrim(sku_text) <> ''),
  CONSTRAINT stock_count_lines_location_text_not_blank CHECK (btrim(location_text) <> ''),
  CONSTRAINT stock_count_lines_source_key_not_blank CHECK (btrim(source_key) <> ''),
  CONSTRAINT stock_count_lines_key UNIQUE (session_id, source_key),
  CONSTRAINT stock_count_lines_counted_nonneg CHECK (counted_qty IS NULL OR counted_qty >= 0),
  CONSTRAINT stock_count_lines_review_issue CHECK ((disposition = 'review') = (issue IS NOT NULL)),
  CONSTRAINT stock_count_lines_opening_qty CHECK (
    disposition <> 'opening'
    OR (
      counted_qty IS NOT NULL
      AND counted_qty > 0
      AND sku_id IS NOT NULL
      AND location_id IS NOT NULL
    )
  ),
  CONSTRAINT stock_count_lines_adjustment_qty CHECK (
    disposition <> 'adjustment'
    OR (
      counted_qty IS NOT NULL
      AND counted_qty > 0
      AND sku_id IS NOT NULL
      AND location_id IS NOT NULL
      AND difference_qty IS NOT NULL
      AND difference_qty <> 0
    )
  ),
  CONSTRAINT stock_count_lines_matched CHECK (
    disposition <> 'matched'
    OR (
      counted_qty IS NOT NULL
      AND counted_qty > 0
      AND sku_id IS NOT NULL
      AND location_id IS NOT NULL
      AND difference_qty = 0
    )
  )
);

CREATE INDEX stock_count_lines_session_idx ON stock_count_lines (session_id, sheet_row, id);

COMMENT ON TABLE stock_count_lines IS
  'Counted pieces for one session. Review lines and unapproved lines do not change stock.';

CREATE FUNCTION stock_count_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status stock_count_status;
  v_session bigint;
BEGIN
  IF TG_TABLE_NAME = 'stock_count_sessions' THEN
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved' THEN
      RAISE EXCEPTION 'an approved count cannot be changed' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  v_session := CASE WHEN TG_OP = 'DELETE' THEN OLD.session_id ELSE NEW.session_id END;
  SELECT status INTO v_status FROM stock_count_sessions WHERE id = v_session;
  IF v_status = 'approved' THEN
    RAISE EXCEPTION 'an approved count cannot be edited' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER stock_count_sessions_guard
  BEFORE UPDATE ON stock_count_sessions
  FOR EACH ROW
  EXECUTE FUNCTION stock_count_guard();

CREATE TRIGGER stock_count_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON stock_count_lines
  FOR EACH ROW
  EXECUTE FUNCTION stock_count_guard();

-- Posts opening balances, or pending adjustments where stock already moved.
-- A second call on an approved session does nothing.
CREATE FUNCTION approve_stock_count_session(p_session_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status stock_count_status;
  v_source text;
  v_snapshot timestamptz;
  v_submitted_by bigint;
  v_line record;
  v_moves integer;
  v_on_hand integer;
  v_diff integer;
  v_reason text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF NOT user_has_permission(p_actor, 'approve') THEN
    RAISE EXCEPTION 'only a manager or the owner can approve an opening count'
      USING ERRCODE = '55000';
  END IF;

  SELECT status, source_name, snapshot_taken_at, submitted_by
    INTO v_status, v_source, v_snapshot, v_submitted_by
  FROM stock_count_sessions
  WHERE id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'count session % does not exist', p_session_id USING ERRCODE = '55000';
  END IF;
  IF v_status = 'approved' THEN
    RETURN;
  END IF;
  IF v_status IS DISTINCT FROM 'submitted' THEN
    RAISE EXCEPTION 'submit the count before it can be approved' USING ERRCODE = '55000';
  END IF;
  IF v_submitted_by = p_actor AND user_role_code(p_actor) IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'the approver must be a different person, unless they are the owner'
      USING ERRCODE = '55000';
  END IF;

  FOR v_line IN
    SELECT sku_id, location_id, counted_qty
    FROM stock_count_lines
    WHERE session_id = p_session_id
      AND issue IS NULL
      AND sku_id IS NOT NULL
      AND location_id IS NOT NULL
      AND counted_qty IS NOT NULL
      AND counted_qty > 0
    ORDER BY sku_id, location_id, id
  LOOP
    PERFORM 1 FROM skus WHERE id = v_line.sku_id FOR UPDATE;

    SELECT
      count(*)::integer,
      coalesce(sum(qty) FILTER (
        WHERE approval_status IS NULL OR approval_status = 'approved'
      ), 0)::integer
      INTO v_moves, v_on_hand
    FROM stock_movements
    WHERE sku_id = v_line.sku_id
      AND location_id = v_line.location_id
      AND (approval_status IS NULL OR approval_status IS DISTINCT FROM 'rejected');

    IF v_moves > 0 THEN
      v_diff := v_line.counted_qty - v_on_hand;
      IF v_diff <> 0 THEN
        v_reason := format(
          'Counted %s against on hand %s. Difference %s goes through adjustment approval instead of a second opening balance.',
          v_line.counted_qty,
          v_on_hand,
          v_diff
        );
        IF v_source LIKE 'EXAMPLE:%' THEN
          v_reason := 'EXAMPLE: ' || v_reason;
        END IF;
        PERFORM post_stock_movement(
          p_sku_id => v_line.sku_id,
          p_location_id => v_line.location_id,
          p_movement_type => 'adjustment',
          p_qty => v_diff,
          p_source_type => 'stock_count',
          p_source_key => 'count:' || p_session_id::text || ':' || v_line.sku_id::text || ':' || v_line.location_id::text,
          p_source_id => p_session_id,
          p_source_ref => v_source,
          p_approval_status => 'pending',
          p_reason => v_reason,
          p_occurred_at => v_snapshot,
          p_actor => p_actor
        );
      END IF;
    ELSE
      PERFORM post_opening_balance(
        p_sku_id => v_line.sku_id,
        p_location_id => v_line.location_id,
        p_qty => v_line.counted_qty,
        p_source_key => 'opening:count:' || p_session_id::text,
        p_source_ref => v_source,
        p_occurred_at => v_snapshot,
        p_actor => p_actor
      );
    END IF;
  END LOOP;

  UPDATE stock_count_sessions
  SET status = 'approved', approved_by = p_actor, approved_at = now()
  WHERE id = p_session_id;
END;
$$;

COMMENT ON FUNCTION approve_stock_count_session(bigint, bigint) IS
  'Posts one opening balance per counted SKU and location, or a pending adjustment when movements already exist. Review lines are skipped. Repeating the call does not post again.';

CREATE FUNCTION app_settings_guard_shopify_sync() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.key = 'shopify_inventory_sync_enabled' AND NEW.value = 'true' THEN
    IF EXISTS (SELECT 1 FROM stock_opening_review WHERE status = 'open') THEN
      RAISE EXCEPTION
        'open opening-stock review rows block Shopify stock sync. Resolve them before turning it on.'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER app_settings_guard_shopify_sync
  BEFORE INSERT OR UPDATE ON app_settings
  FOR EACH ROW
  EXECUTE FUNCTION app_settings_guard_shopify_sync();

COMMENT ON FUNCTION app_settings_guard_shopify_sync() IS
  'Keeps Shopify stock sync off while any opening-stock review row is open. Does not call Shopify.';
