-- Production lots (09, Part B).
-- Plain Postgres. No extensions.
--
-- Fabric is meters, not a SKU. A purchase is a supplier bill and, once approved,
-- a negative ledger entry. Processing charges and supplier payments use the same
-- approval flow as expenses. Only approved rows move a party balance or lot cost.
--
-- The stage chain is lot-level. Printing, embroidery, cutting, dhobi, suiting,
-- and packing do not post stock_movements. Stock enters the warehouse only when
-- a packing batch is stocked and its packing stage is done. A history batch
-- posts nothing: those pieces are already in the opening count.
--
-- Typed SKU cost is stored on the packing line and, after the owner approves it,
-- copied to sku_cost_history. Stock-in does not wait for that approval. Lot cost
-- (fabric issued + approved charges + approved lot expenses) is a check against
-- the typed costs, not a block.
--
-- Stock locations AK-PRINT, AW-PRINT, ATT-PRINT, EMB, CUT, and DHOBI already
-- exist. This migration does not add another printing location.

CREATE TYPE lot_stage AS ENUM (
  'fabric', 'printing', 'embroidery', 'cutting', 'dhobi', 'suiting', 'packing'
);

CREATE TYPE lot_status AS ENUM ('open', 'closed', 'cancelled');

CREATE TYPE lot_stage_status AS ENUM ('in_progress', 'done');

CREATE TYPE lot_qty_unit AS ENUM ('meters', 'pcs');

CREATE TYPE lot_cost_type AS ENUM (
  'fabric', 'printing', 'embroidery', 'cutting', 'dhobi', 'suiting', 'packing', 'other'
);

CREATE TYPE lot_batch_status AS ENUM ('draft', 'stocked', 'voided');

CREATE FUNCTION production_reject_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION '% stays in the database', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;

CREATE FUNCTION production_write_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_setting('selection.production_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION '% changes only through the production functions', TG_TABLE_NAME
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION production_write_on() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('selection.production_write', '1', true);
END;
$$;

CREATE FUNCTION production_write_off() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('selection.production_write', '', true);
END;
$$;

CREATE FUNCTION production_audit(
  p_table text,
  p_row_id bigint,
  p_action text,
  p_old jsonb,
  p_new jsonb,
  p_reason text,
  p_actor bigint
) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public
AS $$
  INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, reason, changed_by)
  VALUES (
    p_table,
    p_row_id,
    p_action,
    p_old,
    p_new,
    NULLIF(btrim(coalesce(p_reason, '')), ''),
    p_actor
  );
$$;

CREATE FUNCTION production_require_date(p_date date) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_date IS NULL THEN
    RAISE EXCEPTION 'a date is required' USING ERRCODE = '55000';
  END IF;
  IF p_date > current_date THEN
    RAISE EXCEPTION 'the date is not in the future' USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE FUNCTION production_require_supplier(p_party_id bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_party_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM parties WHERE id = p_party_id AND is_supplier AND is_active
  ) THEN
    RAISE EXCEPTION 'the supplier has to be an active supplier party' USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE FUNCTION production_require_entry(p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF expense_actor_role(p_actor) NOT IN ('owner', 'manager', 'accountant') THEN
    RAISE EXCEPTION 'only an accountant, a manager, or the owner can enter production'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE FUNCTION production_require_manage(p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF expense_actor_role(p_actor) NOT IN ('owner', 'manager') THEN
    RAISE EXCEPTION 'only a manager or the owner can change a production lot'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE TABLE production_lots (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lot_no text NOT NULL,
  design_name text NOT NULL,
  product_id bigint REFERENCES products (id),
  fabric_type text,
  expected_pcs integer,
  status lot_status NOT NULL DEFAULT 'open',
  notes text,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  closed_by bigint REFERENCES users (id),

  CONSTRAINT production_lots_no_key UNIQUE (lot_no),
  CONSTRAINT production_lots_no_not_blank CHECK (btrim(lot_no) <> ''),
  CONSTRAINT production_lots_design_not_blank CHECK (btrim(design_name) <> ''),
  CONSTRAINT production_lots_expected CHECK (expected_pcs IS NULL OR expected_pcs > 0),
  CONSTRAINT production_lots_closed CHECK (
    status <> 'closed' OR (closed_at IS NOT NULL AND closed_by IS NOT NULL)
  )
);

CREATE INDEX production_lots_status_idx ON production_lots (status);

CREATE TRIGGER production_lots_reject_delete
  BEFORE DELETE ON production_lots
  FOR EACH ROW
  EXECUTE FUNCTION production_reject_delete();

CREATE TRIGGER production_lots_write_guard
  BEFORE INSERT OR UPDATE ON production_lots
  FOR EACH ROW
  EXECUTE FUNCTION production_write_guard();

COMMENT ON TABLE production_lots IS
  'One production lot. Stage order is not enforced. Stock is not stored on this row.';

CREATE TABLE fabric_purchases (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purchase_no text NOT NULL,
  purchase_date date NOT NULL,
  supplier_party_id bigint NOT NULL REFERENCES parties (id),
  fabric_type text NOT NULL,
  design_colour text,
  qty_meters numeric(10, 2) NOT NULL,
  rate_per_meter numeric(10, 2) NOT NULL,
  total_cost numeric(12, 2) GENERATED ALWAYS AS (round(qty_meters * rate_per_meter, 2)) STORED,
  invoice_ref text,
  notes text,
  status expense_status NOT NULL DEFAULT 'draft',
  submitted_by bigint REFERENCES users (id),
  submitted_at timestamptz,
  approved_by bigint REFERENCES users (id),
  approved_at timestamptz,
  void_reason text,
  entered_by bigint NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT fabric_purchases_no_key UNIQUE (purchase_no),
  CONSTRAINT fabric_purchases_no_not_blank CHECK (btrim(purchase_no) <> ''),
  CONSTRAINT fabric_purchases_type_not_blank CHECK (btrim(fabric_type) <> ''),
  CONSTRAINT fabric_purchases_qty CHECK (qty_meters > 0),
  CONSTRAINT fabric_purchases_rate CHECK (rate_per_meter > 0),
  CONSTRAINT fabric_purchases_approved CHECK (status <> 'approved' OR approved_at IS NOT NULL),
  CONSTRAINT fabric_purchases_void_reason CHECK (
    status <> 'voided' OR (void_reason IS NOT NULL AND btrim(void_reason) <> '')
  )
);

CREATE INDEX fabric_purchases_supplier_idx ON fabric_purchases (supplier_party_id, purchase_date);

CREATE TRIGGER fabric_purchases_reject_delete
  BEFORE DELETE ON fabric_purchases
  FOR EACH ROW
  EXECUTE FUNCTION production_reject_delete();

CREATE TRIGGER fabric_purchases_write_guard
  BEFORE INSERT OR UPDATE ON fabric_purchases
  FOR EACH ROW
  EXECUTE FUNCTION production_write_guard();

COMMENT ON TABLE fabric_purchases IS
  'Fabric bought in meters. Approved rows are what we owe the supplier. Paid and balance are not stored.';

CREATE TABLE lot_fabric_issues (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lot_id bigint NOT NULL REFERENCES production_lots (id),
  fabric_purchase_id bigint NOT NULL REFERENCES fabric_purchases (id),
  meters_issued numeric(10, 2) NOT NULL,
  issued_date date,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT lot_fabric_issues_key UNIQUE (lot_id, fabric_purchase_id),
  CONSTRAINT lot_fabric_issues_qty CHECK (meters_issued > 0)
);

CREATE INDEX lot_fabric_issues_purchase_idx ON lot_fabric_issues (fabric_purchase_id);

CREATE TRIGGER lot_fabric_issues_reject_delete
  BEFORE DELETE ON lot_fabric_issues
  FOR EACH ROW
  EXECUTE FUNCTION production_reject_delete();

CREATE TRIGGER lot_fabric_issues_write_guard
  BEFORE INSERT OR UPDATE ON lot_fabric_issues
  FOR EACH ROW
  EXECUTE FUNCTION production_write_guard();

COMMENT ON TABLE lot_fabric_issues IS
  'Meters from a purchase put into a lot. Issued meters cannot exceed the meters bought.';

CREATE TABLE lot_stages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lot_id bigint NOT NULL REFERENCES production_lots (id),
  stage lot_stage NOT NULL,
  batch_no smallint NOT NULL DEFAULT 1,
  vendor_party_id bigint REFERENCES parties (id),
  location_id bigint REFERENCES stock_locations (id),
  unit_in lot_qty_unit NOT NULL DEFAULT 'meters',
  qty_sent numeric(12, 2),
  sent_date date,
  unit_out lot_qty_unit NOT NULL DEFAULT 'meters',
  qty_received numeric(12, 2),
  received_date date,
  status lot_stage_status NOT NULL DEFAULT 'in_progress',
  notes text,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT lot_stages_key UNIQUE (lot_id, stage, batch_no),
  CONSTRAINT lot_stages_id_stage_key UNIQUE (id, stage),
  CONSTRAINT lot_stages_batch_pos CHECK (batch_no >= 1),
  CONSTRAINT lot_stages_qty CHECK (
    (qty_sent IS NULL OR qty_sent >= 0) AND (qty_received IS NULL OR qty_received >= 0)
  ),
  CONSTRAINT lot_stages_dates CHECK (
    received_date IS NULL OR sent_date IS NULL OR received_date >= sent_date
  ),
  CONSTRAINT lot_stages_done CHECK (status <> 'done' OR received_date IS NOT NULL)
);

CREATE INDEX lot_stages_lot_idx ON lot_stages (lot_id, stage);
CREATE INDEX lot_stages_open_idx ON lot_stages (status) WHERE status = 'in_progress';

CREATE TRIGGER lot_stages_set_updated_at
  BEFORE UPDATE ON lot_stages
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER lot_stages_reject_delete
  BEFORE DELETE ON lot_stages
  FOR EACH ROW
  EXECUTE FUNCTION production_reject_delete();

CREATE TRIGGER lot_stages_write_guard
  BEFORE INSERT OR UPDATE ON lot_stages
  FOR EACH ROW
  EXECUTE FUNCTION production_write_guard();

COMMENT ON TABLE lot_stages IS
  'Where the goods are. Quantities are meters until cutting, then pieces. Not SKU stock.';

CREATE TABLE lot_packing_batches (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lot_id bigint NOT NULL REFERENCES production_lots (id),
  batch_no smallint NOT NULL DEFAULT 1,
  packing_stage_id bigint NOT NULL,
  stage_check lot_stage NOT NULL DEFAULT 'packing',
  packed_date date NOT NULL,
  status lot_batch_status NOT NULL DEFAULT 'draft',
  is_history_import boolean NOT NULL DEFAULT false,
  stocked_at timestamptz,
  stocked_by bigint REFERENCES users (id),
  void_reason text,
  notes text,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT lot_packing_batches_key UNIQUE (lot_id, batch_no),
  CONSTRAINT lot_packing_batches_batch_pos CHECK (batch_no >= 1),
  CONSTRAINT lot_packing_batches_stage_fk FOREIGN KEY (packing_stage_id, stage_check)
    REFERENCES lot_stages (id, stage),
  CONSTRAINT lot_packing_batches_stage_is_packing CHECK (stage_check = 'packing'),
  CONSTRAINT lot_packing_batches_stocked CHECK (
    status <> 'stocked' OR (stocked_at IS NOT NULL AND stocked_by IS NOT NULL)
  ),
  CONSTRAINT lot_packing_batches_void CHECK (
    status <> 'voided' OR (void_reason IS NOT NULL AND btrim(void_reason) <> '')
  )
);

CREATE INDEX lot_packing_batches_stage_idx ON lot_packing_batches (packing_stage_id);

CREATE FUNCTION lot_packing_batches_lot_match() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM lot_stages
    WHERE id = NEW.packing_stage_id
      AND lot_id = NEW.lot_id
      AND stage = 'packing'
  ) THEN
    RAISE EXCEPTION 'the packing stage belongs to this lot' USING ERRCODE = '55000';
  END IF;
  IF NEW.status = 'stocked' AND NOT EXISTS (
    SELECT 1 FROM lot_stages WHERE id = NEW.packing_stage_id AND status = 'done'
  ) THEN
    RAISE EXCEPTION 'stock goes in only when the packing stage is done' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER lot_packing_batches_reject_delete
  BEFORE DELETE ON lot_packing_batches
  FOR EACH ROW
  EXECUTE FUNCTION production_reject_delete();

CREATE TRIGGER lot_packing_batches_write_guard
  BEFORE INSERT OR UPDATE ON lot_packing_batches
  FOR EACH ROW
  EXECUTE FUNCTION production_write_guard();

CREATE TRIGGER lot_packing_batches_lot_match
  BEFORE INSERT OR UPDATE ON lot_packing_batches
  FOR EACH ROW
  EXECUTE FUNCTION lot_packing_batches_lot_match();

COMMENT ON TABLE lot_packing_batches IS
  'Packed pieces. Stock is posted only when status becomes stocked and the packing stage is done.';
COMMENT ON COLUMN lot_packing_batches.is_history_import IS
  'Pieces already in the opening count. Stocking this batch posts no movement.';

CREATE TABLE lot_packing_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id bigint NOT NULL REFERENCES lot_packing_batches (id),
  sku_id bigint NOT NULL REFERENCES skus (id),
  qty_packed integer NOT NULL,
  unit_cost numeric(12, 2),
  cost_status expense_status NOT NULL DEFAULT 'draft',
  cost_entered_by bigint REFERENCES users (id),
  cost_entered_at timestamptz,
  cost_approved_by bigint REFERENCES users (id),
  cost_approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT lot_packing_lines_key UNIQUE (batch_id, sku_id),
  CONSTRAINT lot_packing_lines_qty CHECK (qty_packed > 0),
  CONSTRAINT lot_packing_lines_cost CHECK (unit_cost IS NULL OR unit_cost > 0),
  CONSTRAINT lot_packing_lines_cost_present CHECK (
    cost_status IN ('draft', 'voided') OR unit_cost IS NOT NULL
  ),
  CONSTRAINT lot_packing_lines_cost_approved CHECK (
    cost_status <> 'approved'
    OR (unit_cost IS NOT NULL AND cost_approved_at IS NOT NULL AND cost_approved_by IS NOT NULL)
  )
);

CREATE INDEX lot_packing_lines_sku_idx ON lot_packing_lines (sku_id);

CREATE FUNCTION lot_packing_lines_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_setting('selection.production_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'a packing line changes only through the production functions'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (
      SELECT 1 FROM lot_packing_batches WHERE id = OLD.batch_id AND status = 'draft'
    ) THEN
      RAISE EXCEPTION 'a packing line stays once the batch is stocked or voided'
        USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND EXISTS (
    SELECT 1 FROM lot_packing_batches WHERE id = NEW.batch_id AND status <> 'draft'
  ) THEN
    IF NEW.sku_id IS DISTINCT FROM OLD.sku_id
      OR NEW.qty_packed IS DISTINCT FROM OLD.qty_packed
      OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
    THEN
      RAISE EXCEPTION 'packed quantities stay once the batch is stocked or voided'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.cost_status = 'approved' AND (
    NEW.unit_cost IS DISTINCT FROM OLD.unit_cost
    OR NEW.cost_status IS DISTINCT FROM 'approved'
  ) THEN
    RAISE EXCEPTION 'an approved SKU cost stays in the cost history' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER lot_packing_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON lot_packing_lines
  FOR EACH ROW
  EXECUTE FUNCTION lot_packing_lines_guard();

COMMENT ON TABLE lot_packing_lines IS
  'SKU split of a packed batch. unit_cost is typed by hand. The owner approves it into sku_cost_history.';
COMMENT ON COLUMN lot_packing_lines.unit_cost IS
  'Typed cost per piece, PKR. Shown to the owner only, once sign-in exists.';

CREATE TABLE lot_charges (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lot_id bigint NOT NULL REFERENCES production_lots (id),
  lot_stage_id bigint REFERENCES lot_stages (id),
  cost_type lot_cost_type NOT NULL,
  vendor_party_id bigint NOT NULL REFERENCES parties (id),
  charge_date date NOT NULL,
  qty_billed numeric(12, 2),
  rate numeric(12, 2),
  amount numeric(12, 2) NOT NULL,
  invoice_ref text,
  description text,
  status expense_status NOT NULL DEFAULT 'draft',
  submitted_by bigint REFERENCES users (id),
  submitted_at timestamptz,
  approved_by bigint REFERENCES users (id),
  approved_at timestamptz,
  void_reason text,
  source_key text,
  entered_by bigint NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT lot_charges_amount CHECK (amount > 0),
  CONSTRAINT lot_charges_type CHECK (cost_type <> 'fabric'),
  CONSTRAINT lot_charges_approved CHECK (status <> 'approved' OR approved_at IS NOT NULL),
  CONSTRAINT lot_charges_void_reason CHECK (
    status <> 'voided' OR (void_reason IS NOT NULL AND btrim(void_reason) <> '')
  )
);

CREATE UNIQUE INDEX lot_charges_invoice_key
  ON lot_charges (vendor_party_id, invoice_ref)
  WHERE invoice_ref IS NOT NULL AND status <> 'voided';

CREATE UNIQUE INDEX lot_charges_source_key
  ON lot_charges (source_key)
  WHERE source_key IS NOT NULL AND status <> 'voided';

CREATE INDEX lot_charges_lot_idx ON lot_charges (lot_id);

CREATE TRIGGER lot_charges_reject_delete
  BEFORE DELETE ON lot_charges
  FOR EACH ROW
  EXECUTE FUNCTION production_reject_delete();

CREATE TRIGGER lot_charges_write_guard
  BEFORE INSERT OR UPDATE ON lot_charges
  FOR EACH ROW
  EXECUTE FUNCTION production_write_guard();

COMMENT ON TABLE lot_charges IS
  'A vendor bill for a lot. Fabric cost stays on the purchase. Approved rows are payables and lot cost.';

CREATE TABLE supplier_payments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  party_id bigint NOT NULL REFERENCES parties (id),
  payment_date date NOT NULL,
  amount numeric(12, 2) NOT NULL,
  paid_from_account_id bigint NOT NULL REFERENCES money_accounts (id),
  payment_reference text,
  lot_id bigint REFERENCES production_lots (id),
  notes text,
  status expense_status NOT NULL DEFAULT 'draft',
  submitted_by bigint REFERENCES users (id),
  submitted_at timestamptz,
  approved_by bigint REFERENCES users (id),
  approved_at timestamptz,
  void_reason text,
  entered_by bigint NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT supplier_payments_amount CHECK (amount > 0),
  CONSTRAINT supplier_payments_approved CHECK (status <> 'approved' OR approved_at IS NOT NULL),
  CONSTRAINT supplier_payments_void_reason CHECK (
    status <> 'voided' OR (void_reason IS NOT NULL AND btrim(void_reason) <> '')
  )
);

CREATE INDEX supplier_payments_party_idx ON supplier_payments (party_id, payment_date);
CREATE INDEX supplier_payments_lot_idx ON supplier_payments (lot_id) WHERE lot_id IS NOT NULL;

CREATE TRIGGER supplier_payments_reject_delete
  BEFORE DELETE ON supplier_payments
  FOR EACH ROW
  EXECUTE FUNCTION production_reject_delete();

CREATE TRIGGER supplier_payments_write_guard
  BEFORE INSERT OR UPDATE ON supplier_payments
  FOR EACH ROW
  EXECUTE FUNCTION production_write_guard();

COMMENT ON TABLE supplier_payments IS
  'Money paid to a supplier from a money account. Not an expense: the cost is already on the purchase or the charge.';

-- Hooks that waited for production_lots.
ALTER TABLE expenses
  ADD CONSTRAINT expenses_production_lot_fk
  FOREIGN KEY (production_lot_id) REFERENCES production_lots (id);

CREATE INDEX expenses_production_lot_idx ON expenses (production_lot_id) WHERE production_lot_id IS NOT NULL;

COMMENT ON COLUMN expenses.production_lot_id IS
  'Production lot. On a production category this is lot cost, not an operating expense.';

COMMENT ON COLUMN expenses.vendor_id IS
  'Supplier party. Must be an active supplier.';

ALTER TABLE sku_cost_history
  ADD CONSTRAINT sku_cost_history_lot_fk
  FOREIGN KEY (production_lot_id) REFERENCES production_lots (id);

COMMENT ON COLUMN sku_cost_history.production_lot_id IS
  'Set when source is production_lot, after the owner approves a typed packing cost.';

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_production_lot_fk
  FOREIGN KEY (production_lot_id) REFERENCES production_lots (id);

CREATE INDEX stock_movements_production_lot_idx
  ON stock_movements (production_lot_id)
  WHERE production_lot_id IS NOT NULL;

COMMENT ON COLUMN stock_movements.production_lot_id IS
  'Lot that posted this row. A packing receipt uses source_key lot:<lot id>:b<batch no>:<sku id>.';

CREATE FUNCTION expenses_production_lot() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status lot_status;
BEGIN
  IF NEW.production_lot_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT status INTO v_status FROM production_lots WHERE id = NEW.production_lot_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that production lot does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_status = 'cancelled' THEN
    RAISE EXCEPTION 'that production lot is cancelled' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM expense_categories WHERE id = NEW.category_id AND is_production
  ) THEN
    RAISE EXCEPTION 'a lot link is only for a production category' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER expenses_production_lot
  BEFORE INSERT OR UPDATE OF production_lot_id, category_id ON expenses
  FOR EACH ROW
  EXECUTE FUNCTION expenses_production_lot();

CREATE FUNCTION lot_fabric_issues_cap() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_bought numeric(10, 2);
  v_issued numeric(10, 2);
  v_status expense_status;
BEGIN
  SELECT fp.qty_meters, fp.status, coalesce(sum(i.meters_issued), 0)
    INTO v_bought, v_status, v_issued
  FROM fabric_purchases AS fp
  LEFT JOIN lot_fabric_issues AS i ON i.fabric_purchase_id = fp.id
  WHERE fp.id = NEW.fabric_purchase_id
  GROUP BY fp.id;
  IF v_status = 'voided' THEN
    RAISE EXCEPTION 'that fabric purchase is voided' USING ERRCODE = '55000';
  END IF;
  IF v_status IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'fabric is issued only from an approved purchase' USING ERRCODE = '55000';
  END IF;
  IF v_issued > v_bought THEN
    RAISE EXCEPTION 'meters issued cannot exceed the meters bought' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER lot_fabric_issues_cap
  AFTER INSERT OR UPDATE ON lot_fabric_issues
  FOR EACH ROW
  EXECUTE FUNCTION lot_fabric_issues_cap();

CREATE FUNCTION next_fabric_purchase_no(p_on date) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prefix text;
  v_n integer;
BEGIN
  PERFORM production_require_date(p_on);
  v_prefix := 'P-' || to_char(p_on, 'YYMMDD') || '-';
  PERFORM pg_advisory_xact_lock(hashtext('fabric:' || v_prefix));
  SELECT coalesce(max((substring(purchase_no FROM length(v_prefix) + 1))::integer), 0) + 1
    INTO v_n
  FROM fabric_purchases
  WHERE purchase_no ~ ('^' || v_prefix || '[0-9]+$');
  RETURN v_prefix || lpad(v_n::text, 3, '0');
END;
$$;

CREATE FUNCTION next_lot_no(p_on date) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prefix text;
  v_n integer;
BEGIN
  PERFORM production_require_date(p_on);
  v_prefix := 'L-' || to_char(p_on, 'YYMMDD') || '-';
  PERFORM pg_advisory_xact_lock(hashtext('lot:' || v_prefix));
  SELECT coalesce(max((substring(lot_no FROM length(v_prefix) + 1))::integer), 0) + 1
    INTO v_n
  FROM production_lots
  WHERE lot_no ~ ('^' || v_prefix || '[0-9]+$');
  RETURN v_prefix || lpad(v_n::text, 3, '0');
END;
$$;

CREATE FUNCTION save_fabric_purchase(
  p_id bigint,
  p_purchase_date date,
  p_supplier_party_id bigint,
  p_fabric_type text,
  p_design_colour text,
  p_qty_meters numeric,
  p_rate_per_meter numeric,
  p_invoice_ref text,
  p_notes text,
  p_submit boolean,
  p_actor bigint,
  p_purchase_no text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_no text;
  v_type text;
  v_status expense_status;
  v_old jsonb;
BEGIN
  PERFORM production_require_entry(p_actor);
  PERFORM production_require_date(p_purchase_date);
  PERFORM production_require_supplier(p_supplier_party_id);
  v_type := btrim(coalesce(p_fabric_type, ''));
  IF v_type = '' THEN
    RAISE EXCEPTION 'fabric needs a type' USING ERRCODE = '55000';
  END IF;
  IF p_qty_meters IS NULL OR p_qty_meters <= 0 OR p_rate_per_meter IS NULL OR p_rate_per_meter <= 0 THEN
    RAISE EXCEPTION 'meters and the rate have to be above zero' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    IF p_id IS NULL THEN
      v_no := NULLIF(btrim(coalesce(p_purchase_no, '')), '');
      IF v_no IS NULL THEN
        v_no := next_fabric_purchase_no(p_purchase_date);
      END IF;
      INSERT INTO fabric_purchases (
        purchase_no, purchase_date, supplier_party_id, fabric_type, design_colour,
        qty_meters, rate_per_meter, invoice_ref, notes, status,
        submitted_by, submitted_at, entered_by
      ) VALUES (
        v_no,
        p_purchase_date,
        p_supplier_party_id,
        v_type,
        NULLIF(btrim(coalesce(p_design_colour, '')), ''),
        p_qty_meters,
        p_rate_per_meter,
        NULLIF(btrim(coalesce(p_invoice_ref, '')), ''),
        NULLIF(btrim(coalesce(p_notes, '')), ''),
        CASE WHEN coalesce(p_submit, false) THEN 'submitted'::expense_status ELSE 'draft'::expense_status END,
        CASE WHEN coalesce(p_submit, false) THEN p_actor ELSE NULL END,
        CASE WHEN coalesce(p_submit, false) THEN now() ELSE NULL END,
        p_actor
      )
      RETURNING id INTO v_id;
      PERFORM production_audit('fabric_purchases', v_id, 'insert', NULL, jsonb_build_object('purchase_no', v_no), NULL, p_actor);
    ELSE
      SELECT status, jsonb_build_object('qty_meters', qty_meters, 'rate_per_meter', rate_per_meter)
        INTO v_status, v_old
      FROM fabric_purchases
      WHERE id = p_id
      FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'that fabric purchase does not exist' USING ERRCODE = '55000';
      END IF;
      IF v_status NOT IN ('draft', 'submitted') THEN
        RAISE EXCEPTION 'only a draft or submitted purchase can be edited' USING ERRCODE = '55000';
      END IF;
      UPDATE fabric_purchases
      SET purchase_date = p_purchase_date,
          supplier_party_id = p_supplier_party_id,
          fabric_type = v_type,
          design_colour = NULLIF(btrim(coalesce(p_design_colour, '')), ''),
          qty_meters = p_qty_meters,
          rate_per_meter = p_rate_per_meter,
          invoice_ref = NULLIF(btrim(coalesce(p_invoice_ref, '')), ''),
          notes = NULLIF(btrim(coalesce(p_notes, '')), '')
      WHERE id = p_id;
      v_id := p_id;
      PERFORM production_audit('fabric_purchases', v_id, 'update', v_old, jsonb_build_object('qty_meters', p_qty_meters), NULL, p_actor);
    END IF;
    PERFORM production_write_off();
  EXCEPTION WHEN unique_violation THEN
    PERFORM production_write_off();
    RAISE EXCEPTION 'that purchase number is already used' USING ERRCODE = '55000';
  WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION save_fabric_purchase(
  bigint, date, bigint, text, text, numeric, numeric, text, text, boolean, bigint, text
) IS
  'Enters or edits a fabric purchase. The number does not change on edit. Approval is separate.';

CREATE FUNCTION save_production_lot(
  p_id bigint,
  p_design_name text,
  p_product_id bigint,
  p_fabric_type text,
  p_expected_pcs integer,
  p_notes text,
  p_actor bigint,
  p_lot_no text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_no text;
  v_name text;
  v_status lot_status;
BEGIN
  PERFORM production_require_manage(p_actor);
  v_name := btrim(coalesce(p_design_name, ''));
  IF v_name = '' THEN
    RAISE EXCEPTION 'a lot needs a design name' USING ERRCODE = '55000';
  END IF;
  IF p_expected_pcs IS NOT NULL AND p_expected_pcs <= 0 THEN
    RAISE EXCEPTION 'expected pieces have to be above zero' USING ERRCODE = '55000';
  END IF;
  IF p_product_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM products WHERE id = p_product_id) THEN
    RAISE EXCEPTION 'that product does not exist' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    IF p_id IS NULL THEN
      v_no := NULLIF(btrim(coalesce(p_lot_no, '')), '');
      IF v_no IS NULL THEN
        v_no := next_lot_no(current_date);
      END IF;
      INSERT INTO production_lots (lot_no, design_name, product_id, fabric_type, expected_pcs, notes, created_by)
      VALUES (
        v_no,
        v_name,
        p_product_id,
        NULLIF(btrim(coalesce(p_fabric_type, '')), ''),
        p_expected_pcs,
        NULLIF(btrim(coalesce(p_notes, '')), ''),
        p_actor
      )
      RETURNING id INTO v_id;
      PERFORM production_audit('production_lots', v_id, 'insert', NULL, jsonb_build_object('lot_no', v_no), NULL, p_actor);
    ELSE
      SELECT status INTO v_status FROM production_lots WHERE id = p_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'that production lot does not exist' USING ERRCODE = '55000';
      END IF;
      IF v_status <> 'open' THEN
        RAISE EXCEPTION 'that production lot is not open' USING ERRCODE = '55000';
      END IF;
      UPDATE production_lots
      SET design_name = v_name,
          product_id = p_product_id,
          fabric_type = NULLIF(btrim(coalesce(p_fabric_type, '')), ''),
          expected_pcs = p_expected_pcs,
          notes = NULLIF(btrim(coalesce(p_notes, '')), '')
      WHERE id = p_id;
      v_id := p_id;
      PERFORM production_audit('production_lots', v_id, 'update', NULL, jsonb_build_object('design_name', v_name), NULL, p_actor);
    END IF;
    PERFORM production_write_off();
  EXCEPTION WHEN unique_violation THEN
    PERFORM production_write_off();
    RAISE EXCEPTION 'that lot number is already used' USING ERRCODE = '55000';
  WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
  RETURN v_id;
END;
$$;

CREATE FUNCTION set_production_lot_status(
  p_id bigint,
  p_status lot_status,
  p_reason text,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status lot_status;
  v_reason text;
BEGIN
  PERFORM production_require_manage(p_actor);
  v_reason := NULLIF(btrim(coalesce(p_reason, '')), '');
  IF p_status IS NULL OR p_status = 'open' THEN
    RAISE EXCEPTION 'a lot is closed or cancelled from open' USING ERRCODE = '55000';
  END IF;
  IF p_status = 'cancelled' AND v_reason IS NULL THEN
    RAISE EXCEPTION 'a void reason is required' USING ERRCODE = '55000';
  END IF;
  SELECT status INTO v_status FROM production_lots WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that production lot does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'that production lot is not open' USING ERRCODE = '55000';
  END IF;
  IF p_status = 'cancelled' AND EXISTS (
    SELECT 1 FROM lot_packing_batches WHERE lot_id = p_id AND status = 'stocked'
  ) THEN
    RAISE EXCEPTION 'void the stocked batches before cancelling the lot' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    UPDATE production_lots
    SET status = p_status,
        closed_at = CASE WHEN p_status = 'closed' THEN now() ELSE NULL END,
        closed_by = CASE WHEN p_status = 'closed' THEN p_actor ELSE NULL END,
        notes = CASE
          WHEN p_status = 'cancelled' THEN concat_ws(E'\n', notes, v_reason)
          ELSE notes
        END
    WHERE id = p_id;
    PERFORM production_audit(
      'production_lots', p_id, 'update',
      jsonb_build_object('status', v_status),
      jsonb_build_object('status', p_status),
      v_reason,
      p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION set_production_lot_status(bigint, lot_status, text, bigint) IS
  'Closes or cancels an open lot. Cancelling needs a reason and no stocked batch.';

CREATE FUNCTION issue_lot_fabric(
  p_lot_id bigint,
  p_fabric_purchase_id bigint,
  p_meters numeric,
  p_issued_date date,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_status lot_status;
BEGIN
  PERFORM production_require_manage(p_actor);
  IF p_issued_date IS NOT NULL THEN
    PERFORM production_require_date(p_issued_date);
  END IF;
  IF p_meters IS NULL OR p_meters <= 0 THEN
    RAISE EXCEPTION 'meters issued have to be above zero' USING ERRCODE = '55000';
  END IF;
  SELECT status INTO v_status FROM production_lots WHERE id = p_lot_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that production lot does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'that production lot is not open' USING ERRCODE = '55000';
  END IF;
  PERFORM 1 FROM fabric_purchases WHERE id = p_fabric_purchase_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that fabric purchase does not exist' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    INSERT INTO lot_fabric_issues (lot_id, fabric_purchase_id, meters_issued, issued_date)
    VALUES (p_lot_id, p_fabric_purchase_id, p_meters, p_issued_date)
    ON CONFLICT ON CONSTRAINT lot_fabric_issues_key
    DO UPDATE SET meters_issued = EXCLUDED.meters_issued, issued_date = EXCLUDED.issued_date
    RETURNING id INTO v_id;
    PERFORM production_audit(
      'lot_fabric_issues', v_id, 'update', NULL,
      jsonb_build_object('meters_issued', p_meters, 'lot_id', p_lot_id),
      NULL, p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION issue_lot_fabric(bigint, bigint, numeric, date, bigint) IS
  'Puts meters from an approved purchase onto a lot. The same purchase and lot updates the meters.';

CREATE FUNCTION save_lot_stage(
  p_lot_id bigint,
  p_stage lot_stage,
  p_batch_no smallint,
  p_vendor_party_id bigint,
  p_location_id bigint,
  p_unit_in lot_qty_unit,
  p_qty_sent numeric,
  p_sent_date date,
  p_unit_out lot_qty_unit,
  p_qty_received numeric,
  p_received_date date,
  p_mark_done boolean,
  p_notes text,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_status lot_status;
  v_done boolean;
  v_received date;
BEGIN
  PERFORM production_require_manage(p_actor);
  SELECT status INTO v_status FROM production_lots WHERE id = p_lot_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that production lot does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'that production lot is not open' USING ERRCODE = '55000';
  END IF;
  IF p_stage IS NULL THEN
    RAISE EXCEPTION 'a stage is required' USING ERRCODE = '55000';
  END IF;
  IF coalesce(p_batch_no, 1) < 1 THEN
    RAISE EXCEPTION 'the batch number has to be at least 1' USING ERRCODE = '55000';
  END IF;
  IF p_vendor_party_id IS NOT NULL THEN
    PERFORM production_require_supplier(p_vendor_party_id);
  END IF;
  IF p_location_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM stock_locations WHERE id = p_location_id AND is_active AND NOT is_sellable
  ) THEN
    RAISE EXCEPTION 'a lot stage sits at a non-sellable location' USING ERRCODE = '55000';
  END IF;
  IF p_sent_date IS NOT NULL THEN
    PERFORM production_require_date(p_sent_date);
  END IF;
  IF p_received_date IS NOT NULL THEN
    PERFORM production_require_date(p_received_date);
  END IF;
  IF (p_qty_sent IS NOT NULL AND p_qty_sent < 0) OR (p_qty_received IS NOT NULL AND p_qty_received < 0) THEN
    RAISE EXCEPTION 'a stage quantity cannot be negative' USING ERRCODE = '55000';
  END IF;
  v_done := coalesce(p_mark_done, false);
  v_received := p_received_date;
  IF v_done AND v_received IS NULL THEN
    RAISE EXCEPTION 'a finished stage needs the received date' USING ERRCODE = '55000';
  END IF;
  IF v_done AND p_qty_received IS NULL THEN
    RAISE EXCEPTION 'a finished stage needs the received quantity' USING ERRCODE = '55000';
  END IF;
  IF NOT v_done AND EXISTS (
    SELECT 1
    FROM lot_packing_batches AS b
    JOIN lot_stages AS s ON s.id = b.packing_stage_id
    WHERE s.lot_id = p_lot_id
      AND s.stage = p_stage
      AND s.batch_no = coalesce(p_batch_no, 1)
      AND b.status = 'stocked'
  ) THEN
    RAISE EXCEPTION 'a stocked packing stage stays done' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    INSERT INTO lot_stages (
      lot_id, stage, batch_no, vendor_party_id, location_id,
      unit_in, qty_sent, sent_date, unit_out, qty_received, received_date,
      status, notes, created_by
    ) VALUES (
      p_lot_id,
      p_stage,
      coalesce(p_batch_no, 1),
      p_vendor_party_id,
      p_location_id,
      coalesce(p_unit_in, 'meters'),
      p_qty_sent,
      p_sent_date,
      coalesce(p_unit_out, 'meters'),
      p_qty_received,
      v_received,
      CASE WHEN v_done THEN 'done'::lot_stage_status ELSE 'in_progress'::lot_stage_status END,
      NULLIF(btrim(coalesce(p_notes, '')), ''),
      p_actor
    )
    ON CONFLICT ON CONSTRAINT lot_stages_key
    DO UPDATE SET
      vendor_party_id = EXCLUDED.vendor_party_id,
      location_id = EXCLUDED.location_id,
      unit_in = EXCLUDED.unit_in,
      qty_sent = EXCLUDED.qty_sent,
      sent_date = EXCLUDED.sent_date,
      unit_out = EXCLUDED.unit_out,
      qty_received = EXCLUDED.qty_received,
      received_date = EXCLUDED.received_date,
      status = EXCLUDED.status,
      notes = EXCLUDED.notes
    RETURNING id INTO v_id;
    PERFORM production_audit(
      'lot_stages', v_id, 'update', NULL,
      jsonb_build_object('stage', p_stage, 'status', CASE WHEN v_done THEN 'done' ELSE 'in_progress' END),
      NULL, p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION save_lot_stage(
  bigint, lot_stage, smallint, bigint, bigint, lot_qty_unit, numeric, date,
  lot_qty_unit, numeric, date, boolean, text, bigint
) IS
  'Records one stage batch. Order is not checked. This does not post stock.';

CREATE FUNCTION save_lot_charge(
  p_id bigint,
  p_lot_id bigint,
  p_lot_stage_id bigint,
  p_cost_type lot_cost_type,
  p_vendor_party_id bigint,
  p_charge_date date,
  p_qty_billed numeric,
  p_rate numeric,
  p_amount numeric,
  p_invoice_ref text,
  p_description text,
  p_submit boolean,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_status expense_status;
  v_invoice text;
BEGIN
  PERFORM production_require_entry(p_actor);
  PERFORM production_require_date(p_charge_date);
  PERFORM production_require_supplier(p_vendor_party_id);
  IF p_cost_type IS NULL OR p_cost_type = 'fabric' THEN
    RAISE EXCEPTION 'fabric cost comes from the fabric purchase' USING ERRCODE = '55000';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'the amount has to be above zero' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM production_lots WHERE id = p_lot_id AND status <> 'cancelled') THEN
    RAISE EXCEPTION 'that production lot does not exist' USING ERRCODE = '55000';
  END IF;
  IF p_lot_stage_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM lot_stages WHERE id = p_lot_stage_id AND lot_id = p_lot_id
  ) THEN
    RAISE EXCEPTION 'that lot stage does not belong to this lot' USING ERRCODE = '55000';
  END IF;
  v_invoice := NULLIF(btrim(coalesce(p_invoice_ref, '')), '');

  PERFORM production_write_on();
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO lot_charges (
        lot_id, lot_stage_id, cost_type, vendor_party_id, charge_date,
        qty_billed, rate, amount, invoice_ref, description, status,
        submitted_by, submitted_at, entered_by
      ) VALUES (
        p_lot_id,
        p_lot_stage_id,
        p_cost_type,
        p_vendor_party_id,
        p_charge_date,
        p_qty_billed,
        p_rate,
        p_amount,
        v_invoice,
        NULLIF(btrim(coalesce(p_description, '')), ''),
        CASE WHEN coalesce(p_submit, false) THEN 'submitted'::expense_status ELSE 'draft'::expense_status END,
        CASE WHEN coalesce(p_submit, false) THEN p_actor ELSE NULL END,
        CASE WHEN coalesce(p_submit, false) THEN now() ELSE NULL END,
        p_actor
      )
      RETURNING id INTO v_id;
      PERFORM production_audit('lot_charges', v_id, 'insert', NULL, jsonb_build_object('amount', p_amount), NULL, p_actor);
    ELSE
      SELECT status INTO v_status FROM lot_charges WHERE id = p_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'that lot charge does not exist' USING ERRCODE = '55000';
      END IF;
      IF v_status NOT IN ('draft', 'submitted') THEN
        RAISE EXCEPTION 'only a draft or submitted charge can be edited' USING ERRCODE = '55000';
      END IF;
      UPDATE lot_charges
      SET lot_stage_id = p_lot_stage_id,
          cost_type = p_cost_type,
          vendor_party_id = p_vendor_party_id,
          charge_date = p_charge_date,
          qty_billed = p_qty_billed,
          rate = p_rate,
          amount = p_amount,
          invoice_ref = v_invoice,
          description = NULLIF(btrim(coalesce(p_description, '')), '')
      WHERE id = p_id;
      v_id := p_id;
      PERFORM production_audit('lot_charges', v_id, 'update', NULL, jsonb_build_object('amount', p_amount), NULL, p_actor);
    END IF;
    PERFORM production_write_off();
  EXCEPTION WHEN unique_violation THEN
    PERFORM production_write_off();
    RAISE EXCEPTION 'this invoice is already stored' USING ERRCODE = '55000';
  WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
  RETURN v_id;
END;
$$;

CREATE FUNCTION save_supplier_payment(
  p_id bigint,
  p_party_id bigint,
  p_payment_date date,
  p_amount numeric,
  p_paid_from_account_id bigint,
  p_payment_reference text,
  p_lot_id bigint,
  p_notes text,
  p_submit boolean,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_status expense_status;
BEGIN
  PERFORM production_require_entry(p_actor);
  PERFORM production_require_date(p_payment_date);
  PERFORM production_require_supplier(p_party_id);
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'the amount has to be above zero' USING ERRCODE = '55000';
  END IF;
  IF p_paid_from_account_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM money_accounts WHERE id = p_paid_from_account_id AND is_active
  ) THEN
    RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
  END IF;
  IF p_lot_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM production_lots WHERE id = p_lot_id) THEN
    RAISE EXCEPTION 'that production lot does not exist' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO supplier_payments (
        party_id, payment_date, amount, paid_from_account_id, payment_reference,
        lot_id, notes, status, submitted_by, submitted_at, entered_by
      ) VALUES (
        p_party_id,
        p_payment_date,
        p_amount,
        p_paid_from_account_id,
        NULLIF(btrim(coalesce(p_payment_reference, '')), ''),
        p_lot_id,
        NULLIF(btrim(coalesce(p_notes, '')), ''),
        CASE WHEN coalesce(p_submit, false) THEN 'submitted'::expense_status ELSE 'draft'::expense_status END,
        CASE WHEN coalesce(p_submit, false) THEN p_actor ELSE NULL END,
        CASE WHEN coalesce(p_submit, false) THEN now() ELSE NULL END,
        p_actor
      )
      RETURNING id INTO v_id;
      PERFORM production_audit('supplier_payments', v_id, 'insert', NULL, jsonb_build_object('amount', p_amount), NULL, p_actor);
    ELSE
      SELECT status INTO v_status FROM supplier_payments WHERE id = p_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'that supplier payment does not exist' USING ERRCODE = '55000';
      END IF;
      IF v_status NOT IN ('draft', 'submitted') THEN
        RAISE EXCEPTION 'only a draft or submitted payment can be edited' USING ERRCODE = '55000';
      END IF;
      UPDATE supplier_payments
      SET party_id = p_party_id,
          payment_date = p_payment_date,
          amount = p_amount,
          paid_from_account_id = p_paid_from_account_id,
          payment_reference = NULLIF(btrim(coalesce(p_payment_reference, '')), ''),
          lot_id = p_lot_id,
          notes = NULLIF(btrim(coalesce(p_notes, '')), '')
      WHERE id = p_id;
      v_id := p_id;
      PERFORM production_audit('supplier_payments', v_id, 'update', NULL, jsonb_build_object('amount', p_amount), NULL, p_actor);
    END IF;
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION save_supplier_payment(
  bigint, bigint, date, numeric, bigint, text, bigint, text, boolean, bigint
) IS
  'Records money paid to a supplier. Approved rows reduce what we owe. This is not an expense.';

CREATE FUNCTION production_decide(
  p_kind text,
  p_id bigint,
  p_action text,
  p_reason text,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status expense_status;
  v_entered bigint;
  v_reason text;
  v_table text;
BEGIN
  v_reason := NULLIF(btrim(coalesce(p_reason, '')), '');
  IF p_kind = 'fabric_purchase' THEN
    v_table := 'fabric_purchases';
    SELECT status, entered_by INTO v_status, v_entered FROM fabric_purchases WHERE id = p_id FOR UPDATE;
  ELSIF p_kind = 'lot_charge' THEN
    v_table := 'lot_charges';
    SELECT status, entered_by INTO v_status, v_entered FROM lot_charges WHERE id = p_id FOR UPDATE;
  ELSIF p_kind = 'supplier_payment' THEN
    v_table := 'supplier_payments';
    SELECT status, entered_by INTO v_status, v_entered FROM supplier_payments WHERE id = p_id FOR UPDATE;
  ELSE
    RAISE EXCEPTION 'that production document does not exist' USING ERRCODE = '55000';
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that production document does not exist' USING ERRCODE = '55000';
  END IF;

  IF p_action = 'submit' THEN
    PERFORM production_require_entry(p_actor);
    IF v_status <> 'draft' THEN
      RAISE EXCEPTION 'only a draft can be submitted' USING ERRCODE = '55000';
    END IF;
  ELSIF p_action = 'send_back' THEN
    PERFORM expense_require_approver(p_actor, v_entered);
    IF v_status <> 'submitted' THEN
      RAISE EXCEPTION 'only a submitted document can be sent back' USING ERRCODE = '55000';
    END IF;
    IF v_reason IS NULL THEN
      RAISE EXCEPTION 'a rejection reason is required' USING ERRCODE = '55000';
    END IF;
  ELSIF p_action = 'approve' THEN
    PERFORM expense_require_approver(p_actor, v_entered);
    IF v_status <> 'submitted' THEN
      RAISE EXCEPTION 'only a submitted document can be approved' USING ERRCODE = '55000';
    END IF;
  ELSIF p_action = 'void' THEN
    PERFORM expense_require_approver(p_actor, v_entered);
    IF v_status = 'voided' THEN
      RAISE EXCEPTION 'this document is already voided' USING ERRCODE = '55000';
    END IF;
    IF v_reason IS NULL THEN
      RAISE EXCEPTION 'a void reason is required' USING ERRCODE = '55000';
    END IF;
    IF p_kind = 'fabric_purchase' AND EXISTS (
      SELECT 1 FROM lot_fabric_issues WHERE fabric_purchase_id = p_id
    ) THEN
      RAISE EXCEPTION 'this fabric is already issued to a lot' USING ERRCODE = '55000';
    END IF;
  ELSE
    RAISE EXCEPTION 'that production document does not exist' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    IF p_kind = 'fabric_purchase' THEN
      UPDATE fabric_purchases
      SET status = CASE p_action
            WHEN 'submit' THEN 'submitted'::expense_status
            WHEN 'send_back' THEN 'draft'::expense_status
            WHEN 'approve' THEN 'approved'::expense_status
            ELSE 'voided'::expense_status
          END,
          submitted_by = CASE WHEN p_action = 'submit' THEN p_actor WHEN p_action = 'send_back' THEN NULL ELSE submitted_by END,
          submitted_at = CASE WHEN p_action = 'submit' THEN now() WHEN p_action = 'send_back' THEN NULL ELSE submitted_at END,
          approved_by = CASE WHEN p_action = 'approve' THEN p_actor ELSE approved_by END,
          approved_at = CASE WHEN p_action = 'approve' THEN now() ELSE approved_at END,
          void_reason = CASE WHEN p_action = 'void' THEN v_reason ELSE void_reason END
      WHERE id = p_id;
    ELSIF p_kind = 'lot_charge' THEN
      UPDATE lot_charges
      SET status = CASE p_action
            WHEN 'submit' THEN 'submitted'::expense_status
            WHEN 'send_back' THEN 'draft'::expense_status
            WHEN 'approve' THEN 'approved'::expense_status
            ELSE 'voided'::expense_status
          END,
          submitted_by = CASE WHEN p_action = 'submit' THEN p_actor WHEN p_action = 'send_back' THEN NULL ELSE submitted_by END,
          submitted_at = CASE WHEN p_action = 'submit' THEN now() WHEN p_action = 'send_back' THEN NULL ELSE submitted_at END,
          approved_by = CASE WHEN p_action = 'approve' THEN p_actor ELSE approved_by END,
          approved_at = CASE WHEN p_action = 'approve' THEN now() ELSE approved_at END,
          void_reason = CASE WHEN p_action = 'void' THEN v_reason ELSE void_reason END
      WHERE id = p_id;
    ELSE
      UPDATE supplier_payments
      SET status = CASE p_action
            WHEN 'submit' THEN 'submitted'::expense_status
            WHEN 'send_back' THEN 'draft'::expense_status
            WHEN 'approve' THEN 'approved'::expense_status
            ELSE 'voided'::expense_status
          END,
          submitted_by = CASE WHEN p_action = 'submit' THEN p_actor WHEN p_action = 'send_back' THEN NULL ELSE submitted_by END,
          submitted_at = CASE WHEN p_action = 'submit' THEN now() WHEN p_action = 'send_back' THEN NULL ELSE submitted_at END,
          approved_by = CASE WHEN p_action = 'approve' THEN p_actor ELSE approved_by END,
          approved_at = CASE WHEN p_action = 'approve' THEN now() ELSE approved_at END,
          void_reason = CASE WHEN p_action = 'void' THEN v_reason ELSE void_reason END
      WHERE id = p_id;
    END IF;
    PERFORM production_audit(
      v_table,
      p_id,
      CASE WHEN p_action = 'void' THEN 'void' ELSE 'update' END,
      jsonb_build_object('status', v_status),
      jsonb_build_object('status', p_action),
      v_reason,
      p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION production_decide(text, bigint, text, text, bigint) IS
  'Submit, send back, approve, or void a fabric purchase, lot charge, or supplier payment. Approver is not the enterer, unless they are the owner.';

CREATE FUNCTION save_packing_batch(
  p_id bigint,
  p_lot_id bigint,
  p_batch_no smallint,
  p_packed_date date,
  p_is_history_import boolean,
  p_notes text,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_stage bigint;
  v_status lot_status;
  v_batch lot_batch_status;
  v_no smallint;
BEGIN
  PERFORM production_require_manage(p_actor);
  PERFORM production_require_date(p_packed_date);
  v_no := coalesce(p_batch_no, 1);
  IF v_no < 1 THEN
    RAISE EXCEPTION 'the batch number has to be at least 1' USING ERRCODE = '55000';
  END IF;
  SELECT status INTO v_status FROM production_lots WHERE id = p_lot_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that production lot does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'that production lot is not open' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO lot_stages (
        lot_id, stage, batch_no, unit_in, unit_out, status, notes, created_by
      ) VALUES (
        p_lot_id, 'packing', v_no, 'pcs', 'pcs', 'in_progress',
        NULLIF(btrim(coalesce(p_notes, '')), ''), p_actor
      )
      ON CONFLICT ON CONSTRAINT lot_stages_key DO NOTHING;
      SELECT id INTO v_stage
      FROM lot_stages
      WHERE lot_id = p_lot_id AND stage = 'packing' AND batch_no = v_no;
      INSERT INTO lot_packing_batches (
        lot_id, batch_no, packing_stage_id, packed_date, is_history_import, notes, created_by
      ) VALUES (
        p_lot_id,
        v_no,
        v_stage,
        p_packed_date,
        coalesce(p_is_history_import, false),
        NULLIF(btrim(coalesce(p_notes, '')), ''),
        p_actor
      )
      RETURNING id INTO v_id;
      PERFORM production_audit('lot_packing_batches', v_id, 'insert', NULL, jsonb_build_object('batch_no', v_no), NULL, p_actor);
    ELSE
      SELECT status INTO v_batch FROM lot_packing_batches WHERE id = p_id AND lot_id = p_lot_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'that packing batch does not exist' USING ERRCODE = '55000';
      END IF;
      IF v_batch <> 'draft' THEN
        RAISE EXCEPTION 'only a draft batch can be edited' USING ERRCODE = '55000';
      END IF;
      UPDATE lot_packing_batches
      SET packed_date = p_packed_date,
          notes = NULLIF(btrim(coalesce(p_notes, '')), '')
      WHERE id = p_id;
      v_id := p_id;
      PERFORM production_audit('lot_packing_batches', v_id, 'update', NULL, jsonb_build_object('packed_date', p_packed_date), NULL, p_actor);
    END IF;
    PERFORM production_write_off();
  EXCEPTION WHEN unique_violation THEN
    PERFORM production_write_off();
    RAISE EXCEPTION 'that batch number is already used' USING ERRCODE = '55000';
  WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
  RETURN v_id;
END;
$$;

CREATE FUNCTION add_packing_line(
  p_batch_id bigint,
  p_sku_id bigint,
  p_qty integer,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_status lot_batch_status;
BEGIN
  PERFORM production_require_manage(p_actor);
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'packed pieces have to be above zero' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM skus WHERE id = p_sku_id AND status = 'active') THEN
    RAISE EXCEPTION 'that SKU does not exist or is not active' USING ERRCODE = '55000';
  END IF;
  SELECT status INTO v_status FROM lot_packing_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that packing batch does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'only a draft batch can be edited' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    SELECT id INTO v_id FROM lot_packing_lines WHERE batch_id = p_batch_id AND sku_id = p_sku_id;
    IF v_id IS NULL THEN
      INSERT INTO lot_packing_lines (batch_id, sku_id, qty_packed)
      VALUES (p_batch_id, p_sku_id, p_qty)
      RETURNING id INTO v_id;
      PERFORM production_audit('lot_packing_lines', v_id, 'insert', NULL, jsonb_build_object('qty_packed', p_qty), NULL, p_actor);
    ELSE
      UPDATE lot_packing_lines SET qty_packed = p_qty WHERE id = v_id;
      PERFORM production_audit('lot_packing_lines', v_id, 'update', NULL, jsonb_build_object('qty_packed', p_qty), NULL, p_actor);
    END IF;
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
  RETURN v_id;
END;
$$;

CREATE FUNCTION remove_packing_line(p_line_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM production_require_manage(p_actor);
  IF NOT EXISTS (SELECT 1 FROM lot_packing_lines WHERE id = p_line_id) THEN
    RAISE EXCEPTION 'that packing line does not exist' USING ERRCODE = '55000';
  END IF;
  PERFORM production_write_on();
  BEGIN
    DELETE FROM lot_packing_lines WHERE id = p_line_id;
    PERFORM production_audit('lot_packing_lines', p_line_id, 'void', NULL, jsonb_build_object('removed', true), NULL, p_actor);
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

CREATE FUNCTION complete_packing_stage(p_batch_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_stage bigint;
  v_date date;
  v_qty numeric;
  v_status lot_batch_status;
BEGIN
  PERFORM production_require_manage(p_actor);
  SELECT packing_stage_id, packed_date, status
    INTO v_stage, v_date, v_status
  FROM lot_packing_batches
  WHERE id = p_batch_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that packing batch does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'only a draft batch can be edited' USING ERRCODE = '55000';
  END IF;
  SELECT coalesce(sum(qty_packed), 0) INTO v_qty FROM lot_packing_lines WHERE batch_id = p_batch_id;
  IF v_qty <= 0 THEN
    RAISE EXCEPTION 'nothing was packed' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    UPDATE lot_stages
    SET status = 'done',
        qty_received = v_qty,
        received_date = v_date,
        unit_in = 'pcs',
        unit_out = 'pcs',
        qty_sent = coalesce(qty_sent, v_qty),
        sent_date = coalesce(sent_date, v_date)
    WHERE id = v_stage;
    PERFORM production_audit(
      'lot_stages', v_stage, 'update', NULL,
      jsonb_build_object('status', 'done', 'qty_received', v_qty),
      NULL, p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION complete_packing_stage(bigint, bigint) IS
  'Marks the packing stage done from the packed pieces. Stock is still not posted.';

CREATE FUNCTION stock_packing_batch(p_batch_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_batch lot_packing_batches%ROWTYPE;
  v_lot_no text;
  v_line record;
  v_wh bigint;
  v_key text;
  v_existing integer;
BEGIN
  PERFORM production_require_manage(p_actor);
  SELECT * INTO v_batch FROM lot_packing_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that packing batch does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_batch.status = 'stocked' THEN
    RETURN;
  END IF;
  IF v_batch.status <> 'draft' THEN
    RAISE EXCEPTION 'only a draft batch can be stocked' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM lot_packing_lines WHERE batch_id = p_batch_id) THEN
    RAISE EXCEPTION 'nothing was packed' USING ERRCODE = '55000';
  END IF;
  SELECT lot_no INTO v_lot_no FROM production_lots WHERE id = v_batch.lot_id;
  SELECT id INTO v_wh FROM stock_locations WHERE code = 'WH';
  IF v_wh IS NULL THEN
    RAISE EXCEPTION 'the warehouse location is missing' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    UPDATE lot_packing_batches
    SET status = 'stocked', stocked_at = now(), stocked_by = p_actor
    WHERE id = p_batch_id;

    IF NOT v_batch.is_history_import THEN
      FOR v_line IN
        SELECT sku_id, qty_packed FROM lot_packing_lines WHERE batch_id = p_batch_id ORDER BY id
      LOOP
        v_key := 'lot:' || v_batch.lot_id || ':b' || v_batch.batch_no || ':' || v_line.sku_id;
        SELECT qty INTO v_existing
        FROM stock_movements
        WHERE source_type = 'production_lot'
          AND source_key = v_key
          AND sku_id = v_line.sku_id
          AND location_id = v_wh;
        IF FOUND THEN
          IF v_existing IS DISTINCT FROM v_line.qty_packed THEN
            RAISE EXCEPTION 'this stock event was already posted with a different quantity'
              USING ERRCODE = '55000';
          END IF;
          CONTINUE;
        END IF;
        INSERT INTO stock_movements (
          sku_id, location_id, movement_type, qty,
          source_type, source_id, source_ref, source_key,
          production_lot_id, occurred_at, created_by
        ) VALUES (
          v_line.sku_id,
          v_wh,
          'production_lot_receipt',
          v_line.qty_packed,
          'production_lot',
          v_batch.lot_id,
          v_lot_no || ' batch ' || v_batch.batch_no,
          v_key,
          v_batch.lot_id,
          now(),
          p_actor
        );
      END LOOP;
    END IF;
    PERFORM production_audit(
      'lot_packing_batches', p_batch_id, 'update',
      jsonb_build_object('status', 'draft'),
      jsonb_build_object('status', 'stocked', 'history', v_batch.is_history_import),
      NULL, p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION stock_packing_batch(bigint, bigint) IS
  'Posts one production_lot_receipt per line at the warehouse. A history batch posts nothing. Calling it again does not post twice.';

CREATE FUNCTION void_packing_batch(
  p_batch_id bigint,
  p_reason text,
  p_negative_override boolean,
  p_override_reason text,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_batch lot_packing_batches%ROWTYPE;
  v_reason text;
  v_move record;
  v_on_hand integer;
  v_override boolean;
  v_override_reason text;
BEGIN
  PERFORM production_require_manage(p_actor);
  v_reason := NULLIF(btrim(coalesce(p_reason, '')), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'a void reason is required' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_batch FROM lot_packing_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that packing batch does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_batch.status = 'voided' THEN
    RAISE EXCEPTION 'this batch is already voided' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    IF v_batch.status = 'stocked' AND NOT v_batch.is_history_import THEN
      FOR v_move IN
        SELECT m.id, m.sku_id, m.location_id, m.qty, m.movement_type, m.source_type, m.production_lot_id
        FROM stock_movements AS m
        WHERE m.production_lot_id = v_batch.lot_id
          AND m.source_type = 'production_lot'
          AND m.source_key = 'lot:' || v_batch.lot_id || ':b' || v_batch.batch_no || ':' || m.sku_id
          AND m.reverses_movement_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM stock_movements AS r WHERE r.reverses_movement_id = m.id
          )
        ORDER BY m.id
      LOOP
        v_override := false;
        v_override_reason := NULL;
        IF coalesce(p_negative_override, false) THEN
          PERFORM 1 FROM skus WHERE id = v_move.sku_id FOR UPDATE;
          SELECT coalesce(sum(qty), 0)::integer INTO v_on_hand
          FROM stock_movements
          WHERE sku_id = v_move.sku_id
            AND location_id = v_move.location_id
            AND (approval_status IS NULL OR approval_status = 'approved');
          IF v_on_hand - v_move.qty < 0 THEN
            v_override := true;
            v_override_reason := NULLIF(btrim(coalesce(p_override_reason, '')), '');
          END IF;
        END IF;
        INSERT INTO stock_movements (
          sku_id, location_id, movement_type, qty,
          source_type, source_id, source_ref, source_key,
          production_lot_id, reverses_movement_id,
          reason, negative_override, approved_by,
          occurred_at, created_by
        ) VALUES (
          v_move.sku_id,
          v_move.location_id,
          v_move.movement_type,
          -v_move.qty,
          v_move.source_type,
          v_batch.lot_id,
          'reversal',
          'reversal:' || v_move.id,
          v_move.production_lot_id,
          v_move.id,
          CASE WHEN v_override THEN v_override_reason ELSE NULL END,
          v_override,
          CASE WHEN v_override THEN p_actor ELSE NULL END,
          now(),
          p_actor
        );
      END LOOP;
    END IF;

    UPDATE lot_packing_batches
    SET status = 'voided', void_reason = v_reason
    WHERE id = p_batch_id;
    PERFORM production_audit(
      'lot_packing_batches', p_batch_id, 'void',
      jsonb_build_object('status', v_batch.status),
      jsonb_build_object('status', 'voided'),
      v_reason, p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION void_packing_batch(bigint, text, boolean, text, bigint) IS
  'Voids a batch. A stocked batch posts reversing rows. Going below zero needs a manager or the owner and a reason.';

CREATE FUNCTION set_packing_line_cost(
  p_line_id bigint,
  p_unit_cost numeric,
  p_submit boolean,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status expense_status;
  v_batch lot_batch_status;
BEGIN
  PERFORM production_require_entry(p_actor);
  IF p_unit_cost IS NULL OR p_unit_cost <= 0 THEN
    RAISE EXCEPTION 'the typed cost has to be above zero' USING ERRCODE = '55000';
  END IF;
  SELECT pl.cost_status, b.status
    INTO v_status, v_batch
  FROM lot_packing_lines AS pl
  JOIN lot_packing_batches AS b ON b.id = pl.batch_id
  WHERE pl.id = p_line_id
  FOR UPDATE OF pl;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that packing line does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_batch = 'voided' THEN
    RAISE EXCEPTION 'that packing batch is voided' USING ERRCODE = '55000';
  END IF;
  IF v_status = 'approved' THEN
    RAISE EXCEPTION 'an approved SKU cost stays in the cost history' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    UPDATE lot_packing_lines
    SET unit_cost = p_unit_cost,
        cost_status = CASE WHEN coalesce(p_submit, false) THEN 'submitted'::expense_status ELSE 'draft'::expense_status END,
        cost_entered_by = p_actor,
        cost_entered_at = now()
    WHERE id = p_line_id;
    PERFORM production_audit(
      'lot_packing_lines', p_line_id, 'update', NULL,
      jsonb_build_object('cost_status', CASE WHEN coalesce(p_submit, false) THEN 'submitted' ELSE 'draft' END),
      NULL, p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION set_packing_line_cost(bigint, numeric, boolean, bigint) IS
  'Types the cost per piece. The amount is not copied to the SKU until the owner approves it.';

CREATE FUNCTION approve_packing_line_cost(p_line_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_line lot_packing_lines%ROWTYPE;
  v_batch lot_packing_batches%ROWTYPE;
BEGIN
  IF user_role_code(p_actor) IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'only the owner can approve a typed SKU cost' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_line FROM lot_packing_lines WHERE id = p_line_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that packing line does not exist' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_batch FROM lot_packing_batches WHERE id = v_line.batch_id;
  IF v_line.cost_status <> 'submitted' THEN
    RAISE EXCEPTION 'only a submitted SKU cost can be approved' USING ERRCODE = '55000';
  END IF;
  IF v_batch.status <> 'stocked' THEN
    RAISE EXCEPTION 'stock the batch before the typed cost is approved' USING ERRCODE = '55000';
  END IF;

  PERFORM production_write_on();
  BEGIN
    UPDATE lot_packing_lines
    SET cost_status = 'approved',
        cost_approved_by = p_actor,
        cost_approved_at = now()
    WHERE id = p_line_id;
    INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, production_lot_id, changed_by, note)
    VALUES (
      v_line.sku_id,
      v_line.unit_cost,
      v_batch.packed_date,
      'production_lot',
      v_batch.lot_id,
      p_actor,
      'Typed at packing, batch ' || v_batch.batch_no
    )
    ON CONFLICT ON CONSTRAINT sku_cost_history_sku_from_key DO NOTHING;
    PERFORM production_audit(
      'lot_packing_lines', p_line_id, 'update',
      jsonb_build_object('cost_status', 'submitted'),
      jsonb_build_object('cost_status', 'approved'),
      NULL, p_actor
    );
    PERFORM production_write_off();
  EXCEPTION WHEN OTHERS THEN
    PERFORM production_write_off();
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION approve_packing_line_cost(bigint, bigint) IS
  'Owner approval copies the typed cost into sku_cost_history. A cost already stored for that day is left as it is.';

-- lot_wastage_high_pct and lot_stage_late_days are already in app_settings (002).

CREATE OR REPLACE VIEW party_ledger_entries AS
SELECT p.id AS party_id,
       'opening'::text AS entry_kind,
       NULL::bigint AS doc_id,
       'OPENING'::text AS ref,
       p.opening_date AS entry_date,
       p.created_at AS entry_ts,
       p.opening_balance AS signed_amount
FROM parties AS p
WHERE p.opening_balance <> 0
UNION ALL
SELECT b.party_id,
       b.bill_type::text,
       b.id,
       b.bill_no,
       b.bill_date,
       b.entered_at,
       CASE b.bill_type
         WHEN 'credit_sale' THEN b.net_amount
         ELSE -b.net_amount
       END
FROM party_bills AS b
WHERE b.status = 'active'
  AND b.review_status <> 'possible_duplicate'
  AND b.party_id IS NOT NULL
  AND b.bill_type <> 'cash_sale'
UNION ALL
SELECT fp.supplier_party_id,
       'fabric_purchase'::text,
       fp.id,
       fp.purchase_no,
       fp.purchase_date,
       fp.created_at,
       -fp.total_cost
FROM fabric_purchases AS fp
WHERE fp.status = 'approved'
UNION ALL
SELECT c.vendor_party_id,
       'lot_charge'::text,
       c.id,
       'CH-' || c.id,
       c.charge_date,
       c.created_at,
       -c.amount
FROM lot_charges AS c
WHERE c.status = 'approved'
UNION ALL
SELECT sp.party_id,
       'supplier_payment'::text,
       sp.id,
       'SP-' || sp.id,
       sp.payment_date,
       sp.created_at,
       sp.amount
FROM supplier_payments AS sp
WHERE sp.status = 'approved';

COMMENT ON VIEW party_ledger_entries IS
  'Every amount that moves a party balance. Positive means the party owes us. Approved fabric purchases and lot charges are negative. Approved supplier payments are positive.';

CREATE VIEW lot_cost_lines AS
SELECT i.lot_id,
       'fabric'::lot_cost_type AS cost_type,
       'fabric_issue:' || i.id AS line_ref,
       round(i.meters_issued * fp.rate_per_meter, 2) AS amount
FROM lot_fabric_issues AS i
JOIN fabric_purchases AS fp ON fp.id = i.fabric_purchase_id
WHERE fp.status = 'approved'
UNION ALL
SELECT c.lot_id, c.cost_type, 'charge:' || c.id, c.amount
FROM lot_charges AS c
WHERE c.status = 'approved'
UNION ALL
SELECT e.production_lot_id,
       CASE
         WHEN e.category_code = 'PRINTING_EXTRA' THEN 'printing'::lot_cost_type
         ELSE 'other'::lot_cost_type
       END,
       'expense:' || e.id,
       e.signed_amount
FROM expenses_signed AS e
WHERE e.production_lot_id IS NOT NULL;

COMMENT ON VIEW lot_cost_lines IS
  'Approved fabric, lot charges, and lot-linked expenses. A printing-extra expense is printing. Other lot expenses are other.';

CREATE VIEW lot_cost_summary AS
SELECT l.id AS lot_id,
       l.lot_no,
       l.design_name,
       l.status,
       l.expected_pcs,
       coalesce(c.total_cost, 0) AS total_cost,
       coalesce(c.fabric_cost, 0) AS fabric_cost,
       coalesce(p.pcs_stocked, 0) AS pcs_stocked
FROM production_lots AS l
LEFT JOIN (
  SELECT lot_id,
         sum(amount) AS total_cost,
         sum(amount) FILTER (WHERE cost_type = 'fabric') AS fabric_cost
  FROM lot_cost_lines
  GROUP BY lot_id
) AS c ON c.lot_id = l.id
LEFT JOIN (
  SELECT b.lot_id, sum(pl.qty_packed) AS pcs_stocked
  FROM lot_packing_batches AS b
  JOIN lot_packing_lines AS pl ON pl.batch_id = b.id
  WHERE b.status = 'stocked'
  GROUP BY b.lot_id
) AS p ON p.lot_id = l.id;

COMMENT ON VIEW lot_cost_summary IS
  'Lot cost reference and pieces stocked. Per-piece cost is not split from this total.';

CREATE VIEW lot_cost_vs_typed_sku_cost AS
SELECT s.lot_id,
       s.lot_no,
       s.design_name,
       s.status,
       s.total_cost AS lot_cost_total,
       coalesce(t.typed_value_all, 0) AS typed_value_all,
       coalesce(t.typed_value_approved, 0) AS typed_value_approved,
       s.total_cost - coalesce(t.typed_value_all, 0) AS difference,
       CASE
         WHEN coalesce(t.typed_value_all, 0) > 0
         THEN round((s.total_cost - t.typed_value_all) * 100.0 / t.typed_value_all, 1)
       END AS difference_pct,
       coalesce(t.lines_without_cost, 0) AS lines_without_cost,
       coalesce(t.lines_awaiting_approval, 0) AS lines_awaiting_approval
FROM lot_cost_summary AS s
LEFT JOIN (
  SELECT b.lot_id,
         sum(pl.unit_cost * pl.qty_packed) AS typed_value_all,
         sum(pl.unit_cost * pl.qty_packed) FILTER (WHERE pl.cost_status = 'approved') AS typed_value_approved,
         count(*) FILTER (WHERE pl.unit_cost IS NULL) AS lines_without_cost,
         count(*) FILTER (WHERE pl.unit_cost IS NOT NULL AND pl.cost_status <> 'approved') AS lines_awaiting_approval
  FROM lot_packing_batches AS b
  JOIN lot_packing_lines AS pl ON pl.batch_id = b.id
  WHERE b.status = 'stocked'
    AND pl.cost_status <> 'voided'
  GROUP BY b.lot_id
) AS t ON t.lot_id = s.lot_id;

COMMENT ON VIEW lot_cost_vs_typed_sku_cost IS
  'Lot cost against typed SKU cost times pieces. A check, not a block. Cost figures are for the owner.';

CREATE VIEW lot_current_position AS
SELECT l.id AS lot_id,
       l.lot_no,
       l.design_name,
       s.stage AS current_stage,
       s.batch_no,
       v.name AS at_party,
       loc.name AS at_location,
       s.unit_in,
       s.qty_sent,
       s.sent_date,
       (current_date - s.sent_date) AS days_at_stage
FROM production_lots AS l
LEFT JOIN lot_stages AS s ON s.lot_id = l.id AND s.status = 'in_progress'
LEFT JOIN parties AS v ON v.id = s.vendor_party_id
LEFT JOIN stock_locations AS loc ON loc.id = s.location_id
WHERE l.status = 'open';

COMMENT ON VIEW lot_current_position IS
  'Open lots and each stage batch still in progress. A lot with no open stage has a null stage.';

CREATE VIEW lot_stages_late AS
SELECT p.lot_id,
       p.lot_no,
       p.design_name,
       p.current_stage,
       p.batch_no,
       p.at_party,
       p.at_location,
       p.unit_in,
       p.qty_sent,
       p.sent_date,
       p.days_at_stage
FROM lot_current_position AS p
WHERE p.days_at_stage > (SELECT value::integer FROM app_settings WHERE key = 'lot_stage_late_days');

COMMENT ON VIEW lot_stages_late IS
  'Stages still in progress for more days than lot_stage_late_days.';

CREATE VIEW fabric_purchase_balance AS
SELECT fp.id AS fabric_purchase_id,
       fp.purchase_no,
       fp.qty_meters,
       coalesce(sum(i.meters_issued), 0) AS meters_issued,
       fp.qty_meters - coalesce(sum(i.meters_issued), 0) AS meters_left
FROM fabric_purchases AS fp
LEFT JOIN lot_fabric_issues AS i ON i.fabric_purchase_id = fp.id
WHERE fp.status <> 'voided'
GROUP BY fp.id;

COMMENT ON VIEW fabric_purchase_balance IS
  'Meters bought against meters issued. Voided purchases are left out.';

CREATE VIEW lot_cost_possible_double AS
SELECT c.lot_id,
       c.id AS lot_charge_id,
       e.id AS expense_id,
       c.amount,
       c.charge_date
FROM lot_charges AS c
JOIN expenses_signed AS e
  ON e.production_lot_id = c.lot_id
 AND e.signed_amount = c.amount
 AND e.expense_date = c.charge_date
WHERE c.status = 'approved';

COMMENT ON VIEW lot_cost_possible_double IS
  'An approved lot charge and an approved lot expense with the same amount and date. A review list, not a block.';

CREATE VIEW lot_wastage AS
SELECT s.lot_id,
       s.lot_no,
       s.expected_pcs,
       s.pcs_stocked,
       s.expected_pcs - s.pcs_stocked AS wastage_pcs,
       CASE
         WHEN s.expected_pcs > 0
         THEN round((s.expected_pcs - s.pcs_stocked) * 100.0 / s.expected_pcs, 1)
       END AS wastage_pct
FROM lot_cost_summary AS s
WHERE s.expected_pcs IS NOT NULL;

COMMENT ON VIEW lot_wastage IS
  'Expected pieces minus pieces stocked. High wastage is above lot_wastage_high_pct.';

CREATE VIEW supplier_payables AS
SELECT b.party_id,
       b.party_code,
       b.name,
       -b.balance AS we_owe
FROM party_balances AS b
JOIN parties AS p ON p.id = b.party_id AND p.is_supplier
WHERE b.balance < 0;

COMMENT ON VIEW supplier_payables IS
  'Suppliers with a negative balance. we_owe is positive. The balance itself stays signed in the ledger.';
