-- Parties, wholesale bills, and the party ledger (09, Part A).
-- Plain Postgres. No extensions.
--
-- Parties are wholesale buyers and suppliers. Retail customers stay in customers.
-- A balance is never stored: party_ledger and party_balances compute it.
-- Positive means the party owes us. Cash sales do not move the balance.
-- Opening balances sit on parties. The sheet OPENING row is not a bill.
--
-- Credit, cash, and return bills have SKU lines. A payment or an adjustment
-- has no lines. Money received is party_bill_payments, one row per account,
-- so a bill can be split across cash and bank. An offset row is not money in.
--
-- Stock moves only through stock_movements. A save, edit, or void posts the
-- difference for that line and version. History imports pass post_stock false:
-- the opening count already holds those pieces.
--
-- Production lots are not in this migration. party_ledger_entries will gain
-- fabric purchases, lot charges, and supplier payments when those tables exist.
-- expenses.vendor_id now references parties. expenses.production_lot_id still waits.

CREATE TYPE party_bill_type AS ENUM (
  'credit_sale',
  'cash_sale',
  'return',
  'payment',
  'adjustment'
);

CREATE TYPE party_bill_status AS ENUM ('active', 'voided');

CREATE TYPE party_bill_review_status AS ENUM (
  'none',
  'possible_duplicate',
  'confirmed_distinct'
);

CREATE TABLE parties (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  party_code text NOT NULL,
  name text NOT NULL,
  contact_name text,
  phone_norm text,
  city text,
  address text,
  is_buyer boolean NOT NULL DEFAULT false,
  is_supplier boolean NOT NULL DEFAULT false,
  credit_limit numeric(12, 2),
  payment_terms_days integer,
  opening_balance numeric(12, 2) NOT NULL DEFAULT 0,
  opening_date date,
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT parties_code_key UNIQUE (party_code),
  CONSTRAINT parties_name_key UNIQUE (name),
  CONSTRAINT parties_code_not_blank CHECK (btrim(party_code) <> ''),
  CONSTRAINT parties_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT parties_role CHECK (is_buyer OR is_supplier),
  CONSTRAINT parties_credit_limit CHECK (credit_limit IS NULL OR credit_limit >= 0),
  CONSTRAINT parties_terms CHECK (payment_terms_days IS NULL OR payment_terms_days BETWEEN 0 AND 365),
  CONSTRAINT parties_opening_date CHECK (opening_balance = 0 OR opening_date IS NOT NULL)
);

CREATE INDEX parties_phone_idx ON parties (phone_norm) WHERE phone_norm IS NOT NULL;
CREATE INDEX parties_active_idx ON parties (is_active, name);

CREATE TRIGGER parties_set_updated_at
  BEFORE UPDATE ON parties
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER parties_reject_delete
  BEFORE DELETE ON parties
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE parties IS
  'Wholesale buyers and suppliers. Separate from retail customers. One net balance when a party is both.';
COMMENT ON COLUMN parties.opening_balance IS
  'Positive means the party owes us at opening_date. Changed only by the owner. Not a bill.';
COMMENT ON COLUMN parties.phone_norm IS
  'Digits only. Not unique: a shop can share a number.';

CREATE TABLE party_bills (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bill_no text NOT NULL,
  bill_type party_bill_type NOT NULL,
  bill_date date NOT NULL,
  party_id bigint REFERENCES parties (id),
  walk_in_name text,
  original_bill_id bigint REFERENCES party_bills (id),

  subtotal numeric(12, 2) NOT NULL DEFAULT 0,
  discount numeric(12, 2) NOT NULL DEFAULT 0,
  net_amount numeric(12, 2) NOT NULL DEFAULT 0,

  due_date date,
  edit_version integer NOT NULL DEFAULT 1,

  status party_bill_status NOT NULL DEFAULT 'active',
  void_reason text,
  voided_by bigint REFERENCES users (id),
  voided_at timestamptz,

  source_key text,
  notes text,
  entered_by bigint NOT NULL REFERENCES users (id),
  entered_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  review_status party_bill_review_status NOT NULL DEFAULT 'none',
  possible_duplicate_of_id bigint REFERENCES party_bills (id),
  reviewed_by bigint REFERENCES users (id),
  reviewed_at timestamptz,
  review_note text,

  CONSTRAINT party_bills_no_key UNIQUE (bill_no),
  CONSTRAINT party_bills_no_not_blank CHECK (btrim(bill_no) <> ''),
  CONSTRAINT party_bills_review_link CHECK (
    review_status = 'none' OR possible_duplicate_of_id IS NOT NULL
  ),
  CONSTRAINT party_bills_review_not_self CHECK (
    possible_duplicate_of_id IS NULL OR possible_duplicate_of_id <> id
  ),
  CONSTRAINT party_bills_reviewed CHECK (
    review_status <> 'confirmed_distinct'
    OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
  ),
  CONSTRAINT party_bills_party_needed CHECK (bill_type = 'cash_sale' OR party_id IS NOT NULL),
  CONSTRAINT party_bills_walkin CHECK (party_id IS NULL OR walk_in_name IS NULL),
  CONSTRAINT party_bills_walkin_text CHECK (walk_in_name IS NULL OR btrim(walk_in_name) <> ''),
  CONSTRAINT party_bills_amounts CHECK (
    subtotal >= 0
    AND discount >= 0
    AND discount <= subtotal
    AND net_amount = subtotal - discount
  ),
  CONSTRAINT party_bills_due_date CHECK (due_date IS NULL OR bill_type = 'credit_sale'),
  CONSTRAINT party_bills_version CHECK (edit_version >= 1),
  CONSTRAINT party_bills_void_reason CHECK (
    status = 'active' OR (void_reason IS NOT NULL AND btrim(void_reason) <> '')
  ),
  CONSTRAINT party_bills_return_link CHECK (original_bill_id IS NULL OR bill_type = 'return'),
  CONSTRAINT party_bills_return_not_self CHECK (original_bill_id IS NULL OR original_bill_id <> id)
);

CREATE UNIQUE INDEX party_bills_source_key ON party_bills (source_key) WHERE source_key IS NOT NULL;
CREATE INDEX party_bills_party_idx ON party_bills (party_id, bill_date);
CREATE INDEX party_bills_date_idx ON party_bills (bill_date);
CREATE INDEX party_bills_review_idx ON party_bills (review_status) WHERE review_status = 'possible_duplicate';

CREATE TRIGGER party_bills_set_updated_at
  BEFORE UPDATE ON party_bills
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER party_bills_reject_delete
  BEFORE DELETE ON party_bills
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE party_bills IS
  'Wholesale bill header. Amounts are stored positive. The balance sign comes from the bill type. Void keeps the row.';
COMMENT ON COLUMN party_bills.bill_no IS
  'W-YYMMDD-NNN for a new bill. Sheet numbers and W-EX example numbers are kept as entered. Never changes.';
COMMENT ON COLUMN party_bills.source_key IS
  'sheet_wholesale:<bill no> for a history import. Those bills post no stock.';
COMMENT ON COLUMN party_bills.review_status IS
  'possible_duplicate does not count in the balance, the ledger, or stock until it is confirmed or voided.';

CREATE TABLE party_bill_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bill_id bigint NOT NULL REFERENCES party_bills (id),
  line_no integer NOT NULL,
  sku_id bigint NOT NULL REFERENCES skus (id),
  qty integer NOT NULL,
  rate numeric(12, 2) NOT NULL,
  line_amount numeric(12, 2) GENERATED ALWAYS AS (round(qty * rate, 2)) STORED,
  unit_cost_snapshot numeric(12, 2),
  to_location_id bigint REFERENCES stock_locations (id),
  below_cost_confirmed boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  removed_in_version integer,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT party_bill_lines_no_key UNIQUE (bill_id, line_no),
  CONSTRAINT party_bill_lines_qty CHECK (qty > 0 AND qty <= 1000),
  CONSTRAINT party_bill_lines_rate CHECK (rate >= 10 AND rate <= 100000),
  CONSTRAINT party_bill_lines_removed CHECK (is_active OR removed_in_version IS NOT NULL)
);

CREATE INDEX party_bill_lines_sku_idx ON party_bill_lines (sku_id);
CREATE INDEX party_bill_lines_bill_idx ON party_bill_lines (bill_id) WHERE is_active;

CREATE TRIGGER party_bill_lines_reject_delete
  BEFORE DELETE ON party_bill_lines
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE party_bill_lines IS
  'SKU lines. An edit removes a line by setting is_active false. Lines are never hard-deleted. A changed SKU is a new line.';
COMMENT ON COLUMN party_bill_lines.unit_cost_snapshot IS
  'SKU cost at entry. Shown to the owner only, once sign-in exists.';
COMMENT ON COLUMN party_bill_lines.to_location_id IS
  'Return lines: warehouse or damaged. Sales leave this empty and stock leaves the warehouse.';

CREATE TABLE party_bill_payments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bill_id bigint NOT NULL REFERENCES party_bills (id),
  money_account_id bigint REFERENCES money_accounts (id),
  amount numeric(12, 2) NOT NULL,
  is_offset boolean NOT NULL DEFAULT false,
  offset_note text,
  reference text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT party_bill_payments_amount CHECK (amount > 0),
  CONSTRAINT party_bill_payments_kind CHECK ((money_account_id IS NOT NULL) <> is_offset),
  CONSTRAINT party_bill_payments_offset_note CHECK (
    NOT is_offset OR (offset_note IS NOT NULL AND btrim(offset_note) <> '')
  )
);

CREATE INDEX party_bill_payments_bill_idx ON party_bill_payments (bill_id);
CREATE INDEX party_bill_payments_account_idx ON party_bill_payments (money_account_id)
  WHERE money_account_id IS NOT NULL;

COMMENT ON TABLE party_bill_payments IS
  'Money received on a cash sale or a payment bill. Several rows are a split payment. An offset is not money into an account.';

-- Hooks from items 8 and 4. Production lots stay unlinked.
ALTER TABLE expenses
  ADD CONSTRAINT expenses_vendor_fk FOREIGN KEY (vendor_id) REFERENCES parties (id);

COMMENT ON COLUMN expenses.vendor_id IS
  'Supplier party (item 9). Must be is_supplier. production_lot_id still has no foreign key.';

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_party_bill_line_fk
  FOREIGN KEY (party_bill_line_id) REFERENCES party_bill_lines (id);

CREATE INDEX stock_movements_party_bill_line_idx
  ON stock_movements (party_bill_line_id)
  WHERE party_bill_line_id IS NOT NULL;

COMMENT ON COLUMN stock_movements.party_bill_line_id IS
  'Wholesale bill line that posted this row. source_key is bill_line:<line id>:v<edit version>.';

CREATE FUNCTION parties_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (
       NEW.opening_balance IS DISTINCT FROM OLD.opening_balance
       OR NEW.opening_date IS DISTINCT FROM OLD.opening_date
     )
     AND current_setting('selection.party_opening', true) IS DISTINCT FROM '1'
  THEN
    RAISE EXCEPTION 'an opening balance changes only through set_party_opening'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'UPDATE'
     AND current_setting('selection.party_write', true) IS DISTINCT FROM '1'
     AND current_setting('selection.party_opening', true) IS DISTINCT FROM '1'
  THEN
    RAISE EXCEPTION 'a party changes only through the party functions'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER parties_guard
  BEFORE UPDATE ON parties
  FOR EACH ROW
  EXECUTE FUNCTION parties_guard();

CREATE FUNCTION party_bills_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_setting('selection.party_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'a party bill changes only through the party bill functions'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.bill_no IS DISTINCT FROM OLD.bill_no
     OR NEW.entered_at IS DISTINCT FROM OLD.entered_at
     OR NEW.entered_by IS DISTINCT FROM OLD.entered_by
     OR NEW.bill_type IS DISTINCT FROM OLD.bill_type
  THEN
    RAISE EXCEPTION 'the bill number, type, and entry time do not change'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER party_bills_guard
  BEFORE UPDATE ON party_bills
  FOR EACH ROW
  EXECUTE FUNCTION party_bills_guard();

CREATE FUNCTION party_bill_lines_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_setting('selection.party_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'a party bill line changes only through the party bill functions'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.bill_id IS DISTINCT FROM OLD.bill_id
     OR NEW.line_no IS DISTINCT FROM OLD.line_no
     OR NEW.sku_id IS DISTINCT FROM OLD.sku_id
  THEN
    RAISE EXCEPTION 'a line keeps its bill, line number, and SKU'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER party_bill_lines_guard
  BEFORE UPDATE ON party_bill_lines
  FOR EACH ROW
  EXECUTE FUNCTION party_bill_lines_guard();

CREATE FUNCTION party_require(p_actor bigint, p_level text) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role text;
BEGIN
  v_role := expense_actor_role(p_actor);
  IF p_level = 'owner' AND v_role <> 'owner' THEN
    RAISE EXCEPTION 'only the owner can change an opening balance'
      USING ERRCODE = '55000';
  END IF;
  IF p_level = 'manage' AND v_role NOT IN ('owner', 'manager') THEN
    RAISE EXCEPTION 'only a manager or the owner can change a party bill'
      USING ERRCODE = '55000';
  END IF;
  IF p_level = 'entry' AND v_role NOT IN ('owner', 'manager', 'accountant') THEN
    RAISE EXCEPTION 'only an accountant, a manager, or the owner can enter a party bill'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE FUNCTION party_setting_num(p_key text, p_fallback numeric) RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT coalesce((SELECT value::numeric FROM app_settings WHERE key = p_key), p_fallback);
$$;

CREATE FUNCTION party_due_date(p_party_id bigint, p_bill_date date) RETURNS date
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT p_bill_date + coalesce(
    (SELECT payment_terms_days FROM parties WHERE id = p_party_id),
    (SELECT value::integer FROM app_settings WHERE key = 'party_default_terms_days'),
    15
  )::integer;
$$;

COMMENT ON FUNCTION party_due_date(bigint, date) IS
  'Credit sale due date: bill date plus the party terms, or 15 days (09 D3).';

CREATE FUNCTION next_party_bill_no(p_on date) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prefix text;
  v_n integer;
BEGIN
  IF p_on IS NULL THEN
    RAISE EXCEPTION 'a bill needs a date' USING ERRCODE = '55000';
  END IF;
  v_prefix := 'W-' || to_char(p_on, 'YYMMDD') || '-';
  PERFORM pg_advisory_xact_lock(hashtext('party-bill:' || v_prefix));
  SELECT coalesce(max((substring(bill_no FROM length(v_prefix) + 1))::integer), 0) + 1
    INTO v_n
  FROM party_bills
  WHERE bill_no ~ ('^' || v_prefix || '[0-9]+$');
  RETURN v_prefix || lpad(v_n::text, 3, '0');
END;
$$;

COMMENT ON FUNCTION next_party_bill_no(date) IS
  'Next W-YYMMDD-NNN. Example W-EX numbers and sheet numbers are left as they are.';

CREATE FUNCTION party_audit(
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

CREATE FUNCTION party_phone_norm(p_phone text) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_digits text;
  v_norm text;
BEGIN
  v_digits := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');
  IF v_digits = '' THEN
    RETURN NULL;
  END IF;
  v_norm := normalize_pk_phone(p_phone);
  RETURN coalesce(v_norm, v_digits);
END;
$$;

CREATE FUNCTION party_snapshot(p_id bigint) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'party_code', p.party_code,
    'name', p.name,
    'contact_name', p.contact_name,
    'phone_norm', p.phone_norm,
    'city', p.city,
    'is_buyer', p.is_buyer,
    'is_supplier', p.is_supplier,
    'credit_limit', p.credit_limit,
    'payment_terms_days', p.payment_terms_days,
    'opening_balance', p.opening_balance,
    'opening_date', p.opening_date,
    'is_active', p.is_active,
    'notes', p.notes
  )
  FROM parties AS p
  WHERE p.id = p_id;
$$;

CREATE FUNCTION party_bill_snapshot(p_id bigint) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'bill_no', b.bill_no,
    'bill_type', b.bill_type,
    'bill_date', b.bill_date,
    'party_id', b.party_id,
    'walk_in_name', b.walk_in_name,
    'original_bill_id', b.original_bill_id,
    'subtotal', b.subtotal,
    'discount', b.discount,
    'net_amount', b.net_amount,
    'due_date', b.due_date,
    'edit_version', b.edit_version,
    'status', b.status,
    'void_reason', b.void_reason,
    'review_status', b.review_status,
    'possible_duplicate_of_id', b.possible_duplicate_of_id,
    'notes', b.notes,
    'lines', coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', l.id,
          'line_no', l.line_no,
          'sku_id', l.sku_id,
          'qty', l.qty,
          'rate', l.rate,
          'line_amount', l.line_amount,
          'is_active', l.is_active,
          'below_cost_confirmed', l.below_cost_confirmed,
          'to_location_id', l.to_location_id
        )
        ORDER BY l.line_no
      )
      FROM party_bill_lines AS l
      WHERE l.bill_id = b.id
    ), '[]'::jsonb),
    'payments', coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', pay.id,
          'money_account_id', pay.money_account_id,
          'amount', pay.amount,
          'is_offset', pay.is_offset,
          'offset_note', pay.offset_note,
          'reference', pay.reference
        )
        ORDER BY pay.id
      )
      FROM party_bill_payments AS pay
      WHERE pay.bill_id = b.id
    ), '[]'::jsonb)
  )
  FROM party_bills AS b
  WHERE b.id = p_id;
$$;

CREATE FUNCTION save_party(
  p_party_id bigint,
  p_party_code text,
  p_name text,
  p_contact_name text,
  p_phone text,
  p_city text,
  p_address text,
  p_is_buyer boolean,
  p_is_supplier boolean,
  p_credit_limit numeric,
  p_payment_terms_days integer,
  p_opening_balance numeric,
  p_opening_date date,
  p_notes text,
  p_is_active boolean,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_code text := btrim(coalesce(p_party_code, ''));
  v_name text := btrim(coalesce(p_name, ''));
  v_opening numeric(12, 2) := round(coalesce(p_opening_balance, 0), 2);
  v_old jsonb;
BEGIN
  PERFORM party_require(p_actor, 'entry');
  IF v_code = '' OR v_name = '' THEN
    RAISE EXCEPTION 'a party needs a code and a name' USING ERRCODE = '55000';
  END IF;
  IF NOT coalesce(p_is_buyer, false) AND NOT coalesce(p_is_supplier, false) THEN
    RAISE EXCEPTION 'a party is a buyer, a supplier, or both' USING ERRCODE = '55000';
  END IF;
  IF p_credit_limit IS NOT NULL AND p_credit_limit < 0 THEN
    RAISE EXCEPTION 'the credit limit cannot be negative' USING ERRCODE = '55000';
  END IF;
  IF p_payment_terms_days IS NOT NULL
     AND (p_payment_terms_days < 0 OR p_payment_terms_days > 365)
  THEN
    RAISE EXCEPTION 'payment terms are between 0 and 365 days' USING ERRCODE = '55000';
  END IF;
  IF v_opening <> 0 AND p_opening_date IS NULL THEN
    RAISE EXCEPTION 'an opening balance needs a date' USING ERRCODE = '55000';
  END IF;
  IF p_opening_date IS NOT NULL
     AND p_opening_date > (now() AT TIME ZONE 'Asia/Karachi')::date
  THEN
    RAISE EXCEPTION 'the opening date cannot be in the future' USING ERRCODE = '55000';
  END IF;

  IF p_party_id IS NULL THEN
    INSERT INTO parties (
      party_code, name, contact_name, phone_norm, city, address,
      is_buyer, is_supplier, credit_limit, payment_terms_days,
      opening_balance, opening_date, is_active, notes, created_by
    ) VALUES (
      v_code,
      v_name,
      NULLIF(btrim(coalesce(p_contact_name, '')), ''),
      party_phone_norm(p_phone),
      NULLIF(btrim(coalesce(p_city, '')), ''),
      NULLIF(btrim(coalesce(p_address, '')), ''),
      coalesce(p_is_buyer, false),
      coalesce(p_is_supplier, false),
      p_credit_limit,
      p_payment_terms_days,
      v_opening,
      CASE WHEN v_opening = 0 THEN p_opening_date ELSE p_opening_date END,
      coalesce(p_is_active, true),
      NULLIF(btrim(coalesce(p_notes, '')), ''),
      p_actor
    )
    RETURNING id INTO v_id;
    PERFORM party_audit('parties', v_id, 'insert', NULL, party_snapshot(v_id), NULL, p_actor);
    RETURN v_id;
  END IF;

  SELECT party_snapshot(p_party_id) INTO v_old;
  IF v_old IS NULL THEN
    RAISE EXCEPTION 'that party does not exist' USING ERRCODE = '55000';
  END IF;
  PERFORM set_config('selection.party_write', '1', true);
  UPDATE parties SET
    party_code = v_code,
    name = v_name,
    contact_name = NULLIF(btrim(coalesce(p_contact_name, '')), ''),
    phone_norm = party_phone_norm(p_phone),
    city = NULLIF(btrim(coalesce(p_city, '')), ''),
    address = NULLIF(btrim(coalesce(p_address, '')), ''),
    is_buyer = coalesce(p_is_buyer, false),
    is_supplier = coalesce(p_is_supplier, false),
    credit_limit = p_credit_limit,
    payment_terms_days = p_payment_terms_days,
    is_active = coalesce(p_is_active, true),
    notes = NULLIF(btrim(coalesce(p_notes, '')), '')
  WHERE id = p_party_id
  RETURNING id INTO v_id;
  PERFORM party_audit('parties', v_id, 'update', v_old, party_snapshot(v_id), NULL, p_actor);
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION save_party(
  bigint, text, text, text, text, text, text, boolean, boolean,
  numeric, integer, numeric, date, text, boolean, bigint
) IS
  'Creates or updates a party. Opening balance is set only on create. A later change is set_party_opening.';

CREATE FUNCTION set_party_opening(
  p_party_id bigint,
  p_balance numeric,
  p_opening_date date,
  p_reason text,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_balance numeric(12, 2) := round(coalesce(p_balance, 0), 2);
  v_reason text := NULLIF(btrim(coalesce(p_reason, '')), '');
  v_old jsonb;
BEGIN
  PERFORM party_require(p_actor, 'owner');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'changing an opening balance needs a reason' USING ERRCODE = '55000';
  END IF;
  IF v_balance <> 0 AND p_opening_date IS NULL THEN
    RAISE EXCEPTION 'an opening balance needs a date' USING ERRCODE = '55000';
  END IF;
  IF p_opening_date IS NOT NULL
     AND p_opening_date > (now() AT TIME ZONE 'Asia/Karachi')::date
  THEN
    RAISE EXCEPTION 'the opening date cannot be in the future' USING ERRCODE = '55000';
  END IF;
  v_old := party_snapshot(p_party_id);
  IF v_old IS NULL THEN
    RAISE EXCEPTION 'that party does not exist' USING ERRCODE = '55000';
  END IF;
  PERFORM set_config('selection.party_opening', '1', true);
  UPDATE parties SET
    opening_balance = v_balance,
    opening_date = p_opening_date
  WHERE id = p_party_id;
  PERFORM party_audit('parties', p_party_id, 'update', v_old, party_snapshot(p_party_id), v_reason, p_actor);
END;
$$;

COMMENT ON FUNCTION set_party_opening(bigint, numeric, date, text, bigint) IS
  'Owner only. Opening is locked on the bill screens (09).';

CREATE FUNCTION party_checked_lines(
  p_party_id bigint,
  p_bill_id bigint,
  p_bill_type party_bill_type,
  p_lines jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row record;
  v_clean jsonb := '[]'::jsonb;
  v_seen bigint[] := ARRAY[]::bigint[];
  v_sku bigint;
  v_qty integer;
  v_qty_num numeric;
  v_rate numeric;
  v_line_id bigint;
  v_status sku_status;
  v_cost numeric;
  v_below boolean;
  v_rate_ok boolean;
  v_loc bigint;
  v_last numeric;
  v_max numeric;
  v_min numeric;
  v_dev numeric;
  v_has boolean := false;
BEGIN
  v_max := party_setting_num('party_bill_max_line_qty', 100);
  v_min := party_setting_num('party_bill_min_rate', 100);
  v_dev := party_setting_num('party_rate_deviation_pct', 25);

  FOR v_row IN
    SELECT value AS item
    FROM jsonb_array_elements(coalesce(p_lines, '[]'::jsonb))
  LOOP
    IF NULLIF(btrim(coalesce(v_row.item->>'sku_id', '')), '') IS NULL THEN
      CONTINUE;
    END IF;
    v_has := true;
    IF p_bill_type IN ('payment', 'adjustment') THEN
      RAISE EXCEPTION 'a payment or an adjustment has no item lines' USING ERRCODE = '55000';
    END IF;

    v_sku := (v_row.item->>'sku_id')::bigint;
    v_line_id := NULLIF(btrim(coalesce(v_row.item->>'id', '')), '')::bigint;
    IF p_bill_id IS NULL AND v_line_id IS NOT NULL THEN
      RAISE EXCEPTION 'a new bill has no existing lines' USING ERRCODE = '55000';
    END IF;
    IF v_line_id IS NOT NULL THEN
      IF v_line_id = ANY (v_seen) THEN
        RAISE EXCEPTION 'a line was sent twice' USING ERRCODE = '55000';
      END IF;
      v_seen := v_seen || v_line_id;
      IF NOT EXISTS (
        SELECT 1 FROM party_bill_lines
        WHERE id = v_line_id AND bill_id = p_bill_id AND is_active
      ) THEN
        RAISE EXCEPTION 'that line is not on this bill' USING ERRCODE = '55000';
      END IF;
    END IF;

    BEGIN
      v_qty_num := (v_row.item->>'qty')::numeric;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'qty has to be a whole number' USING ERRCODE = '55000';
    END;
    IF v_qty_num IS NULL OR v_qty_num <> trunc(v_qty_num) THEN
      RAISE EXCEPTION 'qty has to be a whole number' USING ERRCODE = '55000';
    END IF;
    v_qty := v_qty_num::integer;
    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'qty has to be above zero' USING ERRCODE = '55000';
    END IF;
    IF v_qty > v_max THEN
      RAISE EXCEPTION 'qty % is above the limit of % on one line', v_qty, v_max::integer
        USING ERRCODE = '55000';
    END IF;

    BEGIN
      v_rate := round((v_row.item->>'rate')::numeric, 2);
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'the rate is not a number' USING ERRCODE = '55000';
    END;
    IF v_rate IS NULL OR v_rate < v_min THEN
      RAISE EXCEPTION 'the rate is below the minimum %', v_min
        USING ERRCODE = '55000';
    END IF;
    IF v_qty::numeric > v_rate THEN
      RAISE EXCEPTION 'qty is larger than the rate; they look swapped' USING ERRCODE = '55000';
    END IF;

    SELECT status INTO v_status FROM skus WHERE id = v_sku;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'that SKU does not exist' USING ERRCODE = '55000';
    END IF;
    IF v_status <> 'active' THEN
      RAISE EXCEPTION 'that SKU is not active' USING ERRCODE = '55000';
    END IF;

    SELECT unit_cost INTO v_cost FROM sku_current_cost WHERE sku_id = v_sku;
    v_below := coalesce((v_row.item->>'below_cost_confirmed')::boolean, false);
    IF v_cost IS NOT NULL AND v_rate < v_cost AND NOT v_below THEN
      RAISE EXCEPTION 'the rate is below the SKU cost. Confirm to save.' USING ERRCODE = '55000';
    END IF;

    v_rate_ok := coalesce((v_row.item->>'rate_confirmed')::boolean, false);
    IF p_party_id IS NOT NULL THEN
      SELECT l.rate INTO v_last
      FROM party_bill_lines AS l
      JOIN party_bills AS b ON b.id = l.bill_id
      WHERE b.party_id = p_party_id
        AND l.sku_id = v_sku
        AND l.is_active
        AND b.status = 'active'
        AND b.review_status <> 'possible_duplicate'
        AND b.bill_type IN ('credit_sale', 'cash_sale')
        AND (p_bill_id IS NULL OR b.id <> p_bill_id)
      ORDER BY b.bill_date DESC, b.id DESC, l.line_no DESC
      LIMIT 1;
      IF v_last IS NOT NULL AND v_last > 0
         AND abs(v_rate - v_last) * 100.0 / v_last > v_dev
         AND NOT v_rate_ok
      THEN
        RAISE EXCEPTION 'the rate differs from the last rate to this party. Confirm to save.'
          USING ERRCODE = '55000';
      END IF;
    END IF;

    v_loc := NULLIF(btrim(coalesce(v_row.item->>'to_location_id', '')), '')::bigint;
    IF p_bill_type = 'return' THEN
      IF v_loc IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM stock_locations WHERE id = v_loc AND code IN ('WH', 'DMG')
      ) THEN
        RAISE EXCEPTION 'a return goes to the warehouse or damaged' USING ERRCODE = '55000';
      END IF;
    ELSE
      v_loc := NULL;
    END IF;

    v_clean := v_clean || jsonb_build_array(jsonb_build_object(
      'id', v_line_id,
      'sku_id', v_sku,
      'qty', v_qty,
      'rate', v_rate,
      'below_cost_confirmed', v_below,
      'to_location_id', v_loc,
      'unit_cost_snapshot', v_cost
    ));
  END LOOP;

  IF p_bill_type IN ('credit_sale', 'cash_sale', 'return') AND NOT v_has THEN
    RAISE EXCEPTION 'a sale or a return needs at least one line' USING ERRCODE = '55000';
  END IF;
  RETURN v_clean;
END;
$$;

CREATE FUNCTION party_checked_payments(p_payments jsonb) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row record;
  v_clean jsonb := '[]'::jsonb;
  v_amount numeric;
  v_offset boolean;
  v_account bigint;
  v_note text;
  v_ref text;
BEGIN
  FOR v_row IN
    SELECT value AS item
    FROM jsonb_array_elements(coalesce(p_payments, '[]'::jsonb))
  LOOP
    IF NULLIF(btrim(coalesce(v_row.item->>'amount', '')), '') IS NULL THEN
      CONTINUE;
    END IF;
    BEGIN
      v_amount := round((v_row.item->>'amount')::numeric, 2);
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'a payment amount is not a number' USING ERRCODE = '55000';
    END;
    IF v_amount IS NULL OR v_amount <= 0 THEN
      RAISE EXCEPTION 'a payment amount has to be above zero' USING ERRCODE = '55000';
    END IF;
    v_offset := coalesce((v_row.item->>'is_offset')::boolean, false);
    v_account := NULLIF(btrim(coalesce(v_row.item->>'money_account_id', '')), '')::bigint;
    v_note := NULLIF(btrim(coalesce(v_row.item->>'offset_note', '')), '');
    v_ref := NULLIF(btrim(coalesce(v_row.item->>'reference', '')), '');
    IF v_offset AND v_account IS NOT NULL THEN
      RAISE EXCEPTION 'an offset is not a money account' USING ERRCODE = '55000';
    END IF;
    IF NOT v_offset AND v_account IS NULL THEN
      RAISE EXCEPTION 'pick an account or mark the row as an offset' USING ERRCODE = '55000';
    END IF;
    IF v_offset AND v_note IS NULL THEN
      RAISE EXCEPTION 'an offset payment needs a note' USING ERRCODE = '55000';
    END IF;
    IF v_account IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM money_accounts WHERE id = v_account AND is_active
    ) THEN
      RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
    END IF;
    v_clean := v_clean || jsonb_build_array(jsonb_build_object(
      'money_account_id', v_account,
      'amount', v_amount,
      'is_offset', v_offset,
      'offset_note', v_note,
      'reference', v_ref
    ));
  END LOOP;
  RETURN v_clean;
END;
$$;

CREATE FUNCTION party_payment_total(p_payments jsonb) RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(sum((value->>'amount')::numeric), 0)
  FROM jsonb_array_elements(coalesce(p_payments, '[]'::jsonb));
$$;

CREATE FUNCTION post_party_bill_stock(
  p_bill_id bigint,
  p_actor bigint,
  p_negative_override boolean,
  p_override_reason text
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_bill_no text;
  v_version integer;
  v_type party_bill_type;
  v_diff record;
  v_key text;
  v_move stock_movement_type;
  v_on_hand integer;
  v_override boolean;
  v_reason text;
  v_existing_qty integer;
BEGIN
  SELECT bill_no, edit_version, bill_type
    INTO v_bill_no, v_version, v_type
  FROM party_bills
  WHERE id = p_bill_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that bill does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_type NOT IN ('credit_sale', 'cash_sale', 'return') THEN
    RETURN;
  END IF;

  FOR v_diff IN
    WITH wanted AS (
      SELECT l.id AS line_id,
             l.sku_id,
             coalesce(l.to_location_id, wh.id) AS location_id,
             CASE
               WHEN b.status = 'active'
                    AND l.is_active
                    AND b.review_status <> 'possible_duplicate'
               THEN CASE b.bill_type WHEN 'return' THEN l.qty ELSE -l.qty END
               ELSE 0
             END AS qty
      FROM party_bill_lines AS l
      JOIN party_bills AS b ON b.id = l.bill_id
      JOIN stock_locations AS wh ON wh.code = 'WH'
      WHERE b.id = p_bill_id
    ),
    posted AS (
      SELECT m.party_bill_line_id AS line_id,
             m.sku_id,
             m.location_id,
             sum(m.qty)::integer AS qty
      FROM stock_movements AS m
      WHERE m.party_bill_line_id IN (SELECT line_id FROM wanted)
      GROUP BY m.party_bill_line_id, m.sku_id, m.location_id
    )
    SELECT coalesce(w.line_id, p.line_id) AS line_id,
           coalesce(w.sku_id, p.sku_id) AS sku_id,
           coalesce(w.location_id, p.location_id) AS location_id,
           (coalesce(w.qty, 0) - coalesce(p.qty, 0))::integer AS diff_qty
    FROM wanted AS w
    FULL JOIN posted AS p
      ON p.line_id = w.line_id
     AND p.sku_id = w.sku_id
     AND p.location_id = w.location_id
    WHERE coalesce(w.qty, 0) <> coalesce(p.qty, 0)
    ORDER BY 1, 3
  LOOP
    IF v_diff.diff_qty = 0 THEN
      CONTINUE;
    END IF;
    PERFORM 1 FROM skus WHERE id = v_diff.sku_id FOR UPDATE;
    v_key := 'bill_line:' || v_diff.line_id || ':v' || v_version;
    v_move := CASE
      WHEN v_diff.diff_qty < 0 THEN 'wholesale_sale'::stock_movement_type
      ELSE 'wholesale_return'::stock_movement_type
    END;

    SELECT qty INTO v_existing_qty
    FROM stock_movements
    WHERE source_type = 'party_bill_line'
      AND source_key = v_key
      AND sku_id = v_diff.sku_id
      AND location_id = v_diff.location_id;
    IF FOUND THEN
      IF v_existing_qty IS DISTINCT FROM v_diff.diff_qty THEN
        RAISE EXCEPTION 'this stock event was already posted with a different quantity'
          USING ERRCODE = '55000';
      END IF;
      CONTINUE;
    END IF;

    v_override := false;
    v_reason := NULL;
    IF v_diff.diff_qty < 0 AND coalesce(p_negative_override, false) THEN
      SELECT coalesce(sum(qty), 0)::integer INTO v_on_hand
      FROM stock_movements
      WHERE sku_id = v_diff.sku_id
        AND location_id = v_diff.location_id
        AND (approval_status IS NULL OR approval_status = 'approved');
      IF v_on_hand + v_diff.diff_qty < 0 THEN
        v_override := true;
        v_reason := NULLIF(btrim(coalesce(p_override_reason, '')), '');
      END IF;
    END IF;

    INSERT INTO stock_movements (
      sku_id, location_id, movement_type, qty,
      source_type, source_id, source_ref, source_key,
      party_bill_line_id, reason, negative_override, approved_by,
      occurred_at, created_by
    ) VALUES (
      v_diff.sku_id,
      v_diff.location_id,
      v_move,
      v_diff.diff_qty,
      'party_bill_line',
      v_diff.line_id,
      v_bill_no,
      v_key,
      v_diff.line_id,
      CASE WHEN v_override THEN v_reason ELSE NULL END,
      v_override,
      CASE WHEN v_override THEN p_actor ELSE NULL END,
      now(),
      p_actor
    );
  END LOOP;
END;
$$;

COMMENT ON FUNCTION post_party_bill_stock(bigint, bigint, boolean, text) IS
  'Posts the stock difference for one bill version. The same version does not post twice. Outgoing stock below zero needs a manager or the owner.';

CREATE FUNCTION party_replace_lines(p_bill_id bigint, p_lines jsonb, p_version integer) RETURNS numeric
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row record;
  v_line_id bigint;
  v_keep bigint[] := ARRAY[]::bigint[];
  v_line_no integer;
  v_subtotal numeric(12, 2);
BEGIN
  FOR v_row IN
    SELECT value AS item FROM jsonb_array_elements(p_lines)
  LOOP
    v_line_id := NULLIF(v_row.item->>'id', '')::bigint;
    IF v_line_id IS NOT NULL THEN
      v_keep := v_keep || v_line_id;
    END IF;
  END LOOP;

  UPDATE party_bill_lines SET
    is_active = false,
    removed_in_version = p_version
  WHERE bill_id = p_bill_id
    AND is_active
    AND NOT (id = ANY (v_keep));

  SELECT coalesce(max(line_no), 0) INTO v_line_no
  FROM party_bill_lines
  WHERE bill_id = p_bill_id;

  FOR v_row IN
    SELECT value AS item FROM jsonb_array_elements(p_lines)
  LOOP
    v_line_id := NULLIF(v_row.item->>'id', '')::bigint;
    IF v_line_id IS NULL THEN
      v_line_no := v_line_no + 1;
      INSERT INTO party_bill_lines (
        bill_id, line_no, sku_id, qty, rate, unit_cost_snapshot,
        to_location_id, below_cost_confirmed
      ) VALUES (
        p_bill_id,
        v_line_no,
        (v_row.item->>'sku_id')::bigint,
        (v_row.item->>'qty')::integer,
        (v_row.item->>'rate')::numeric,
        NULLIF(v_row.item->>'unit_cost_snapshot', '')::numeric,
        NULLIF(v_row.item->>'to_location_id', '')::bigint,
        coalesce((v_row.item->>'below_cost_confirmed')::boolean, false)
      );
    ELSE
      UPDATE party_bill_lines SET
        qty = (v_row.item->>'qty')::integer,
        rate = (v_row.item->>'rate')::numeric,
        unit_cost_snapshot = NULLIF(v_row.item->>'unit_cost_snapshot', '')::numeric,
        to_location_id = NULLIF(v_row.item->>'to_location_id', '')::bigint,
        below_cost_confirmed = coalesce((v_row.item->>'below_cost_confirmed')::boolean, false)
      WHERE id = v_line_id
        AND bill_id = p_bill_id;
    END IF;
  END LOOP;

  SELECT coalesce(round(sum(line_amount), 2), 0) INTO v_subtotal
  FROM party_bill_lines
  WHERE bill_id = p_bill_id
    AND is_active;
  RETURN v_subtotal;
END;
$$;

CREATE FUNCTION party_replace_payments(p_bill_id bigint, p_payments jsonb) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row record;
BEGIN
  DELETE FROM party_bill_payments WHERE bill_id = p_bill_id;
  FOR v_row IN
    SELECT value AS item FROM jsonb_array_elements(coalesce(p_payments, '[]'::jsonb))
  LOOP
    INSERT INTO party_bill_payments (
      bill_id, money_account_id, amount, is_offset, offset_note, reference
    ) VALUES (
      p_bill_id,
      NULLIF(v_row.item->>'money_account_id', '')::bigint,
      (v_row.item->>'amount')::numeric,
      coalesce((v_row.item->>'is_offset')::boolean, false),
      NULLIF(v_row.item->>'offset_note', ''),
      NULLIF(v_row.item->>'reference', '')
    );
  END LOOP;
END;
$$;

CREATE FUNCTION save_party_bill(
  p_bill_id bigint,
  p_bill_type party_bill_type,
  p_bill_date date,
  p_party_id bigint,
  p_walk_in_name text,
  p_original_bill_id bigint,
  p_discount numeric,
  p_amount numeric,
  p_notes text,
  p_lines jsonb,
  p_payments jsonb,
  p_actor bigint,
  p_bill_no text DEFAULT NULL,
  p_source_key text DEFAULT NULL,
  p_post_stock boolean DEFAULT true,
  p_review_status party_bill_review_status DEFAULT 'none',
  p_possible_duplicate_of_id bigint DEFAULT NULL,
  p_entered_at timestamptz DEFAULT NULL,
  p_negative_override boolean DEFAULT false,
  p_override_reason text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_old jsonb;
  v_party_id bigint := p_party_id;
  v_walk text := NULLIF(btrim(coalesce(p_walk_in_name, '')), '');
  v_notes text := NULLIF(btrim(coalesce(p_notes, '')), '');
  v_key text := NULLIF(btrim(coalesce(p_source_key, '')), '');
  v_no text := NULLIF(btrim(coalesce(p_bill_no, '')), '');
  v_discount numeric(12, 2) := round(coalesce(p_discount, 0), 2);
  v_amount numeric(12, 2) := round(coalesce(p_amount, 0), 2);
  v_lines jsonb;
  v_pays jsonb;
  v_subtotal numeric(12, 2);
  v_net numeric(12, 2);
  v_paid numeric(12, 2);
  v_due date;
  v_version integer;
  v_buyer boolean;
  v_active boolean;
  v_today date := (now() AT TIME ZONE 'Asia/Karachi')::date;
BEGIN
  IF p_bill_id IS NULL THEN
    PERFORM party_require(p_actor, 'entry');
  ELSE
    PERFORM party_require(p_actor, 'manage');
  END IF;

  IF p_bill_date IS NULL THEN
    RAISE EXCEPTION 'a bill needs a date' USING ERRCODE = '55000';
  END IF;
  IF p_bill_date > v_today THEN
    RAISE EXCEPTION 'the bill date cannot be in the future' USING ERRCODE = '55000';
  END IF;
  IF v_discount < 0 THEN
    RAISE EXCEPTION 'the discount cannot be negative' USING ERRCODE = '55000';
  END IF;
  IF v_party_id IS NOT NULL AND v_walk IS NOT NULL THEN
    RAISE EXCEPTION 'a bill has a party or a walk-in name, not both' USING ERRCODE = '55000';
  END IF;
  IF p_bill_type <> 'cash_sale' AND v_party_id IS NULL THEN
    RAISE EXCEPTION 'that bill needs a party' USING ERRCODE = '55000';
  END IF;
  IF p_bill_type = 'cash_sale' AND v_party_id IS NULL AND v_walk IS NULL THEN
    RAISE EXCEPTION 'a cash sale without a party needs a walk-in name' USING ERRCODE = '55000';
  END IF;
  IF p_bill_type = 'adjustment' AND v_notes IS NULL THEN
    RAISE EXCEPTION 'an adjustment needs a reason' USING ERRCODE = '55000';
  END IF;
  IF p_bill_type <> 'return' AND p_original_bill_id IS NOT NULL THEN
    RAISE EXCEPTION 'only a return points at another bill' USING ERRCODE = '55000';
  END IF;
  IF p_original_bill_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM party_bills
    WHERE id = p_original_bill_id
      AND bill_type IN ('credit_sale', 'cash_sale')
      AND status = 'active'
      AND (p_bill_id IS NULL OR id <> p_bill_id)
  ) THEN
    RAISE EXCEPTION 'the original bill is not an active sale' USING ERRCODE = '55000';
  END IF;

  IF v_party_id IS NOT NULL THEN
    SELECT is_buyer, is_active INTO v_buyer, v_active FROM parties WHERE id = v_party_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'that party does not exist' USING ERRCODE = '55000';
    END IF;
    IF NOT v_active AND p_bill_id IS NULL THEN
      RAISE EXCEPTION 'that party is not active' USING ERRCODE = '55000';
    END IF;
    IF p_bill_type IN ('credit_sale', 'cash_sale', 'return') AND NOT v_buyer THEN
      RAISE EXCEPTION 'a sale or a return needs a buyer party' USING ERRCODE = '55000';
    END IF;
  END IF;

  IF p_review_status <> 'none' AND p_possible_duplicate_of_id IS NULL THEN
    RAISE EXCEPTION 'a flagged bill names the bill it might copy' USING ERRCODE = '55000';
  END IF;
  IF p_possible_duplicate_of_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM party_bills WHERE id = p_possible_duplicate_of_id
  ) THEN
    RAISE EXCEPTION 'the suspected original bill does not exist' USING ERRCODE = '55000';
  END IF;

  IF p_bill_id IS NOT NULL THEN
    SELECT edit_version INTO v_version FROM party_bills WHERE id = p_bill_id AND status = 'active';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'that bill is not an active bill' USING ERRCODE = '55000';
    END IF;
    IF EXISTS (
      SELECT 1 FROM party_bills
      WHERE id = p_bill_id AND bill_type IS DISTINCT FROM p_bill_type
    ) THEN
      RAISE EXCEPTION 'the bill type does not change' USING ERRCODE = '55000';
    END IF;
    v_old := party_bill_snapshot(p_bill_id);
  END IF;

  v_lines := party_checked_lines(v_party_id, p_bill_id, p_bill_type, p_lines);
  v_pays := party_checked_payments(p_payments);
  IF p_bill_type NOT IN ('cash_sale', 'payment') AND jsonb_array_length(v_pays) > 0 THEN
    RAISE EXCEPTION 'only a cash sale or a payment takes money on the bill' USING ERRCODE = '55000';
  END IF;

  IF p_bill_type IN ('payment', 'adjustment') THEN
    IF v_amount <= 0 THEN
      RAISE EXCEPTION 'the amount has to be above zero' USING ERRCODE = '55000';
    END IF;
    IF v_discount <> 0 THEN
      RAISE EXCEPTION 'a payment or an adjustment has no discount' USING ERRCODE = '55000';
    END IF;
    v_subtotal := v_amount;
  END IF;

  v_paid := party_payment_total(v_pays);
  PERFORM set_config('selection.party_write', '1', true);

  IF p_bill_id IS NULL THEN
    IF v_key IS NOT NULL AND EXISTS (
      SELECT 1 FROM party_bills WHERE source_key = v_key
    ) THEN
      RAISE EXCEPTION 'this source is already stored' USING ERRCODE = '55000';
    END IF;
    IF v_no IS NULL THEN
      v_no := next_party_bill_no(p_bill_date);
    END IF;
    v_due := CASE
      WHEN p_bill_type = 'credit_sale' THEN party_due_date(v_party_id, p_bill_date)
      ELSE NULL
    END;
    -- Line bills start at zero so a discount can be applied after the lines exist.
    v_net := CASE
      WHEN p_bill_type IN ('credit_sale', 'cash_sale', 'return') THEN 0
      ELSE v_subtotal
    END;
    INSERT INTO party_bills (
      bill_no, bill_type, bill_date, party_id, walk_in_name, original_bill_id,
      subtotal, discount, net_amount, due_date, source_key, notes,
      entered_by, entered_at, review_status, possible_duplicate_of_id
    ) VALUES (
      v_no,
      p_bill_type,
      p_bill_date,
      v_party_id,
      v_walk,
      p_original_bill_id,
      v_net,
      0,
      v_net,
      v_due,
      v_key,
      v_notes,
      p_actor,
      coalesce(p_entered_at, now()),
      p_review_status,
      p_possible_duplicate_of_id
    )
    RETURNING id, edit_version INTO v_id, v_version;

    IF p_bill_type IN ('credit_sale', 'cash_sale', 'return') THEN
      v_subtotal := party_replace_lines(v_id, v_lines, v_version);
      IF v_discount > v_subtotal THEN
        RAISE EXCEPTION 'the discount is larger than the lines' USING ERRCODE = '55000';
      END IF;
      v_net := v_subtotal - v_discount;
      UPDATE party_bills SET
        subtotal = v_subtotal,
        discount = v_discount,
        net_amount = v_net
      WHERE id = v_id;
    END IF;
  ELSE
    v_version := v_version + 1;
    IF p_bill_type IN ('credit_sale', 'cash_sale', 'return') THEN
      v_subtotal := party_replace_lines(p_bill_id, v_lines, v_version);
    ELSE
      UPDATE party_bill_lines SET
        is_active = false,
        removed_in_version = v_version
      WHERE bill_id = p_bill_id
        AND is_active;
      v_subtotal := v_amount;
    END IF;
    IF v_discount > v_subtotal THEN
      RAISE EXCEPTION 'the discount is larger than the lines' USING ERRCODE = '55000';
    END IF;
    v_net := v_subtotal - v_discount;
    v_due := CASE
      WHEN p_bill_type = 'credit_sale' THEN party_due_date(v_party_id, p_bill_date)
      ELSE NULL
    END;
    UPDATE party_bills SET
      bill_date = p_bill_date,
      party_id = v_party_id,
      walk_in_name = v_walk,
      original_bill_id = p_original_bill_id,
      subtotal = v_subtotal,
      discount = v_discount,
      net_amount = v_net,
      due_date = v_due,
      notes = v_notes,
      edit_version = v_version
    WHERE id = p_bill_id
    RETURNING id INTO v_id;
  END IF;

  PERFORM party_replace_payments(v_id, v_pays);
  IF p_bill_type IN ('cash_sale', 'payment') AND v_paid IS DISTINCT FROM v_net THEN
    RAISE EXCEPTION 'the payments have to add up to the net' USING ERRCODE = '55000';
  END IF;

  IF coalesce(p_post_stock, true) AND NOT EXISTS (
    SELECT 1 FROM party_bills
    WHERE id = v_id AND coalesce(source_key, '') LIKE 'sheet_%'
  ) THEN
    PERFORM post_party_bill_stock(v_id, p_actor, p_negative_override, p_override_reason);
  END IF;

  PERFORM party_audit(
    'party_bills',
    v_id,
    CASE WHEN p_bill_id IS NULL THEN 'insert' ELSE 'update' END,
    v_old,
    party_bill_snapshot(v_id),
    NULL,
    p_actor
  );
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION save_party_bill(
  bigint, party_bill_type, date, bigint, text, bigint, numeric, numeric, text,
  jsonb, jsonb, bigint, text, text, boolean, party_bill_review_status, bigint,
  timestamptz, boolean, text
) IS
  'Saves a wholesale bill. Credit limit is not a block. Stock posts the difference unless this is a history import. Edit is manager or owner.';

CREATE FUNCTION void_party_bill(
  p_bill_id bigint,
  p_reason text,
  p_actor bigint,
  p_negative_override boolean DEFAULT false,
  p_override_reason text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reason text := NULLIF(btrim(coalesce(p_reason, '')), '');
  v_old jsonb;
  v_version integer;
BEGIN
  PERFORM party_require(p_actor, 'manage');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'voiding a bill needs a reason' USING ERRCODE = '55000';
  END IF;
  SELECT edit_version INTO v_version
  FROM party_bills
  WHERE id = p_bill_id AND status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that bill is not an active bill' USING ERRCODE = '55000';
  END IF;
  v_old := party_bill_snapshot(p_bill_id);
  PERFORM set_config('selection.party_write', '1', true);
  UPDATE party_bills SET
    status = 'voided',
    void_reason = v_reason,
    voided_by = p_actor,
    voided_at = now(),
    edit_version = v_version + 1
  WHERE id = p_bill_id;
  IF NOT EXISTS (
    SELECT 1 FROM party_bills
    WHERE id = p_bill_id AND coalesce(source_key, '') LIKE 'sheet_%'
  ) THEN
    PERFORM post_party_bill_stock(p_bill_id, p_actor, p_negative_override, p_override_reason);
  END IF;
  PERFORM party_audit('party_bills', p_bill_id, 'void', v_old, party_bill_snapshot(p_bill_id), v_reason, p_actor);
END;
$$;

COMMENT ON FUNCTION void_party_bill(bigint, text, bigint, boolean, text) IS
  'Soft void. The row stays. Stock comes back through difference rows. A flagged duplicate stays flagged so it never counts.';

CREATE FUNCTION confirm_party_bill_distinct(
  p_bill_id bigint,
  p_note text,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old jsonb;
  v_note text := NULLIF(btrim(coalesce(p_note, '')), '');
BEGIN
  PERFORM party_require(p_actor, 'manage');
  SELECT party_bill_snapshot(id) INTO v_old
  FROM party_bills
  WHERE id = p_bill_id
    AND status = 'active'
    AND review_status = 'possible_duplicate';
  IF v_old IS NULL THEN
    RAISE EXCEPTION 'that bill is not waiting for duplicate review' USING ERRCODE = '55000';
  END IF;
  PERFORM set_config('selection.party_write', '1', true);
  UPDATE party_bills SET
    review_status = 'confirmed_distinct',
    reviewed_by = p_actor,
    reviewed_at = now(),
    review_note = v_note
  WHERE id = p_bill_id;
  -- History stock stays unposted. The opening count already includes those pieces.
  PERFORM party_audit('party_bills', p_bill_id, 'update', v_old, party_bill_snapshot(p_bill_id), v_note, p_actor);
END;
$$;

COMMENT ON FUNCTION confirm_party_bill_distinct(bigint, text, bigint) IS
  'The flagged bill is a separate sale and starts counting. Stock is still not posted for a history bill.';

CREATE FUNCTION set_expense_vendor(
  p_expense_id bigint,
  p_party_id bigint,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old jsonb;
BEGIN
  PERFORM expense_actor_role(p_actor);
  IF NOT EXISTS (SELECT 1 FROM expenses WHERE id = p_expense_id) THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  IF p_party_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM parties WHERE id = p_party_id AND is_supplier AND is_active
  ) THEN
    RAISE EXCEPTION 'the vendor has to be an active supplier party' USING ERRCODE = '55000';
  END IF;
  SELECT jsonb_build_object('vendor_id', vendor_id) INTO v_old
  FROM expenses WHERE id = p_expense_id;
  PERFORM set_config('selection.expense_write', '1', true);
  UPDATE expenses SET vendor_id = p_party_id WHERE id = p_expense_id;
  PERFORM expense_audit(
    p_expense_id,
    'update',
    v_old,
    jsonb_build_object('vendor_id', p_party_id),
    NULL,
    p_actor
  );
END;
$$;

COMMENT ON FUNCTION set_expense_vendor(bigint, bigint, bigint) IS
  'Links an expense to a supplier party. The production lot link is still not a foreign key.';

-- Ledger. Supplier documents are added with production lots.
CREATE VIEW party_ledger_entries AS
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
  AND b.bill_type <> 'cash_sale';

COMMENT ON VIEW party_ledger_entries IS
  'Every amount that moves a party balance. Positive means the party owes us. Cash sales are omitted. Fabric purchases, lot charges, and supplier payments join here when production lots exist.';

CREATE VIEW party_balances AS
SELECT p.id AS party_id,
       p.party_code,
       p.name,
       p.credit_limit,
       coalesce(sum(e.signed_amount), 0) AS balance
FROM parties AS p
LEFT JOIN party_ledger_entries AS e ON e.party_id = p.id
GROUP BY p.id;

COMMENT ON VIEW party_balances IS
  'Derived balance. Parties with no entries show 0. A credit limit warning compares a new credit sale with this figure and still saves.';

CREATE VIEW party_ledger AS
SELECT e.party_id,
       e.entry_kind,
       e.doc_id,
       e.ref,
       e.entry_date,
       e.entry_ts,
       e.signed_amount,
       sum(e.signed_amount) OVER (
         PARTITION BY e.party_id
         ORDER BY e.entry_date, e.entry_ts, e.ref
         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
       ) AS running_balance
FROM party_ledger_entries AS e;

COMMENT ON VIEW party_ledger IS
  'Running balance in bill-date order, then entry time. It is not stored on the bill.';

CREATE VIEW party_open_items AS
WITH debits AS (
  SELECT e.party_id,
         e.entry_kind,
         e.doc_id,
         e.ref,
         e.entry_date,
         e.entry_ts,
         e.signed_amount AS amount,
         sum(e.signed_amount) OVER (
           PARTITION BY e.party_id
           ORDER BY e.entry_date, e.entry_ts, e.ref
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS cum_debit
  FROM party_ledger_entries AS e
  WHERE e.entry_kind IN ('opening', 'credit_sale')
),
credits AS (
  SELECT e.party_id, sum(-e.signed_amount) AS credited
  FROM party_ledger_entries AS e
  WHERE e.entry_kind IN ('return', 'payment', 'adjustment')
  GROUP BY e.party_id
)
SELECT d.party_id,
       d.entry_kind,
       d.doc_id,
       d.ref,
       d.entry_date,
       x.due_date,
       d.amount,
       least(d.amount, greatest(0, d.cum_debit - coalesce(c.credited, 0))) AS open_amount,
       (
         x.due_date < current_date
         AND least(d.amount, greatest(0, d.cum_debit - coalesce(c.credited, 0))) > 0
       ) AS is_overdue,
       CASE
         WHEN x.due_date IS NULL OR x.due_date >= current_date THEN 0
         ELSE (current_date - x.due_date)
       END AS days_past_due
FROM debits AS d
LEFT JOIN credits AS c ON c.party_id = d.party_id
LEFT JOIN parties AS pp ON pp.id = d.party_id
LEFT JOIN party_bills AS b ON b.id = d.doc_id AND d.entry_kind = 'credit_sale'
CROSS JOIN LATERAL (
  SELECT coalesce(
    b.due_date,
    d.entry_date + coalesce(
      pp.payment_terms_days,
      (SELECT a.value::integer FROM app_settings AS a WHERE a.key = 'party_default_terms_days')
    )
  ) AS due_date
) AS x;

COMMENT ON VIEW party_open_items IS
  'Unpaid credit, oldest first. Payments, returns, and adjustments clear the oldest open amount. Overdue uses the 15-day due date.';

CREATE VIEW party_bill_line_stock_diff AS
SELECT l.id AS line_id,
       b.id AS bill_id,
       b.bill_no,
       b.edit_version,
       l.sku_id,
       coalesce(l.to_location_id, (SELECT id FROM stock_locations WHERE code = 'WH')) AS location_id,
       CASE
         WHEN b.status = 'active' AND l.is_active AND b.review_status <> 'possible_duplicate'
         THEN CASE b.bill_type WHEN 'return' THEN l.qty ELSE -l.qty END
         ELSE 0
       END AS wanted_qty,
       coalesce(sum(m.qty), 0) AS posted_qty,
       CASE
         WHEN b.status = 'active' AND l.is_active AND b.review_status <> 'possible_duplicate'
         THEN CASE b.bill_type WHEN 'return' THEN l.qty ELSE -l.qty END
         ELSE 0
       END - coalesce(sum(m.qty), 0) AS diff_qty
FROM party_bill_lines AS l
JOIN party_bills AS b ON b.id = l.bill_id
LEFT JOIN stock_movements AS m ON m.party_bill_line_id = l.id
WHERE b.bill_type IN ('credit_sale', 'cash_sale', 'return')
GROUP BY l.id, b.id;

COMMENT ON VIEW party_bill_line_stock_diff IS
  'Wanted stock versus posted stock for a line. A history import is expected to differ until someone posts it. A flagged duplicate wants zero.';

CREATE VIEW party_bills_possible_duplicates AS
SELECT b.party_id,
       b.bill_type,
       b.bill_date,
       b.net_amount,
       count(*) AS bills_count,
       array_agg(b.bill_no ORDER BY b.id) AS bill_nos
FROM party_bills AS b
WHERE b.status = 'active'
  AND b.review_status <> 'possible_duplicate'
GROUP BY b.party_id, b.bill_type, b.bill_date, b.net_amount
HAVING count(*) > 1;

COMMENT ON VIEW party_bills_possible_duplicates IS
  'Same party, type, date, and amount more than once. A review list, not a block.';

CREATE VIEW party_bills_import_review AS
SELECT f.id AS flagged_bill_id,
       f.bill_no AS flagged_bill_no,
       f.bill_date AS flagged_date,
       f.bill_type,
       f.walk_in_name,
       f.net_amount AS flagged_amount,
       f.source_key AS flagged_source,
       f.review_status,
       o.id AS suspected_bill_id,
       o.bill_no AS suspected_bill_no,
       o.bill_date AS suspected_date,
       o.net_amount AS suspected_amount,
       (SELECT count(*) FROM party_bill_lines AS l WHERE l.bill_id = f.id AND l.is_active) AS flagged_lines,
       (SELECT coalesce(sum(l.qty), 0) FROM party_bill_lines AS l WHERE l.bill_id = f.id AND l.is_active) AS flagged_pcs,
       (SELECT count(*) FROM party_bill_lines AS l WHERE l.bill_id = o.id AND l.is_active) AS suspected_lines,
       (SELECT coalesce(sum(l.qty), 0) FROM party_bill_lines AS l WHERE l.bill_id = o.id AND l.is_active) AS suspected_pcs,
       f.reviewed_by,
       f.reviewed_at,
       f.review_note
FROM party_bills AS f
JOIN party_bills AS o ON o.id = f.possible_duplicate_of_id
WHERE f.review_status = 'possible_duplicate'
  AND f.status = 'active';

COMMENT ON VIEW party_bills_import_review IS
  'Bills imported as a possible copy of another bill. They do not count until confirmed or voided.';

CREATE VIEW party_bills_total_check AS
SELECT b.id AS bill_id,
       b.bill_no,
       b.bill_type,
       b.net_amount,
       coalesce((
         SELECT sum(l.line_amount)
         FROM party_bill_lines AS l
         WHERE l.bill_id = b.id AND l.is_active
       ), 0) AS lines_total,
       coalesce((
         SELECT sum(p.amount)
         FROM party_bill_payments AS p
         WHERE p.bill_id = b.id
       ), 0) AS payments_total
FROM party_bills AS b
WHERE b.status = 'active'
  AND (
    (
      b.bill_type IN ('credit_sale', 'cash_sale', 'return')
      AND b.subtotal <> coalesce((
        SELECT sum(l.line_amount)
        FROM party_bill_lines AS l
        WHERE l.bill_id = b.id AND l.is_active
      ), 0)
    )
    OR (
      b.bill_type = 'cash_sale'
      AND b.net_amount <> coalesce((
        SELECT sum(p.amount) FROM party_bill_payments AS p WHERE p.bill_id = b.id
      ), 0)
    )
    OR (
      b.bill_type = 'payment'
      AND b.net_amount <> coalesce((
        SELECT sum(p.amount) FROM party_bill_payments AS p WHERE p.bill_id = b.id
      ), 0)
    )
  );

COMMENT ON VIEW party_bills_total_check IS
  'Header, lines, and payments that do not agree. A save through the functions does not land here.';

CREATE VIEW party_return_qty_warnings AS
SELECT l.id AS line_id,
       b.id AS bill_id,
       b.bill_no,
       l.sku_id,
       l.qty AS return_qty,
       coalesce(sold.sold_qty, 0) AS sold_qty
FROM party_bill_lines AS l
JOIN party_bills AS b ON b.id = l.bill_id
LEFT JOIN LATERAL (
  SELECT sum(sl.qty) AS sold_qty
  FROM party_bill_lines AS sl
  JOIN party_bills AS sb ON sb.id = sl.bill_id
  WHERE sb.party_id = b.party_id
    AND sb.bill_type IN ('credit_sale', 'cash_sale')
    AND sb.status = 'active'
    AND sb.review_status <> 'possible_duplicate'
    AND sl.is_active
    AND sl.sku_id = l.sku_id
    AND (
      b.original_bill_id IS NULL
      OR sb.id = b.original_bill_id
    )
) AS sold ON true
WHERE b.bill_type = 'return'
  AND b.status = 'active'
  AND l.is_active
  AND l.qty > coalesce(sold.sold_qty, 0);

COMMENT ON VIEW party_return_qty_warnings IS
  'Return qty above what was sold to that party for that SKU. A warning, not a block.';

-- A return into damaged stock is undone by a negative wholesale_sale on that
-- same location. A customer sale still has to leave the warehouse.
CREATE OR REPLACE FUNCTION stock_movements_before_write() RETURNS trigger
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
    AND NOT (
      NEW.movement_type = 'wholesale_sale'
      AND NEW.source_type = 'party_bill_line'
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

CREATE FUNCTION expenses_vendor_party() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.vendor_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM parties
    WHERE id = NEW.vendor_id
      AND is_supplier
      AND is_active
  ) THEN
    RAISE EXCEPTION 'the vendor has to be an active supplier party'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER expenses_vendor_party
  BEFORE INSERT OR UPDATE OF vendor_id ON expenses
  FOR EACH ROW
  EXECUTE FUNCTION expenses_vendor_party();
