-- Expenses (08), Phase 2 step 2.
-- Plain Postgres. No extensions. No Google Sheets, Meta, Shopify, or courier portal calls.
--
-- Every expense is draft or submitted, then approved, then voided. Only approved
-- rows are in the monthly views. A reversal is a new row with a positive amount
-- and counts as minus. Lot-linked production cost is not an operating expense.
-- COD settlement charges are not expenses. SadaPay tax follows its Meta row.
--
-- Not in this migration, on purpose:
--   Meta Marketing API, and auto-approval of an API import. A typed daily number
--   still needs approval.
--   File bytes for receipts. expense_attachments stores metadata only.
--   production_lots and parties. production_lot_id and vendor_id wait for those tables.
--   A file loader for the old Expenses tab. import_sheet_expense_row stores one
--   already-read row. It does not open a spreadsheet.
--
-- Trax 002272 and Leopards non-COD 7001 are real account numbers from the owner
-- on 10 Dec 2026. They are setup, not example data.

CREATE TYPE expense_pnl_group AS ENUM (
  'advertising',
  'ads_tax_charges',
  'courier_non_cod',
  'staff',
  'premises_utilities',
  'packing_material',
  'transport',
  'office_misc',
  'software_subscriptions',
  'production_extra'
);

CREATE TYPE expense_source AS ENUM (
  'manual',
  'recurring',
  'meta_import',
  'auto_tax',
  'courier_settlement',
  'sheet_import'
);

CREATE TYPE expense_status AS ENUM (
  'draft',
  'submitted',
  'approved',
  'voided'
);

CREATE TYPE money_account_type AS ENUM ('cash', 'bank', 'wallet', 'card');

CREATE TYPE recurring_frequency AS ENUM ('monthly');

CREATE TABLE money_accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL,
  name text NOT NULL,
  account_type money_account_type NOT NULL,
  bank_name text,
  account_no_last4 text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT money_accounts_code_key UNIQUE (code),
  CONSTRAINT money_accounts_name_key UNIQUE (name),
  CONSTRAINT money_accounts_code_format CHECK (code ~ '^[A-Z][A-Z0-9_]*$'),
  CONSTRAINT money_accounts_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT money_accounts_last4 CHECK (
    account_no_last4 IS NULL OR account_no_last4 ~ '^[0-9]{4}$'
  )
);

COMMENT ON TABLE money_accounts IS
  'Cash, bank, and wallets an expense is paid from, or a courier receipt arrives in. No personal account: personal spending is a Misc expense.';
COMMENT ON COLUMN money_accounts.account_no_last4 IS
  'Last four digits only. The full account number is not stored.';

INSERT INTO money_accounts (code, name, account_type) VALUES
  ('CASH', 'Cash', 'cash'),
  ('BANK', 'Bank', 'bank'),
  ('SADAPAY', 'SadaPay', 'wallet'),
  ('JAZZCASH', 'JazzCash', 'wallet'),
  ('EASYPAISA', 'Easypaisa', 'wallet');

ALTER TABLE bank_receipts
  ADD CONSTRAINT bank_receipts_money_account_fk
  FOREIGN KEY (money_account_id) REFERENCES money_accounts (id);

COMMENT ON COLUMN bank_receipts.money_account_id IS
  'The cash, bank, or wallet account the money arrived in.';
COMMENT ON TABLE bank_receipts IS
  'Money that arrived in a money account. Linked to a courier statement when it is that statement''s receipt.';

-- Example receipts already stored before this column had a target.
UPDATE bank_receipts AS br
SET money_account_id = m.id
FROM money_accounts AS m
WHERE m.code = 'BANK'
  AND br.money_account_id IS NULL
  AND (
    coalesce(br.description, '') LIKE 'EXAMPLE:%'
    OR coalesce(br.bank_reference, '') LIKE 'EXAMPLE%'
  );

CREATE TABLE expense_categories (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL,
  name text NOT NULL,
  pnl_group expense_pnl_group NOT NULL,
  is_auto_only boolean NOT NULL DEFAULT false,
  is_production boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT expense_categories_code_key UNIQUE (code),
  CONSTRAINT expense_categories_name_key UNIQUE (name),
  CONSTRAINT expense_categories_code_format CHECK (code ~ '^[A-Z][A-Z0-9_]*$'),
  CONSTRAINT expense_categories_name_not_blank CHECK (btrim(name) <> '')
);

COMMENT ON TABLE expense_categories IS
  'The 16 expense-app names. The name can change. The code and the P&L group stay, so monthly totals do not break on a rename.';
COMMENT ON COLUMN expense_categories.is_auto_only IS
  'SadaPay tax is created from a Meta Ads row. It is not picked on the entry form.';
COMMENT ON COLUMN expense_categories.is_production IS
  'With a lot id this is lot cost. Without a lot it is operating production extra (08 D2).';

INSERT INTO expense_categories (code, name, pnl_group, is_auto_only, is_production, sort_order) VALUES
  ('SALARY', 'Salary', 'staff', false, false, 1),
  ('RENT', 'Rent', 'premises_utilities', false, false, 2),
  ('UTILITIES', 'Utilities (Bijli/Gas/Internet)', 'premises_utilities', false, false, 3),
  ('PACKING', 'Packing Material', 'packing_material', false, false, 4),
  ('META_ADS', 'Meta Ads', 'advertising', false, false, 5),
  ('OTHER_ADS', 'Other Ads', 'advertising', false, false, 6),
  ('COURIER_NONCOD', 'Courier (non-COD/extra)', 'courier_non_cod', false, false, 7),
  ('TRANSPORT', 'Transport/Rickshaw', 'transport', false, false, 8),
  ('PRODUCTION_EXTRA', 'Production/Stitching extra', 'production_extra', false, true, 9),
  ('PRINTING_EXTRA', 'Printing extra', 'production_extra', false, true, 10),
  ('OFFICE', 'Office/Kitchen', 'office_misc', false, false, 11),
  ('MOBILE', 'Mobile/Internet packages', 'office_misc', false, false, 12),
  ('SOFTWARE', 'Shopify/Apps subscriptions', 'software_subscriptions', false, false, 13),
  ('REPAIRS', 'Repairs', 'office_misc', false, false, 14),
  ('MISC', 'Misc', 'office_misc', false, false, 15),
  ('SADAPAY_TAX', 'SadaPay Tax/Charges', 'ads_tax_charges', true, false, 16);

CREATE TABLE expense_category_aliases (
  alias_name text PRIMARY KEY,
  category_id bigint NOT NULL REFERENCES expense_categories (id),
  source text NOT NULL,

  CONSTRAINT expense_category_aliases_source CHECK (
    source IN ('expenses_dropdown', 'expense_categories_tab', 'ledger')
  ),
  CONSTRAINT expense_category_aliases_name_not_blank CHECK (btrim(alias_name) <> '')
);

COMMENT ON TABLE expense_category_aliases IS
  'Old Expenses-tab and Monthly Summary names, mapped to the 16 app categories (08 D1).';

INSERT INTO expense_category_aliases (alias_name, category_id, source)
SELECT v.alias_name, c.id, v.source
FROM (
  VALUES
    ('Staff Salary', 'SALARY', 'expenses_dropdown'),
    ('Utilities', 'UTILITIES', 'expenses_dropdown'),
    ('Courier (Non-COD)', 'COURIER_NONCOD', 'expenses_dropdown'),
    ('Transport', 'TRANSPORT', 'expenses_dropdown'),
    ('Mobile/Internet', 'MOBILE', 'expenses_dropdown'),
    ('Software/Shopify', 'SOFTWARE', 'expenses_dropdown'),
    ('Printing', 'PRINTING_EXTRA', 'expenses_dropdown'),
    ('Cutting/Stitching', 'PRODUCTION_EXTRA', 'expenses_dropdown'),
    ('Fabric Purchase', 'PRODUCTION_EXTRA', 'expenses_dropdown'),
    ('Dhobi/Finishing', 'PRODUCTION_EXTRA', 'expenses_dropdown'),
    ('Embroidery', 'PRODUCTION_EXTRA', 'expenses_dropdown'),
    ('Packing Material', 'PACKING', 'expense_categories_tab'),
    ('Meta Ads', 'META_ADS', 'expense_categories_tab'),
    ('SadaPay Tax/Charges', 'SADAPAY_TAX', 'expense_categories_tab'),
    ('Misc', 'MISC', 'expense_categories_tab')
) AS v(alias_name, code, source)
JOIN expense_categories AS c ON c.code = v.code;

CREATE TABLE recurring_expense_templates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  category_id bigint NOT NULL REFERENCES expense_categories (id),
  default_amount numeric(12, 2),
  paid_from_account_id bigint REFERENCES money_accounts (id),
  vendor_name text,
  frequency recurring_frequency NOT NULL DEFAULT 'monthly',
  due_day smallint,
  start_month date NOT NULL,
  end_month date,
  is_active boolean NOT NULL DEFAULT true,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT recurring_templates_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT recurring_templates_due_day CHECK (due_day IS NULL OR due_day BETWEEN 1 AND 28),
  CONSTRAINT recurring_templates_amount CHECK (default_amount IS NULL OR default_amount > 0),
  CONSTRAINT recurring_templates_months CHECK (end_month IS NULL OR end_month >= start_month),
  CONSTRAINT recurring_templates_start_day CHECK (extract(day FROM start_month) = 1),
  CONSTRAINT recurring_templates_end_day CHECK (end_month IS NULL OR extract(day FROM end_month) = 1)
);

CREATE TRIGGER recurring_expense_templates_reject_delete
  BEFORE DELETE ON recurring_expense_templates
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE recurring_expense_templates IS
  'Monthly proposal for rent or salary. Each month becomes a draft expense and still needs approval.';

CREATE TABLE expenses (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  expense_no text NOT NULL,
  expense_date date NOT NULL,
  category_id bigint NOT NULL REFERENCES expense_categories (id),
  amount numeric(12, 2) NOT NULL,

  paid_from_account_id bigint REFERENCES money_accounts (id),
  payment_reference text,
  vendor_name text,
  vendor_id bigint,
  description text,
  notes text,

  source expense_source NOT NULL DEFAULT 'manual',
  source_key text,
  parent_expense_id bigint REFERENCES expenses (id),
  production_lot_id bigint,
  settlement_id bigint REFERENCES courier_settlements (id),
  recurring_template_id bigint REFERENCES recurring_expense_templates (id),
  recurring_period date,

  reverses_expense_id bigint REFERENCES expenses (id),

  status expense_status NOT NULL DEFAULT 'draft',

  submitted_by bigint REFERENCES users (id),
  submitted_at timestamptz,
  approved_by bigint REFERENCES users (id),
  approved_at timestamptz,
  auto_approved boolean NOT NULL DEFAULT false,
  rejection_reason text,

  void_reason text,
  voided_by bigint REFERENCES users (id),
  voided_at timestamptz,

  entered_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  legacy_sheet_row integer,
  legacy_entry_id text,

  CONSTRAINT expenses_no_key UNIQUE (expense_no),
  CONSTRAINT expenses_no_format CHECK (
    expense_no ~ '^E-[0-9]{6}-[0-9]{3,}(-TAX)?$'
    OR expense_no ~ '^E-EX-[0-9]+(-TAX)?$'
  ),
  CONSTRAINT expenses_amount_pos CHECK (amount > 0),
  CONSTRAINT expenses_void_reason CHECK (
    status <> 'voided' OR (void_reason IS NOT NULL AND btrim(void_reason) <> '')
  ),
  CONSTRAINT expenses_reversal_not_self CHECK (
    reverses_expense_id IS NULL OR reverses_expense_id <> id
  ),
  CONSTRAINT expenses_parent_not_self CHECK (
    parent_expense_id IS NULL OR parent_expense_id <> id
  ),
  CONSTRAINT expenses_recurring_period CHECK (
    recurring_template_id IS NULL OR recurring_period IS NOT NULL
  ),
  CONSTRAINT expenses_recurring_period_day CHECK (
    recurring_period IS NULL OR extract(day FROM recurring_period) = 1
  ),
  CONSTRAINT expenses_approved_fields CHECK (
    status <> 'approved' OR (approved_at IS NOT NULL AND (approved_by IS NOT NULL OR auto_approved))
  ),
  CONSTRAINT expenses_legacy_row CHECK (legacy_sheet_row IS NULL OR legacy_sheet_row > 0)
);

CREATE UNIQUE INDEX expenses_source_key
  ON expenses (source, source_key)
  WHERE source_key IS NOT NULL AND status <> 'voided';

CREATE UNIQUE INDEX expenses_one_tax_per_parent
  ON expenses (parent_expense_id)
  WHERE parent_expense_id IS NOT NULL AND source = 'auto_tax' AND status <> 'voided';

CREATE UNIQUE INDEX expenses_one_reversal
  ON expenses (reverses_expense_id)
  WHERE reverses_expense_id IS NOT NULL;

CREATE UNIQUE INDEX expenses_one_recurring_per_period
  ON expenses (recurring_template_id, recurring_period)
  WHERE recurring_template_id IS NOT NULL AND status <> 'voided';

CREATE INDEX expenses_date_idx ON expenses (expense_date);
CREATE INDEX expenses_category_idx ON expenses (category_id);
CREATE INDEX expenses_status_idx ON expenses (status);
CREATE INDEX expenses_settlement_idx ON expenses (settlement_id) WHERE settlement_id IS NOT NULL;

CREATE TRIGGER expenses_set_updated_at
  BEFORE UPDATE ON expenses
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER expenses_reject_delete
  BEFORE DELETE ON expenses
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE expenses IS
  'One expense. Approved rows count in the monthly views. Void keeps the row. A refund is a reversal row, not a negative amount.';
COMMENT ON COLUMN expenses.expense_no IS
  'E-YYMMDD-NNN. E-EX numbers are example rows. A tax row keeps the Meta number plus -TAX.';
COMMENT ON COLUMN expenses.paid_from_account_id IS
  'The only payment field. Cheque or IBFT text goes in payment_reference. Required once submitted, except old sheet rows and the tax row.';
COMMENT ON COLUMN expenses.vendor_id IS
  'Reserved for parties (item 9). Not referenced yet.';
COMMENT ON COLUMN expenses.production_lot_id IS
  'Reserved for production lots (item 9). Set means lot cost, not an operating expense. Not referenced yet.';
COMMENT ON COLUMN expenses.auto_approved IS
  'Reserved for a verified Meta API import. Typed daily spend stays false and needs approval.';
COMMENT ON COLUMN expenses.source_key IS
  'sheet_expenses:<row>, meta_daily:<date>:<account>, sadapay_tax:<id>, settlement:<id>:noncod. Empty for a normal manual bill.';

CREATE TABLE expense_attachments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  expense_id bigint NOT NULL REFERENCES expenses (id),
  file_name text NOT NULL,
  storage_key text NOT NULL,
  mime_type text,
  file_sha256 text NOT NULL,
  receipt_ref text,
  uploaded_by bigint REFERENCES users (id),
  uploaded_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT expense_attachments_file_key UNIQUE (expense_id, file_sha256),
  CONSTRAINT expense_attachments_name_not_blank CHECK (btrim(file_name) <> ''),
  CONSTRAINT expense_attachments_key_not_blank CHECK (btrim(storage_key) <> ''),
  CONSTRAINT expense_attachments_sha CHECK (file_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE TRIGGER expense_attachments_reject_delete
  BEFORE DELETE ON expense_attachments
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE expense_attachments IS
  'Receipt metadata. storage_key and file_sha256 describe the receipt text. File bytes are not stored in this step.';

CREATE TABLE meta_ad_spend_daily (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  spend_date date NOT NULL,
  ad_account_id text NOT NULL DEFAULT '',
  spend_amount numeric(12, 2) NOT NULL,
  source expense_source NOT NULL DEFAULT 'manual',
  import_ref text,
  expense_id bigint REFERENCES expenses (id),
  entered_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT meta_spend_nonneg CHECK (spend_amount >= 0),
  CONSTRAINT meta_spend_source CHECK (source IN ('manual', 'meta_import')),
  CONSTRAINT meta_spend_day_key UNIQUE (spend_date, ad_account_id)
);

CREATE TRIGGER meta_ad_spend_daily_reject_delete
  BEFORE DELETE ON meta_ad_spend_daily
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE meta_ad_spend_daily IS
  'One Meta spend figure per day and ad account. Typed by a person in this step. The Marketing API is not called.';
COMMENT ON COLUMN meta_ad_spend_daily.ad_account_id IS
  'Empty string when the account is not known, so the day still has one row.';

CREATE FUNCTION expenses_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
    NEW.expense_no IS DISTINCT FROM OLD.expense_no
    OR NEW.source IS DISTINCT FROM OLD.source
    OR NEW.source_key IS DISTINCT FROM OLD.source_key
    OR NEW.parent_expense_id IS DISTINCT FROM OLD.parent_expense_id
    OR NEW.reverses_expense_id IS DISTINCT FROM OLD.reverses_expense_id
    OR NEW.entered_by IS DISTINCT FROM OLD.entered_by
  ) THEN
    RAISE EXCEPTION 'the expense number, source, and links do not change'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status IN ('submitted', 'approved')
     AND NEW.paid_from_account_id IS NULL
     AND NEW.source NOT IN ('sheet_import', 'auto_tax') THEN
    RAISE EXCEPTION 'a submitted expense needs the account it was paid from'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.source = 'auto_tax'
     AND current_setting('selection.expense_tax_sync', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'the SadaPay tax row follows its Meta Ads row'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE'
     AND current_setting('selection.expense_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'an expense changes only through the expense functions'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.status = 'approved'
     AND current_setting('selection.expense_write', true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'an expense is approved only through approve_expense'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.status = 'voided' THEN
    RAISE EXCEPTION 'an expense is voided only through void_expense'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER expenses_guard
  BEFORE INSERT OR UPDATE ON expenses
  FOR EACH ROW
  EXECUTE FUNCTION expenses_guard();

CREATE FUNCTION expense_actor_role(p_actor bigint) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role text;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  SELECT r.code INTO v_role
  FROM users AS u
  JOIN roles AS r ON r.id = u.role_id
  WHERE u.id = p_actor AND u.is_active AND r.is_active;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  RETURN v_role;
END;
$$;

CREATE FUNCTION expense_require_approver(p_actor bigint, p_entered_by bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role text;
  v_allowed text;
BEGIN
  v_role := expense_actor_role(p_actor);
  SELECT value INTO v_allowed FROM app_settings WHERE key = 'expense_approver_roles';
  IF NOT (v_role = ANY (string_to_array(replace(coalesce(v_allowed, ''), ' ', ''), ','))) THEN
    RAISE EXCEPTION 'only an owner or a manager can approve an expense'
      USING ERRCODE = '55000';
  END IF;
  IF p_entered_by IS NOT NULL AND p_actor = p_entered_by AND v_role <> 'owner' THEN
    RAISE EXCEPTION 'the approver has to be a different person, unless they are the owner'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

COMMENT ON FUNCTION expense_require_approver(bigint, bigint) IS
  'Owner or manager, and not the person who entered the expense, unless that person is the owner (08 D3).';

CREATE FUNCTION next_expense_no(p_on date) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prefix text;
  v_n integer;
BEGIN
  IF p_on IS NULL THEN
    RAISE EXCEPTION 'an expense needs a date' USING ERRCODE = '55000';
  END IF;
  v_prefix := 'E-' || to_char(p_on, 'YYMMDD') || '-';
  PERFORM pg_advisory_xact_lock(hashtext('expense:' || v_prefix)::bigint);
  SELECT coalesce(max((substring(expense_no FROM length(v_prefix) + 1))::integer), 0) + 1
    INTO v_n
  FROM expenses
  WHERE expense_no ~ ('^' || v_prefix || '[0-9]+$');
  RETURN v_prefix || lpad(v_n::text, 3, '0');
END;
$$;

COMMENT ON FUNCTION next_expense_no(date) IS
  'Next E-YYMMDD-NNN for that date. Example E-EX numbers and -TAX rows are ignored.';

CREATE FUNCTION expense_audit(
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
  VALUES ('expenses', p_row_id, p_action, p_old, p_new, NULLIF(btrim(coalesce(p_reason, '')), ''), p_actor);
$$;

CREATE FUNCTION expense_snapshot(p_id bigint) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'expense_no', e.expense_no,
    'expense_date', e.expense_date,
    'category_id', e.category_id,
    'amount', e.amount,
    'paid_from_account_id', e.paid_from_account_id,
    'vendor_name', e.vendor_name,
    'status', e.status,
    'source', e.source,
    'production_lot_id', e.production_lot_id,
    'settlement_id', e.settlement_id,
    'parent_expense_id', e.parent_expense_id,
    'reverses_expense_id', e.reverses_expense_id
  )
  FROM expenses AS e
  WHERE e.id = p_id;
$$;

CREATE FUNCTION expense_insert(
  p_expense_date date,
  p_category_id bigint,
  p_amount numeric,
  p_paid_from_account_id bigint,
  p_payment_reference text,
  p_vendor_name text,
  p_description text,
  p_notes text,
  p_source expense_source,
  p_source_key text,
  p_parent_expense_id bigint,
  p_production_lot_id bigint,
  p_settlement_id bigint,
  p_recurring_template_id bigint,
  p_recurring_period date,
  p_reverses_expense_id bigint,
  p_status expense_status,
  p_actor bigint,
  p_legacy_sheet_row integer,
  p_legacy_entry_id text,
  p_expense_no text
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_auto boolean;
  v_active boolean;
  v_production boolean;
  v_account_type courier_account_type;
  v_settlement_status settlement_status;
  v_no text;
  v_key text;
BEGIN
  PERFORM expense_actor_role(p_actor);
  IF p_expense_date IS NULL THEN
    RAISE EXCEPTION 'an expense needs a date' USING ERRCODE = '55000';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'the amount has to be above zero' USING ERRCODE = '55000';
  END IF;
  IF p_status NOT IN ('draft', 'submitted') THEN
    RAISE EXCEPTION 'a new expense starts as a draft or submitted' USING ERRCODE = '55000';
  END IF;

  SELECT is_auto_only, is_active, is_production
    INTO v_auto, v_active, v_production
  FROM expense_categories
  WHERE id = p_category_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that category does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_auto AND p_source IS DISTINCT FROM 'auto_tax' THEN
    RAISE EXCEPTION 'SadaPay tax is created from a Meta Ads expense' USING ERRCODE = '55000';
  END IF;
  IF NOT v_active AND p_source IN ('manual', 'recurring', 'meta_import') THEN
    RAISE EXCEPTION 'that category is not active' USING ERRCODE = '55000';
  END IF;
  IF p_production_lot_id IS NOT NULL AND NOT v_production THEN
    RAISE EXCEPTION 'a lot link is only for a production category' USING ERRCODE = '55000';
  END IF;

  IF p_paid_from_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM money_accounts WHERE id = p_paid_from_account_id AND is_active
  ) THEN
    RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
  END IF;

  IF p_settlement_id IS NOT NULL THEN
    SELECT a.account_type, s.status
      INTO v_account_type, v_settlement_status
    FROM courier_settlements AS s
    JOIN courier_accounts AS a ON a.id = s.courier_account_id
    WHERE s.id = p_settlement_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'that courier statement does not exist' USING ERRCODE = '55000';
    END IF;
    IF v_settlement_status = 'voided' THEN
      RAISE EXCEPTION 'that courier statement is voided' USING ERRCODE = '55000';
    END IF;
    IF v_account_type IS DISTINCT FROM 'non_cod' THEN
      RAISE EXCEPTION 'charges on a COD settlement stay in the courier payment and are not entered as an expense'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  v_key := NULLIF(btrim(coalesce(p_source_key, '')), '');
  IF v_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM expenses
    WHERE source = p_source AND source_key = v_key AND status <> 'voided'
  ) THEN
    RAISE EXCEPTION 'this source is already stored' USING ERRCODE = '55000';
  END IF;

  v_no := NULLIF(btrim(coalesce(p_expense_no, '')), '');
  IF v_no IS NULL THEN
    v_no := next_expense_no(p_expense_date);
  END IF;

  INSERT INTO expenses (
    expense_no, expense_date, category_id, amount,
    paid_from_account_id, payment_reference, vendor_name, description, notes,
    source, source_key, parent_expense_id, production_lot_id, settlement_id,
    recurring_template_id, recurring_period, reverses_expense_id,
    status, submitted_by, submitted_at, entered_by,
    legacy_sheet_row, legacy_entry_id
  ) VALUES (
    v_no,
    p_expense_date,
    p_category_id,
    p_amount,
    p_paid_from_account_id,
    NULLIF(btrim(coalesce(p_payment_reference, '')), ''),
    NULLIF(btrim(coalesce(p_vendor_name, '')), ''),
    NULLIF(btrim(coalesce(p_description, '')), ''),
    NULLIF(btrim(coalesce(p_notes, '')), ''),
    p_source,
    v_key,
    p_parent_expense_id,
    p_production_lot_id,
    p_settlement_id,
    p_recurring_template_id,
    p_recurring_period,
    p_reverses_expense_id,
    p_status,
    CASE WHEN p_status = 'submitted' THEN p_actor ELSE NULL END,
    CASE WHEN p_status = 'submitted' THEN now() ELSE NULL END,
    p_actor,
    p_legacy_sheet_row,
    NULLIF(btrim(coalesce(p_legacy_entry_id, '')), '')
  )
  RETURNING id INTO v_id;

  PERFORM expense_audit(v_id, 'insert', NULL, expense_snapshot(v_id), NULL, p_actor);
  RETURN v_id;
END;
$$;

CREATE FUNCTION expense_sync_tax(p_meta_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_meta expenses%ROWTYPE;
  v_tax expenses%ROWTYPE;
  v_code text;
  v_rate numeric;
  v_amount numeric(12, 2);
  v_category bigint;
  v_tax_id bigint;
  v_old jsonb;
  v_action text;
BEGIN
  SELECT * INTO v_meta FROM expenses WHERE id = p_meta_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT code INTO v_code FROM expense_categories WHERE id = v_meta.category_id;
  IF v_code IS DISTINCT FROM 'META_ADS' OR v_meta.source NOT IN ('manual', 'meta_import') THEN
    RETURN;
  END IF;

  SELECT value::numeric INTO v_rate FROM app_settings WHERE key = 'sadapay_tax_rate';
  IF v_rate IS NULL OR v_rate < 0 THEN
    RAISE EXCEPTION 'SadaPay tax rate is not set' USING ERRCODE = '55000';
  END IF;
  v_amount := round(v_meta.amount * v_rate, 2);

  SELECT * INTO v_tax
  FROM expenses
  WHERE parent_expense_id = p_meta_id AND source = 'auto_tax' AND status <> 'voided'
  ORDER BY id
  LIMIT 1;

  IF v_tax.id IS NULL THEN
    SELECT * INTO v_tax
    FROM expenses
    WHERE parent_expense_id = p_meta_id AND source = 'auto_tax'
    ORDER BY id DESC
    LIMIT 1;
  END IF;

  PERFORM set_config('selection.expense_tax_sync', '1', true);
  BEGIN
    IF v_meta.status = 'voided' THEN
      IF v_tax.id IS NOT NULL AND v_tax.status IS DISTINCT FROM 'voided' THEN
        v_old := expense_snapshot(v_tax.id);
        UPDATE expenses
        SET status = 'voided',
            void_reason = v_meta.void_reason,
            voided_by = v_meta.voided_by,
            voided_at = v_meta.voided_at
        WHERE id = v_tax.id;
        PERFORM expense_audit(v_tax.id, 'void', v_old, expense_snapshot(v_tax.id), v_meta.void_reason, p_actor);
      END IF;
      PERFORM set_config('selection.expense_tax_sync', '', true);
      RETURN;
    END IF;

    IF v_amount <= 0 THEN
      RAISE EXCEPTION 'SadaPay tax came out at zero' USING ERRCODE = '55000';
    END IF;

    SELECT id INTO v_category FROM expense_categories WHERE code = 'SADAPAY_TAX';

    IF v_tax.id IS NULL THEN
      v_tax_id := expense_insert(
        v_meta.expense_date,
        v_category,
        v_amount,
        v_meta.paid_from_account_id,
        NULL,
        'SadaPay',
        'SadaPay 9% tax on ' || v_meta.expense_no,
        CASE WHEN coalesce(v_meta.notes, '') LIKE 'EXAMPLE:%' THEN v_meta.notes ELSE NULL END,
        'auto_tax',
        'sadapay_tax:' || v_meta.id::text,
        v_meta.id,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        'draft',
        coalesce(v_meta.entered_by, p_actor),
        NULL,
        NULL,
        v_meta.expense_no || '-TAX'
      );
    ELSE
      v_tax_id := v_tax.id;
    END IF;

    v_old := expense_snapshot(v_tax_id);
    UPDATE expenses
    SET expense_date = v_meta.expense_date,
        amount = v_amount,
        paid_from_account_id = v_meta.paid_from_account_id,
        description = 'SadaPay 9% tax on ' || v_meta.expense_no,
        notes = CASE
          WHEN coalesce(v_meta.notes, '') LIKE 'EXAMPLE:%' THEN v_meta.notes
          ELSE notes
        END,
        status = v_meta.status,
        submitted_by = v_meta.submitted_by,
        submitted_at = v_meta.submitted_at,
        approved_by = v_meta.approved_by,
        approved_at = v_meta.approved_at,
        auto_approved = v_meta.auto_approved,
        rejection_reason = v_meta.rejection_reason,
        void_reason = NULL,
        voided_by = NULL,
        voided_at = NULL
    WHERE id = v_tax_id;

    IF v_old IS DISTINCT FROM expense_snapshot(v_tax_id) THEN
      v_action := CASE
        WHEN v_tax.status = 'voided' THEN 'restore'
        ELSE 'update'
      END;
      PERFORM expense_audit(v_tax_id, v_action, v_old, expense_snapshot(v_tax_id), NULL, p_actor);
    END IF;

    PERFORM set_config('selection.expense_tax_sync', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION expense_sync_tax(bigint, bigint) IS
  'Creates or updates the SadaPay tax row so it keeps the Meta row''s date, amount times the tax rate, and status.';

CREATE FUNCTION expense_money_account(p_code text) RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT id
  FROM money_accounts
  WHERE code = upper(btrim(coalesce(p_code, '')))
    AND is_active;
$$;

CREATE FUNCTION expense_category_by_code(p_code text) RETURNS expense_categories
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT *
  FROM expense_categories
  WHERE code = upper(btrim(coalesce(p_code, '')));
$$;

CREATE FUNCTION save_expense(
  p_expense_date date,
  p_category_code text,
  p_amount numeric,
  p_paid_from_code text,
  p_payment_reference text,
  p_vendor_name text,
  p_description text,
  p_notes text,
  p_production_lot_id bigint,
  p_settlement_id bigint,
  p_submit boolean,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_category expense_categories;
  v_account bigint;
  v_id bigint;
  v_code text;
BEGIN
  v_code := NULLIF(btrim(coalesce(p_paid_from_code, '')), '');
  IF v_code IS NOT NULL THEN
    v_account := expense_money_account(v_code);
    IF v_account IS NULL THEN
      RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
    END IF;
  END IF;

  SELECT * INTO v_category FROM expense_category_by_code(p_category_code);
  IF v_category.id IS NULL THEN
    RAISE EXCEPTION 'that category does not exist' USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    v_id := expense_insert(
      p_expense_date,
      v_category.id,
      p_amount,
      v_account,
      p_payment_reference,
      p_vendor_name,
      p_description,
      p_notes,
      'manual',
      NULL,
      NULL,
      p_production_lot_id,
      p_settlement_id,
      NULL,
      NULL,
      NULL,
      CASE WHEN coalesce(p_submit, false) THEN 'submitted'::expense_status ELSE 'draft'::expense_status END,
      p_actor,
      NULL,
      NULL,
      NULL
    );
    PERFORM expense_sync_tax(v_id, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
    RETURN v_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION save_expense(date, text, numeric, text, text, text, text, text, bigint, bigint, boolean, bigint) IS
  'Accountant entry. Submit sends it for approval. Meta Ads also writes the SadaPay tax row.';

CREATE FUNCTION edit_expense(
  p_id bigint,
  p_expense_date date,
  p_category_code text,
  p_amount numeric,
  p_paid_from_code text,
  p_payment_reference text,
  p_vendor_name text,
  p_description text,
  p_notes text,
  p_production_lot_id bigint,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old expenses%ROWTYPE;
  v_category expense_categories;
  v_account bigint;
  v_old_code text;
  v_status expense_status;
  v_paid text;
BEGIN
  PERFORM expense_actor_role(p_actor);
  SELECT * INTO v_old FROM expenses WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_old.status = 'voided' THEN
    RAISE EXCEPTION 'a voided expense is restored, not edited' USING ERRCODE = '55000';
  END IF;
  IF v_old.source = 'auto_tax' THEN
    RAISE EXCEPTION 'the SadaPay tax row follows its Meta Ads row' USING ERRCODE = '55000';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'the amount has to be above zero' USING ERRCODE = '55000';
  END IF;
  IF p_expense_date IS NULL THEN
    RAISE EXCEPTION 'an expense needs a date' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO v_category FROM expense_category_by_code(p_category_code);
  IF v_category.id IS NULL THEN
    RAISE EXCEPTION 'that category does not exist' USING ERRCODE = '55000';
  END IF;
  IF NOT v_category.is_active AND v_category.id IS DISTINCT FROM v_old.category_id THEN
    RAISE EXCEPTION 'that category is not active' USING ERRCODE = '55000';
  END IF;
  IF v_category.is_auto_only THEN
    RAISE EXCEPTION 'SadaPay tax is created from a Meta Ads expense' USING ERRCODE = '55000';
  END IF;
  IF p_production_lot_id IS NOT NULL AND NOT v_category.is_production THEN
    RAISE EXCEPTION 'a lot link is only for a production category' USING ERRCODE = '55000';
  END IF;

  IF coalesce(v_old.source_key, '') LIKE 'meta_daily:%'
     AND p_expense_date IS DISTINCT FROM v_old.expense_date THEN
    RAISE EXCEPTION 'a Meta daily expense keeps its date' USING ERRCODE = '55000';
  END IF;

  SELECT code INTO v_old_code FROM expense_categories WHERE id = v_old.category_id;
  IF v_old_code = 'META_ADS' AND v_category.code IS DISTINCT FROM 'META_ADS' AND (
    v_old.source IN ('manual', 'meta_import')
    OR EXISTS (
      SELECT 1 FROM expenses
      WHERE parent_expense_id = p_id AND source = 'auto_tax' AND status <> 'voided'
    )
  ) THEN
    RAISE EXCEPTION 'a Meta Ads expense keeps its category so the tax row stays linked'
      USING ERRCODE = '55000';
  END IF;

  v_paid := NULLIF(btrim(coalesce(p_paid_from_code, '')), '');
  IF v_paid IS NOT NULL THEN
    v_account := expense_money_account(v_paid);
    IF v_account IS NULL THEN
      RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
    END IF;
  END IF;

  v_status := v_old.status;
  IF v_old.status = 'approved' THEN
    v_status := 'submitted';
  END IF;

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    UPDATE expenses
    SET expense_date = p_expense_date,
        category_id = v_category.id,
        amount = p_amount,
        paid_from_account_id = v_account,
        payment_reference = NULLIF(btrim(coalesce(p_payment_reference, '')), ''),
        vendor_name = NULLIF(btrim(coalesce(p_vendor_name, '')), ''),
        description = NULLIF(btrim(coalesce(p_description, '')), ''),
        notes = NULLIF(btrim(coalesce(p_notes, '')), ''),
        production_lot_id = p_production_lot_id,
        status = v_status,
        submitted_by = CASE WHEN v_status = 'submitted' THEN p_actor ELSE submitted_by END,
        submitted_at = CASE WHEN v_status = 'submitted' THEN now() ELSE submitted_at END,
        approved_by = CASE WHEN v_status = 'approved' THEN approved_by ELSE NULL END,
        approved_at = CASE WHEN v_status = 'approved' THEN approved_at ELSE NULL END,
        auto_approved = CASE WHEN v_status = 'approved' THEN auto_approved ELSE false END,
        rejection_reason = CASE WHEN v_old.status = 'approved' THEN NULL ELSE rejection_reason END
    WHERE id = p_id;

    IF v_old.source_key LIKE 'meta_daily:%' THEN
      UPDATE meta_ad_spend_daily
      SET spend_amount = p_amount
      WHERE expense_id = p_id;
    END IF;

    PERFORM expense_audit(
      p_id,
      'update',
      jsonb_build_object(
        'expense_date', v_old.expense_date,
        'category_id', v_old.category_id,
        'amount', v_old.amount,
        'status', v_old.status,
        'paid_from_account_id', v_old.paid_from_account_id,
        'vendor_name', v_old.vendor_name,
        'production_lot_id', v_old.production_lot_id
      ),
      expense_snapshot(p_id),
      CASE WHEN v_old.status = 'approved' THEN 'edited after approval; waiting for approval again' ELSE NULL END,
      p_actor
    );
    PERFORM expense_sync_tax(p_id, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION edit_expense(bigint, date, text, numeric, text, text, text, text, text, bigint, bigint) IS
  'Edits a draft or a submitted expense. An approved expense goes back to submitted for approval. The number does not change.';

CREATE FUNCTION submit_expense(p_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old expenses%ROWTYPE;
BEGIN
  PERFORM expense_actor_role(p_actor);
  SELECT * INTO v_old FROM expenses WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_old.source = 'auto_tax' THEN
    RAISE EXCEPTION 'the SadaPay tax row follows its Meta Ads row' USING ERRCODE = '55000';
  END IF;
  IF v_old.status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'only a draft can be submitted' USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    UPDATE expenses
    SET status = 'submitted',
        submitted_by = p_actor,
        submitted_at = now(),
        rejection_reason = NULL
    WHERE id = p_id;
    PERFORM expense_audit(p_id, 'update', expense_snapshot_status(v_old.status), expense_snapshot(p_id), NULL, p_actor);
    PERFORM expense_sync_tax(p_id, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

-- Helper used above. Created after submit references it, so submit must come after this.
-- Postgres allows the call because submit is not executed at create time.
CREATE FUNCTION expense_snapshot_status(p_status expense_status) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object('status', p_status);
$$;

CREATE FUNCTION approve_expense(p_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old expenses%ROWTYPE;
BEGIN
  SELECT * INTO v_old FROM expenses WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_old.source = 'auto_tax' THEN
    RAISE EXCEPTION 'the SadaPay tax row follows its Meta Ads row' USING ERRCODE = '55000';
  END IF;
  IF v_old.status IS DISTINCT FROM 'submitted' THEN
    RAISE EXCEPTION 'only a submitted expense can be approved' USING ERRCODE = '55000';
  END IF;
  PERFORM expense_require_approver(p_actor, v_old.entered_by);

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    UPDATE expenses
    SET status = 'approved',
        approved_by = p_actor,
        approved_at = now(),
        auto_approved = false
    WHERE id = p_id;
    PERFORM expense_audit(p_id, 'update', expense_snapshot_status(v_old.status), expense_snapshot(p_id), NULL, p_actor);
    PERFORM expense_sync_tax(p_id, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION approve_expense(bigint, bigint) IS
  'Posts the expense. The linked SadaPay tax row is approved with it and cannot be approved alone.';

CREATE FUNCTION send_back_expense(p_id bigint, p_reason text, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old expenses%ROWTYPE;
  v_reason text;
BEGIN
  v_reason := NULLIF(btrim(coalesce(p_reason, '')), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'a rejection reason is required' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_old FROM expenses WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_old.source = 'auto_tax' THEN
    RAISE EXCEPTION 'the SadaPay tax row follows its Meta Ads row' USING ERRCODE = '55000';
  END IF;
  IF v_old.status IS DISTINCT FROM 'submitted' THEN
    RAISE EXCEPTION 'only a submitted expense can be sent back' USING ERRCODE = '55000';
  END IF;
  PERFORM expense_require_approver(p_actor, v_old.entered_by);

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    UPDATE expenses
    SET status = 'draft',
        rejection_reason = v_reason,
        approved_by = NULL,
        approved_at = NULL,
        auto_approved = false
    WHERE id = p_id;
    PERFORM expense_audit(p_id, 'update', expense_snapshot_status(v_old.status), expense_snapshot(p_id), v_reason, p_actor);
    PERFORM expense_sync_tax(p_id, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

CREATE FUNCTION void_expense(p_id bigint, p_reason text, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old expenses%ROWTYPE;
  v_reason text;
BEGIN
  v_reason := NULLIF(btrim(coalesce(p_reason, '')), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'a void reason is required' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_old FROM expenses WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_old.status = 'voided' THEN
    RAISE EXCEPTION 'this expense is already voided' USING ERRCODE = '55000';
  END IF;
  IF v_old.source = 'auto_tax' THEN
    RAISE EXCEPTION 'the SadaPay tax row follows its Meta Ads row' USING ERRCODE = '55000';
  END IF;
  PERFORM expense_require_approver(p_actor, v_old.entered_by);

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    UPDATE expenses
    SET status = 'voided',
        void_reason = v_reason,
        voided_by = p_actor,
        voided_at = now()
    WHERE id = p_id;
    PERFORM expense_audit(p_id, 'void', expense_snapshot_status(v_old.status), expense_snapshot(p_id), v_reason, p_actor);
    PERFORM expense_sync_tax(p_id, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION void_expense(bigint, text, bigint) IS
  'Soft delete. The row stays. A Meta Ads void also voids its tax row. The tax row cannot be voided on its own.';

CREATE FUNCTION restore_expense(p_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old expenses%ROWTYPE;
BEGIN
  SELECT * INTO v_old FROM expenses WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_old.status IS DISTINCT FROM 'voided' THEN
    RAISE EXCEPTION 'only a voided expense can be restored' USING ERRCODE = '55000';
  END IF;
  IF v_old.source = 'auto_tax' THEN
    RAISE EXCEPTION 'the SadaPay tax row follows its Meta Ads row' USING ERRCODE = '55000';
  END IF;
  IF v_old.source_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM expenses
    WHERE source = v_old.source
      AND source_key = v_old.source_key
      AND status <> 'voided'
      AND id <> p_id
  ) THEN
    RAISE EXCEPTION 'another live expense already uses this source' USING ERRCODE = '55000';
  END IF;
  PERFORM expense_require_approver(p_actor, v_old.entered_by);

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    UPDATE expenses
    SET status = 'submitted',
        submitted_by = p_actor,
        submitted_at = now(),
        void_reason = NULL,
        voided_by = NULL,
        voided_at = NULL,
        approved_by = NULL,
        approved_at = NULL,
        auto_approved = false,
        rejection_reason = NULL
    WHERE id = p_id;
    PERFORM expense_audit(p_id, 'restore', expense_snapshot_status(v_old.status), expense_snapshot(p_id), NULL, p_actor);
    PERFORM expense_sync_tax(p_id, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION restore_expense(bigint, bigint) IS
  'Voided expense goes back to submitted and needs approval again. Refused when another live row has the same source.';

CREATE FUNCTION reverse_expense(
  p_id bigint,
  p_expense_date date,
  p_reason text,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old expenses%ROWTYPE;
  v_reason text;
  v_id bigint;
BEGIN
  v_reason := NULLIF(btrim(coalesce(p_reason, '')), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'a reversal reason is required' USING ERRCODE = '55000';
  END IF;
  PERFORM expense_actor_role(p_actor);
  SELECT * INTO v_old FROM expenses WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_old.status IS DISTINCT FROM 'approved' OR v_old.reverses_expense_id IS NOT NULL THEN
    RAISE EXCEPTION 'only an approved expense can be reversed' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM expenses WHERE reverses_expense_id = p_id) THEN
    RAISE EXCEPTION 'this expense already has a reversal' USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    v_id := expense_insert(
      coalesce(p_expense_date, (now() AT TIME ZONE 'Asia/Karachi')::date),
      v_old.category_id,
      v_old.amount,
      v_old.paid_from_account_id,
      NULL,
      v_old.vendor_name,
      'Reversal of ' || v_old.expense_no,
      v_reason,
      'manual',
      NULL,
      NULL,
      v_old.production_lot_id,
      NULL,
      NULL,
      NULL,
      p_id,
      'submitted',
      p_actor,
      NULL,
      NULL,
      NULL
    );
    PERFORM expense_audit(p_id, 'reverse', expense_snapshot(p_id), expense_snapshot(v_id), v_reason, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
    RETURN v_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION reverse_expense(bigint, date, text, bigint) IS
  'A refund or a correction in a later month. The new row is positive, counts as minus once approved, and needs its own approval.';

CREATE FUNCTION add_expense_attachment(
  p_expense_id bigint,
  p_file_name text,
  p_receipt_ref text,
  p_mime_type text,
  p_file_sha256 text,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_name text;
  v_sha text;
BEGIN
  PERFORM expense_actor_role(p_actor);
  IF NOT EXISTS (SELECT 1 FROM expenses WHERE id = p_expense_id AND status <> 'voided') THEN
    RAISE EXCEPTION 'that expense does not exist' USING ERRCODE = '55000';
  END IF;
  v_name := NULLIF(btrim(coalesce(p_file_name, '')), '');
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'a receipt needs a file name' USING ERRCODE = '55000';
  END IF;
  v_sha := lower(btrim(coalesce(p_file_sha256, '')));
  IF v_sha !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'a receipt needs a metadata hash' USING ERRCODE = '55000';
  END IF;

  INSERT INTO expense_attachments (
    expense_id, file_name, storage_key, mime_type, file_sha256, receipt_ref, uploaded_by
  ) VALUES (
    p_expense_id,
    v_name,
    'metadata/' || p_expense_id::text || '/' || v_sha,
    NULLIF(btrim(coalesce(p_mime_type, '')), ''),
    v_sha,
    NULLIF(btrim(coalesce(p_receipt_ref, '')), ''),
    p_actor
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION add_expense_attachment(bigint, text, text, text, text, bigint) IS
  'Stores receipt metadata. The hash is of the name and reference, not of file bytes.';

CREATE FUNCTION record_meta_daily_spend(
  p_spend_date date,
  p_ad_account_id text,
  p_amount numeric,
  p_notes text,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_account text;
  v_category expense_categories;
  v_paid bigint;
  v_key text;
  v_id bigint;
  v_notes text;
BEGIN
  PERFORM expense_actor_role(p_actor);
  IF p_spend_date IS NULL THEN
    RAISE EXCEPTION 'an expense needs a date' USING ERRCODE = '55000';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'the amount has to be above zero' USING ERRCODE = '55000';
  END IF;
  v_account := coalesce(NULLIF(btrim(coalesce(p_ad_account_id, '')), ''), '');
  v_key := 'meta_daily:' || to_char(p_spend_date, 'YYYY-MM-DD') || ':' || v_account;
  v_notes := NULLIF(btrim(coalesce(p_notes, '')), '');
  IF EXISTS (
    SELECT 1
    FROM meta_ad_spend_daily AS d
    JOIN expenses AS e ON e.id = d.expense_id
    WHERE d.spend_date = p_spend_date
      AND d.ad_account_id = v_account
      AND e.status <> 'voided'
  ) THEN
    RAISE EXCEPTION 'this Meta spend is already entered for that day' USING ERRCODE = '55000';
  END IF;

  SELECT * INTO v_category FROM expense_categories WHERE code = 'META_ADS';
  v_paid := expense_money_account('SADAPAY');

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    v_id := expense_insert(
      p_spend_date,
      v_category.id,
      p_amount,
      v_paid,
      NULL,
      'Meta',
      'Meta daily spend',
      v_notes,
      'manual',
      v_key,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      'submitted',
      p_actor,
      NULL,
      NULL,
      NULL
    );
    INSERT INTO meta_ad_spend_daily (
      spend_date, ad_account_id, spend_amount, source, import_ref, expense_id, entered_by
    ) VALUES (
      p_spend_date, v_account, p_amount, 'manual', v_notes, v_id, p_actor
    )
    ON CONFLICT (spend_date, ad_account_id) DO UPDATE
    SET spend_amount = EXCLUDED.spend_amount,
        expense_id = EXCLUDED.expense_id,
        source = 'manual',
        import_ref = EXCLUDED.import_ref,
        entered_by = EXCLUDED.entered_by;
    PERFORM expense_sync_tax(v_id, p_actor);
    PERFORM set_config('selection.expense_write', '', true);
    RETURN v_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_tax_sync', '', true);
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION record_meta_daily_spend(date, text, numeric, text, bigint) IS
  'Typed daily Meta spend. Paid from SadaPay, submitted for approval, with a tax row at the configured rate. No Meta API call.';

CREATE FUNCTION save_recurring_template(
  p_name text,
  p_category_code text,
  p_default_amount numeric,
  p_paid_from_code text,
  p_vendor_name text,
  p_due_day integer,
  p_start_month date,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_category expense_categories;
  v_account bigint;
  v_name text;
  v_id bigint;
  v_paid text;
BEGIN
  PERFORM expense_actor_role(p_actor);
  v_name := NULLIF(btrim(coalesce(p_name, '')), '');
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'a template needs a name' USING ERRCODE = '55000';
  END IF;
  IF p_start_month IS NULL THEN
    RAISE EXCEPTION 'a template needs a start month' USING ERRCODE = '55000';
  END IF;
  IF p_due_day IS NOT NULL AND (p_due_day < 1 OR p_due_day > 28) THEN
    RAISE EXCEPTION 'the due day is from 1 to 28' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_category FROM expense_category_by_code(p_category_code);
  IF v_category.id IS NULL OR NOT v_category.is_active OR v_category.is_auto_only THEN
    RAISE EXCEPTION 'that category is not active' USING ERRCODE = '55000';
  END IF;
  v_paid := NULLIF(btrim(coalesce(p_paid_from_code, '')), '');
  IF v_paid IS NOT NULL THEN
    v_account := expense_money_account(v_paid);
    IF v_account IS NULL THEN
      RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
    END IF;
  END IF;

  INSERT INTO recurring_expense_templates (
    name, category_id, default_amount, paid_from_account_id, vendor_name,
    due_day, start_month, created_by
  ) VALUES (
    v_name,
    v_category.id,
    p_default_amount,
    v_account,
    NULLIF(btrim(coalesce(p_vendor_name, '')), ''),
    p_due_day::smallint,
    date_trunc('month', p_start_month)::date,
    p_actor
  )
  RETURNING id INTO v_id;

  INSERT INTO audit_log (table_name, row_id, action, new_values, changed_by)
  VALUES (
    'recurring_expense_templates',
    v_id,
    'insert',
    jsonb_build_object('name', v_name, 'category', v_category.code, 'amount', p_default_amount),
    p_actor
  );
  RETURN v_id;
END;
$$;

CREATE FUNCTION generate_recurring_drafts(p_month date, p_actor bigint) RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_month date;
  v_template recurring_expense_templates;
  v_date date;
  v_notes text;
  v_count integer := 0;
BEGIN
  PERFORM expense_actor_role(p_actor);
  IF p_month IS NULL THEN
    RAISE EXCEPTION 'a template needs a start month' USING ERRCODE = '55000';
  END IF;
  v_month := date_trunc('month', p_month)::date;

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    FOR v_template IN
      SELECT *
      FROM recurring_expense_templates
      WHERE is_active
        AND start_month <= v_month
        AND (end_month IS NULL OR end_month >= v_month)
        AND default_amount IS NOT NULL
    LOOP
      IF EXISTS (
        SELECT 1 FROM expenses
        WHERE recurring_template_id = v_template.id
          AND recurring_period = v_month
          AND status <> 'voided'
      ) THEN
        CONTINUE;
      END IF;

      v_date := make_date(
        extract(year FROM v_month)::integer,
        extract(month FROM v_month)::integer,
        coalesce(v_template.due_day, 1)
      );
      v_notes := CASE
        WHEN v_template.name LIKE 'EXAMPLE:%' THEN v_template.name
        ELSE NULL
      END;
      PERFORM expense_insert(
        v_date,
        v_template.category_id,
        v_template.default_amount,
        v_template.paid_from_account_id,
        NULL,
        v_template.vendor_name,
        v_template.name,
        v_notes,
        'recurring',
        NULL,
        NULL,
        NULL,
        NULL,
        v_template.id,
        v_month,
        NULL,
        'draft',
        p_actor,
        NULL,
        NULL,
        NULL
      );
      v_count := v_count + 1;
    END LOOP;
    PERFORM set_config('selection.expense_write', '', true);
    RETURN v_count;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION generate_recurring_drafts(date, bigint) IS
  'One draft per active template for that month. A second run does not add another. Drafts do not count until approved.';

CREATE FUNCTION deactivate_recurring_template(p_id bigint, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM expense_actor_role(p_actor);
  UPDATE recurring_expense_templates
  SET is_active = false
  WHERE id = p_id AND is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that template does not exist' USING ERRCODE = '55000';
  END IF;
  INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
  VALUES ('recurring_expense_templates', p_id, 'update', jsonb_build_object('is_active', false), 'template stopped', p_actor);
END;
$$;

CREATE FUNCTION post_courier_noncod_expense(
  p_settlement_id bigint,
  p_amount numeric,
  p_paid_from_code text,
  p_notes text,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_category expense_categories;
  v_account bigint;
  v_paid text;
  v_courier text;
  v_id bigint;
  v_status expense_status;
BEGIN
  PERFORM expense_actor_role(p_actor);
  SELECT c.name INTO v_courier
  FROM courier_settlements AS s
  JOIN couriers AS c ON c.id = s.courier_id
  WHERE s.id = p_settlement_id;
  SELECT * INTO v_category FROM expense_categories WHERE code = 'COURIER_NONCOD';
  v_paid := NULLIF(btrim(coalesce(p_paid_from_code, '')), '');
  IF v_paid IS NOT NULL THEN
    v_account := expense_money_account(v_paid);
    IF v_account IS NULL THEN
      RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
    END IF;
  END IF;
  v_status := CASE WHEN v_account IS NULL THEN 'draft'::expense_status ELSE 'submitted'::expense_status END;

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    v_id := expense_insert(
      (now() AT TIME ZONE 'Asia/Karachi')::date,
      v_category.id,
      p_amount,
      v_account,
      NULL,
      v_courier,
      'Non-COD courier charges',
      NULLIF(btrim(coalesce(p_notes, '')), ''),
      'courier_settlement',
      'settlement:' || p_settlement_id::text || ':noncod',
      NULL,
      NULL,
      p_settlement_id,
      NULL,
      NULL,
      NULL,
      v_status,
      p_actor,
      NULL,
      NULL,
      NULL
    );
    PERFORM set_config('selection.expense_write', '', true);
    RETURN v_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION post_courier_noncod_expense(bigint, numeric, text, text, bigint) IS
  'Posts charges for a non-COD courier account only. COD statement charges stay in the courier payment and are refused here.';

CREATE FUNCTION import_sheet_expense_row(
  p_sheet_row integer,
  p_expense_date date,
  p_category_name text,
  p_amount numeric,
  p_vendor_name text,
  p_description text,
  p_legacy_entry_id text,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_category bigint;
  v_name text;
  v_id bigint;
BEGIN
  PERFORM expense_actor_role(p_actor);
  IF p_sheet_row IS NULL OR p_sheet_row <= 0 THEN
    RAISE EXCEPTION 'a sheet row number is required' USING ERRCODE = '55000';
  END IF;
  v_name := btrim(coalesce(p_category_name, ''));
  SELECT id INTO v_category FROM expense_categories WHERE name = v_name;
  IF v_category IS NULL THEN
    SELECT category_id INTO v_category
    FROM expense_category_aliases
    WHERE alias_name = v_name;
  END IF;
  IF v_category IS NULL THEN
    RAISE EXCEPTION 'unknown expense category %', v_name USING ERRCODE = '55000';
  END IF;

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    v_id := expense_insert(
      p_expense_date,
      v_category,
      p_amount,
      NULL,
      NULL,
      p_vendor_name,
      p_description,
      NULL,
      'sheet_import',
      'sheet_expenses:' || p_sheet_row::text,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      'submitted',
      p_actor,
      p_sheet_row,
      p_legacy_entry_id,
      NULL
    );
    PERFORM set_config('selection.expense_write', '', true);
    RETURN v_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('selection.expense_write', '', true);
    RAISE;
  END;
END;
$$;

COMMENT ON FUNCTION import_sheet_expense_row(integer, date, text, numeric, text, text, text, bigint) IS
  'One old Expenses-tab row, already read by the caller. Submitted, with no paid-from account. Does not open a file or create a second tax row.';

CREATE FUNCTION rename_expense_category(p_code text, p_name text, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old text;
  v_name text;
  v_id bigint;
BEGIN
  PERFORM expense_require_approver(p_actor, NULL);
  v_name := NULLIF(btrim(coalesce(p_name, '')), '');
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'a category needs a name' USING ERRCODE = '55000';
  END IF;
  SELECT id, name INTO v_id, v_old FROM expense_categories WHERE code = upper(btrim(coalesce(p_code, '')));
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'that category does not exist' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM expense_categories WHERE name = v_name AND id <> v_id) THEN
    RAISE EXCEPTION 'that category name is already used' USING ERRCODE = '55000';
  END IF;
  UPDATE expense_categories SET name = v_name WHERE id = v_id;
  INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, changed_by)
  VALUES (
    'expense_categories',
    v_id,
    'update',
    jsonb_build_object('name', v_old),
    jsonb_build_object('name', v_name, 'code', upper(btrim(p_code))),
    p_actor
  );
END;
$$;

COMMENT ON FUNCTION rename_expense_category(text, text, bigint) IS
  'Changes the display name. The code and the P&L group stay.';

CREATE FUNCTION add_expense_category(
  p_code text,
  p_name text,
  p_pnl_group expense_pnl_group,
  p_actor bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_code text;
  v_name text;
  v_id bigint;
  v_sort integer;
BEGIN
  PERFORM expense_require_approver(p_actor, NULL);
  v_code := upper(btrim(coalesce(p_code, '')));
  v_name := NULLIF(btrim(coalesce(p_name, '')), '');
  IF v_code !~ '^[A-Z][A-Z0-9_]*$' OR v_name IS NULL OR p_pnl_group IS NULL THEN
    RAISE EXCEPTION 'a category needs a code, a name, and a P&L group' USING ERRCODE = '55000';
  END IF;
  SELECT coalesce(max(sort_order), 0) + 1 INTO v_sort FROM expense_categories;
  INSERT INTO expense_categories (code, name, pnl_group, is_production, sort_order)
  VALUES (v_code, v_name, p_pnl_group, p_pnl_group = 'production_extra', v_sort)
  RETURNING id INTO v_id;
  INSERT INTO audit_log (table_name, row_id, action, new_values, changed_by)
  VALUES (
    'expense_categories',
    v_id,
    'insert',
    jsonb_build_object('code', v_code, 'name', v_name, 'pnl_group', p_pnl_group),
    p_actor
  );
  RETURN v_id;
END;
$$;

CREATE FUNCTION deactivate_expense_category(p_code text, p_actor bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_auto boolean;
BEGIN
  PERFORM expense_require_approver(p_actor, NULL);
  SELECT id, is_auto_only INTO v_id, v_auto
  FROM expense_categories
  WHERE code = upper(btrim(coalesce(p_code, ''))) AND is_active;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'that category does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_auto THEN
    RAISE EXCEPTION 'SadaPay tax stays active because Meta Ads creates it' USING ERRCODE = '55000';
  END IF;
  UPDATE expense_categories SET is_active = false WHERE id = v_id;
  INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
  VALUES ('expense_categories', v_id, 'update', jsonb_build_object('is_active', false), 'category retired', p_actor);
END;
$$;

-- Signed amount: a reversal counts as minus. Lot-linked production is not operating.
CREATE VIEW expenses_signed AS
SELECT
  e.*,
  CASE WHEN e.reverses_expense_id IS NULL THEN e.amount ELSE -e.amount END AS signed_amount,
  c.code AS category_code,
  c.name AS category_name,
  CASE
    WHEN c.is_production AND e.production_lot_id IS NOT NULL THEN 'production_lot_cost'
    ELSE c.pnl_group::text
  END AS pnl_group
FROM expenses AS e
JOIN expense_categories AS c ON c.id = e.category_id
WHERE e.status = 'approved';

COMMENT ON VIEW expenses_signed IS
  'Approved expenses only. Reversals are negative. A production category with a lot is production_lot_cost, not operating.';

CREATE VIEW expenses_monthly_by_category AS
SELECT
  date_trunc('month', expense_date)::date AS month,
  category_code,
  category_name,
  pnl_group,
  count(*) AS rows_count,
  sum(signed_amount) AS amount
FROM expenses_signed
GROUP BY 1, 2, 3, 4;

COMMENT ON VIEW expenses_monthly_by_category IS
  'Approved monthly totals by category name and P&L group, ready for the P&L.';

CREATE VIEW expenses_monthly_pnl AS
SELECT
  date_trunc('month', expense_date)::date AS month,
  sum(signed_amount) FILTER (WHERE pnl_group = 'advertising') AS advertising,
  sum(signed_amount) FILTER (WHERE pnl_group = 'ads_tax_charges') AS ads_tax_charges,
  sum(signed_amount) FILTER (WHERE pnl_group = 'courier_non_cod') AS courier_non_cod,
  sum(signed_amount) FILTER (WHERE pnl_group = 'staff') AS staff,
  sum(signed_amount) FILTER (WHERE pnl_group = 'premises_utilities') AS premises_utilities,
  sum(signed_amount) FILTER (WHERE pnl_group = 'packing_material') AS packing_material,
  sum(signed_amount) FILTER (WHERE pnl_group = 'transport') AS transport,
  sum(signed_amount) FILTER (WHERE pnl_group = 'office_misc') AS office_misc,
  sum(signed_amount) FILTER (WHERE pnl_group = 'software_subscriptions') AS software_subscriptions,
  sum(signed_amount) FILTER (WHERE pnl_group = 'production_extra') AS production_extra,
  sum(signed_amount) FILTER (WHERE pnl_group <> 'production_lot_cost') AS operating_expenses_total,
  sum(signed_amount) FILTER (WHERE pnl_group = 'production_lot_cost') AS production_lot_cost
FROM expenses_signed
GROUP BY 1;

COMMENT ON VIEW expenses_monthly_pnl IS
  'Approved monthly P&L groups. operating_expenses_total excludes lot-linked production cost.';

CREATE VIEW meta_ads_with_tax AS
SELECT
  m.id AS meta_expense_id,
  m.expense_date,
  m.amount AS meta_spend,
  t.id AS tax_expense_id,
  t.amount AS sadapay_tax,
  m.amount + coalesce(t.amount, 0) AS ads_total_with_tax
FROM expenses AS m
JOIN expense_categories AS c ON c.id = m.category_id AND c.code = 'META_ADS'
LEFT JOIN expenses AS t
  ON t.parent_expense_id = m.id AND t.source = 'auto_tax' AND t.status = 'approved'
WHERE m.status = 'approved';

COMMENT ON VIEW meta_ads_with_tax IS
  'Approved Meta Ads rows and the approved SadaPay tax linked to them.';

CREATE VIEW expenses_pending_approval AS
SELECT
  e.id,
  e.expense_no,
  e.expense_date,
  c.name AS category,
  e.amount,
  e.source,
  e.entered_by,
  e.submitted_by,
  e.submitted_at,
  (now()::date - e.submitted_at::date) AS days_waiting
FROM expenses AS e
JOIN expense_categories AS c ON c.id = e.category_id
WHERE e.status = 'submitted';

CREATE VIEW expenses_drafts_pending AS
SELECT
  e.id,
  e.expense_no,
  e.expense_date,
  c.name AS category,
  e.amount,
  e.source,
  e.recurring_period
FROM expenses AS e
JOIN expense_categories AS c ON c.id = e.category_id
WHERE e.status = 'draft';

CREATE VIEW expenses_possible_duplicates AS
SELECT
  e.expense_date,
  e.category_id,
  e.amount,
  lower(coalesce(e.vendor_name, '')) AS vendor,
  count(*) AS rows_count,
  array_agg(e.expense_no ORDER BY e.id) AS expense_nos
FROM expenses AS e
WHERE e.status IN ('submitted', 'approved')
  AND e.reverses_expense_id IS NULL
GROUP BY e.expense_date, e.category_id, e.amount, lower(coalesce(e.vendor_name, ''))
HAVING count(*) > 1;

COMMENT ON VIEW expenses_possible_duplicates IS
  'Same date, category, amount, and vendor on more than one live expense. Not blocked: two real bills can match. Shown before approval.';

CREATE VIEW expenses_production_extra_no_lot AS
SELECT
  e.id,
  e.expense_no,
  e.expense_date,
  c.name AS category,
  e.signed_amount,
  e.vendor_name
FROM expenses_signed AS e
JOIN expense_categories AS c ON c.id = e.category_id
WHERE c.is_production
  AND e.production_lot_id IS NULL;

COMMENT ON VIEW expenses_production_extra_no_lot IS
  'Approved production-category expenses with no lot. They are operating production extra until a lot is linked.';

-- Bank receipts now name a money account. Existing 8-argument calls are replaced.
DROP FUNCTION link_settlement_bank_receipt(bigint, text, date, numeric, text, text, numeric, bigint);

CREATE FUNCTION link_settlement_bank_receipt(
  p_settlement_id bigint,
  p_bank_name text,
  p_received_date date,
  p_amount numeric,
  p_bank_reference text,
  p_description text,
  p_amount_applied numeric,
  p_actor bigint,
  p_money_account_id bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_receipt bigint;
  v_applied numeric(12, 2);
  v_ref text;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor AND is_active) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;
  IF p_money_account_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM money_accounts WHERE id = p_money_account_id AND is_active
  ) THEN
    RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM courier_settlements WHERE id = p_settlement_id AND status <> 'voided') THEN
    RAISE EXCEPTION 'statement % does not exist', p_settlement_id USING ERRCODE = '55000';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount_applied IS NULL OR p_amount_applied <= 0 THEN
    RAISE EXCEPTION 'the bank amount has to be above zero' USING ERRCODE = '55000';
  END IF;
  IF p_amount_applied > p_amount THEN
    RAISE EXCEPTION 'the applied amount cannot be more than the bank receipt' USING ERRCODE = '55000';
  END IF;

  v_ref := NULLIF(btrim(coalesce(p_bank_reference, '')), '');

  INSERT INTO bank_receipts (
    money_account_id, bank_name, received_date, amount, bank_reference, description, status, created_by
  ) VALUES (
    p_money_account_id,
    NULLIF(btrim(coalesce(p_bank_name, '')), ''),
    p_received_date,
    p_amount,
    v_ref,
    NULLIF(btrim(coalesce(p_description, '')), ''),
    'unlinked',
    p_actor
  )
  RETURNING id INTO v_receipt;

  INSERT INTO settlement_bank_links (
    settlement_id, bank_receipt_id, amount_applied, linked_by
  ) VALUES (
    p_settlement_id, v_receipt, p_amount_applied, p_actor
  );

  SELECT coalesce(sum(amount_applied), 0)
    INTO v_applied
  FROM settlement_bank_links
  WHERE bank_receipt_id = v_receipt;

  IF v_applied > p_amount THEN
    RAISE EXCEPTION 'applied amounts are more than the bank receipt' USING ERRCODE = '55000';
  END IF;

  PERFORM refresh_settlement_bank_match(p_settlement_id, p_actor);
  RETURN v_receipt;
END;
$$;

COMMENT ON FUNCTION link_settlement_bank_receipt(bigint, text, date, numeric, text, text, numeric, bigint, bigint) IS
  'Records a receipt in a money account and applies it to one statement. The bank mark is stored only when the applied sum equals the printed net plus adjustments.';

-- Real courier accounts from the owner, 10 Dec 2026. Not example data.
UPDATE couriers
SET notes = 'COD account 203628, Multan pickup MX01, and non-COD account 7001.'
WHERE code = 'leopards';

UPDATE couriers
SET notes = 'Used sometimes. 14 or 15 digits. Account 002272, given 10 Dec 2026.'
WHERE code = 'trax';

UPDATE courier_accounts AS a
SET notes = 'COD account on the Leopards loadsheet. Non-COD is account 7001.'
FROM couriers AS c
WHERE c.id = a.courier_id
  AND c.code = 'leopards'
  AND a.account_no = '203628';

INSERT INTO courier_accounts (
  courier_id, account_no, account_name, account_type, notes
)
SELECT c.id, v.account_no, v.account_name, v.account_type::courier_account_type, v.notes
FROM (
  VALUES
    (
      'leopards',
      '7001',
      'Leopards non-COD',
      'non_cod',
      'Non-COD account number 7001, given by the owner on 10 Dec 2026. The COD account 203628 is unchanged.'
    ),
    (
      'trax',
      '002272',
      'Trax',
      'cod',
      'Account number 002272, given by the owner on 10 Dec 2026.'
    )
) AS v(code, account_no, account_name, account_type, notes)
JOIN couriers AS c ON c.code = v.code;
