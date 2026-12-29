-- Import blockers chunk 2: party opening balances from the wholesale OPENING
-- rows, and a paid-from account on a sheet expense when the export has one.
-- Plain Postgres. No extensions.
--
-- Opening balances stay locked on the bill screens. The history importer is
-- the one path that may set a zero opening from an OPENING row. A later change
-- is still set_party_opening, owner only.
--
-- import_sheet_expense_row still does not invent a SadaPay tax row. The extra
-- paid-from argument is optional so a blank Payment Method stays blank.
-- A SadaPay tax row already on the old sheet is stored as sheet_import. It is
-- not created from the Meta line.

CREATE OR REPLACE FUNCTION expense_insert(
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
  IF v_auto AND p_source IS DISTINCT FROM 'auto_tax' AND p_source IS DISTINCT FROM 'sheet_import' THEN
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

CREATE FUNCTION import_party_opening(
  p_party_id bigint,
  p_balance numeric,
  p_opening_date date,
  p_actor bigint
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_balance numeric(12, 2) := round(coalesce(p_balance, 0), 2);
  v_old jsonb;
  v_current numeric(12, 2);
  v_date date;
BEGIN
  PERFORM party_require(p_actor, 'entry');
  IF v_balance <> 0 AND p_opening_date IS NULL THEN
    RAISE EXCEPTION 'an opening balance needs a date' USING ERRCODE = '55000';
  END IF;
  IF p_opening_date IS NOT NULL
     AND p_opening_date > (now() AT TIME ZONE 'Asia/Karachi')::date
  THEN
    RAISE EXCEPTION 'the opening date cannot be in the future' USING ERRCODE = '55000';
  END IF;
  SELECT opening_balance, opening_date INTO v_current, v_date
  FROM parties
  WHERE id = p_party_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that party does not exist' USING ERRCODE = '55000';
  END IF;
  IF v_current = v_balance AND v_date IS NOT DISTINCT FROM p_opening_date THEN
    RETURN;
  END IF;
  IF v_current <> 0 THEN
    RAISE EXCEPTION 'this party already has an opening balance' USING ERRCODE = '55000';
  END IF;
  v_old := party_snapshot(p_party_id);
  PERFORM set_config('selection.party_opening', '1', true);
  UPDATE parties SET
    opening_balance = v_balance,
    opening_date = p_opening_date
  WHERE id = p_party_id;
  PERFORM party_audit(
    'parties',
    p_party_id,
    'update',
    v_old,
    party_snapshot(p_party_id),
    'history import of the wholesale OPENING row',
    p_actor
  );
END;
$$;

COMMENT ON FUNCTION import_party_opening(bigint, numeric, date, bigint) IS
  'Sets a party opening from a wholesale OPENING row. Only while the stored opening is still zero. A later change is set_party_opening.';

DROP FUNCTION import_sheet_expense_row(integer, date, text, numeric, text, text, text, bigint);

CREATE FUNCTION import_sheet_expense_row(
  p_sheet_row integer,
  p_expense_date date,
  p_category_name text,
  p_amount numeric,
  p_vendor_name text,
  p_description text,
  p_legacy_entry_id text,
  p_actor bigint,
  p_paid_from_code text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_category bigint;
  v_name text;
  v_id bigint;
  v_account bigint;
  v_paid text;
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
  v_paid := NULLIF(btrim(coalesce(p_paid_from_code, '')), '');
  IF v_paid IS NOT NULL THEN
    v_account := expense_money_account(v_paid);
    IF v_account IS NULL THEN
      RAISE EXCEPTION 'pick an active money account' USING ERRCODE = '55000';
    END IF;
  END IF;

  PERFORM set_config('selection.expense_write', '1', true);
  BEGIN
    v_id := expense_insert(
      p_expense_date,
      v_category,
      p_amount,
      v_account,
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

COMMENT ON FUNCTION import_sheet_expense_row(integer, date, text, numeric, text, text, text, bigint, text) IS
  'One old Expenses-tab row, already read by the caller. Submitted. Paid-from stays empty when the sheet is blank. Does not open a file or create a second tax row.';
