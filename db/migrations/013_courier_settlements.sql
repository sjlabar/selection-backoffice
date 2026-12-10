-- Courier payment reconciliation (07), Phase 2 step 1.
-- Plain Postgres. No extensions. The importer reads a local CSV or XLSX file.
-- It does not connect to a courier portal.
--
-- One statement per courier account and payment ref. One COD-paid line per
-- courier + CN. A CN may still appear as a charge, a return charge, or an
-- adjustment on another statement. Unmatched CNs, COD differences, and a
-- second COD payment go to review lists. Nothing is deleted to hide them.
--
-- Remitted is set only when a matched COD line with no COD difference is on a
-- statement marked received (issued = received). Bank matched is a separate
-- mark, and the bank amount must equal the printed net plus recorded
-- statement adjustments exactly.
--
-- Not in this migration, on purpose:
--   money_accounts (expenses, item 8). bank_receipts.money_account_id waits
--   for that table and has no foreign key yet.
--   courier_charge_rules. estimated_charge stays empty, so the charge view
--   has no rows until rates exist.
--   Filling return_receipts.settlement_line_id. The foreign key is added.
--   The receipt itself still cannot be edited.
-- Trax has no account number in the Phase 0 notes, so no Trax account is seeded.

CREATE TYPE settlement_status AS ENUM (
  'imported',
  'reconciled',
  'received',
  'bank_matched',
  'voided'
);

CREATE TYPE settlement_line_type AS ENUM (
  'cod_payment',
  'charge_only',
  'return_charge',
  'adjustment'
);

CREATE TYPE settlement_match_status AS ENUM (
  'matched',
  'unmatched',
  'ambiguous',
  'ignored'
);

CREATE TYPE settlement_component AS ENUM (
  'cod_collected',
  'delivery_charge',
  'fuel_surcharge',
  'gst',
  'wht_income_tax',
  'wht_sales_tax',
  'cod_fee',
  'return_charge',
  'insurance',
  'ibft_fee',
  'other_adjustment'
);

CREATE TYPE settlement_file_kind AS ENUM (
  'statement_summary',
  'statement_detail',
  'invoice_report',
  'payments_list',
  'other'
);

CREATE TYPE bank_match_status AS ENUM (
  'unlinked',
  'matched',
  'difference',
  'ignored'
);

-- Same rules as normalize_cn, then a trailing ".0" from a spreadsheet number
-- is removed so 564152690000061.0 matches the stored CN.
CREATE FUNCTION normalize_settlement_cn(raw text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT NULLIF(regexp_replace(normalize_cn(raw), '\.0$', ''), '');
$$;

COMMENT ON FUNCTION normalize_settlement_cn(text) IS
  'CN for a courier statement: normalize_cn, then one trailing .0 removed.';

CREATE TABLE courier_settlements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  courier_id bigint NOT NULL REFERENCES couriers (id),
  courier_account_id bigint NOT NULL REFERENCES courier_accounts (id),
  statement_ref text NOT NULL,
  courier_invoice_no text,
  statement_date date,
  period_from date,
  period_to date,
  courier_status_raw text,

  gross_cod_collected numeric(12, 2) NOT NULL DEFAULT 0,
  total_charges numeric(12, 2) NOT NULL DEFAULT 0,
  total_taxes numeric(12, 2) NOT NULL DEFAULT 0,
  total_adjustments numeric(12, 2) NOT NULL DEFAULT 0,
  net_payable numeric(12, 2) NOT NULL DEFAULT 0,

  status settlement_status NOT NULL DEFAULT 'imported',
  received_confirmed_at timestamptz,
  received_confirmed_by bigint REFERENCES users (id),
  bank_matched_at timestamptz,
  bank_matched_by bigint REFERENCES users (id),

  notes text,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT courier_settlements_ref_key UNIQUE (courier_account_id, statement_ref),
  CONSTRAINT courier_settlements_ref_not_blank CHECK (btrim(statement_ref) <> ''),
  CONSTRAINT courier_settlements_received_status CHECK (
    status NOT IN ('received', 'bank_matched') OR received_confirmed_at IS NOT NULL
  ),
  CONSTRAINT courier_settlements_bank_status CHECK (
    status <> 'bank_matched' OR bank_matched_at IS NOT NULL
  )
);

CREATE INDEX courier_settlements_courier_idx ON courier_settlements (courier_id, statement_date DESC);

CREATE TRIGGER courier_settlements_set_updated_at
  BEFORE UPDATE ON courier_settlements
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER courier_settlements_reject_delete
  BEFORE DELETE ON courier_settlements
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE courier_settlements IS
  'One courier payment, cheque, CPR, or weekly ledger. The same ref cannot be entered twice for one account.';
COMMENT ON COLUMN courier_settlements.net_payable IS
  'Net printed by the courier, before statement adjustments that are outside that net (for example the M&P IBFT fee).';
COMMENT ON COLUMN courier_settlements.received_confirmed_at IS
  'Set when the statement is marked received. Issued by the courier counts as received (07 D1).';
COMMENT ON COLUMN courier_settlements.bank_matched_at IS
  'Set when linked bank receipts equal the printed net plus recorded adjustments, exactly (07 D3).';

CREATE TABLE settlement_import_files (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  settlement_id bigint REFERENCES courier_settlements (id),
  courier_account_id bigint NOT NULL REFERENCES courier_accounts (id),
  file_kind settlement_file_kind NOT NULL,
  file_name text NOT NULL,
  file_sha256 text NOT NULL,
  source_key text NOT NULL,
  row_count integer,
  imported_by bigint REFERENCES users (id),
  imported_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT settlement_import_files_hash_key UNIQUE (file_sha256),
  CONSTRAINT settlement_import_files_source_key UNIQUE (source_key),
  CONSTRAINT settlement_import_files_sha CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT settlement_import_files_source_not_blank CHECK (btrim(source_key) <> ''),
  CONSTRAINT settlement_import_files_name_not_blank CHECK (btrim(file_name) <> ''),
  CONSTRAINT settlement_import_files_rows CHECK (row_count IS NULL OR row_count >= 0)
);

CREATE TRIGGER settlement_import_files_reject_delete
  BEFORE DELETE ON settlement_import_files
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE settlement_import_files IS
  'File hash blocks the same bytes twice. source_key blocks another export of the same statement and file kind.';
COMMENT ON COLUMN settlement_import_files.source_key IS
  '<account no>:<statement ref>:<file kind>. A replaced file keeps its hash and gets a rewritten key.';

CREATE TABLE settlement_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  settlement_id bigint NOT NULL REFERENCES courier_settlements (id),
  import_file_id bigint REFERENCES settlement_import_files (id),
  line_no integer,

  courier_id bigint NOT NULL REFERENCES couriers (id),
  cn_raw text NOT NULL,
  cn_norm text NOT NULL,
  order_ref_raw text,

  line_type settlement_line_type NOT NULL,
  courier_status_raw text,

  cod_collected numeric(12, 2) NOT NULL DEFAULT 0,
  delivery_charge numeric(12, 2) NOT NULL DEFAULT 0,
  fuel_surcharge numeric(12, 2) NOT NULL DEFAULT 0,
  gst numeric(12, 2) NOT NULL DEFAULT 0,
  wht_income_tax numeric(12, 2) NOT NULL DEFAULT 0,
  wht_sales_tax numeric(12, 2) NOT NULL DEFAULT 0,
  cod_fee numeric(12, 2) NOT NULL DEFAULT 0,
  return_charge numeric(12, 2) NOT NULL DEFAULT 0,
  other_adjustment numeric(12, 2) NOT NULL DEFAULT 0,
  net_amount numeric(12, 2),

  shipment_id bigint REFERENCES shipments (id),
  match_status settlement_match_status NOT NULL DEFAULT 'unmatched',
  matched_by bigint REFERENCES users (id),
  matched_at timestamptz,

  expected_cod numeric(12, 2),
  estimated_charge numeric(12, 2),

  is_void boolean NOT NULL DEFAULT false,
  source_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT settlement_lines_source_key UNIQUE (settlement_id, source_key),
  CONSTRAINT settlement_lines_cn_not_blank CHECK (btrim(cn_raw) <> '' AND btrim(cn_norm) <> ''),
  CONSTRAINT settlement_lines_source_not_blank CHECK (btrim(source_key) <> ''),
  CONSTRAINT settlement_lines_line_no CHECK (line_no IS NULL OR line_no > 0),
  CONSTRAINT settlement_lines_amounts_nonneg CHECK (
    cod_collected >= 0 AND delivery_charge >= 0 AND fuel_surcharge >= 0 AND gst >= 0
    AND wht_income_tax >= 0 AND wht_sales_tax >= 0 AND cod_fee >= 0 AND return_charge >= 0
  ),
  CONSTRAINT settlement_lines_cod_type CHECK (line_type = 'cod_payment' OR cod_collected = 0),
  CONSTRAINT settlement_lines_match_link CHECK (match_status <> 'matched' OR shipment_id IS NOT NULL)
);

-- One CN cannot be marked COD-paid twice. Charge-only and return lines are not covered.
CREATE UNIQUE INDEX settlement_lines_one_cod_paid_per_shipment
  ON settlement_lines (shipment_id)
  WHERE shipment_id IS NOT NULL
    AND line_type = 'cod_payment'
    AND cod_collected > 0
    AND NOT is_void;

CREATE UNIQUE INDEX settlement_lines_one_cod_paid_per_cn
  ON settlement_lines (courier_id, cn_norm)
  WHERE line_type = 'cod_payment'
    AND cod_collected > 0
    AND NOT is_void;

CREATE INDEX settlement_lines_cn_idx ON settlement_lines (courier_id, cn_norm);
CREATE INDEX settlement_lines_shipment_idx ON settlement_lines (shipment_id);
CREATE INDEX settlement_lines_match_idx ON settlement_lines (match_status) WHERE NOT is_void;

CREATE TRIGGER settlement_lines_reject_delete
  BEFORE DELETE ON settlement_lines
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE settlement_lines IS
  'One CN row on a statement. A re-import voids the old row and keeps it. COD collected above zero is a cod_payment, and only one live row of that kind is allowed per courier and CN.';
COMMENT ON COLUMN settlement_lines.source_key IS
  '<statement ref>:<cn_norm>:<line type>:<section>. A voided row gets :voided:<id> appended so the key can be used again.';
COMMENT ON COLUMN settlement_lines.estimated_charge IS
  'From courier_charge_rules when those rates exist. Empty in this step.';

CREATE TABLE settlement_adjustments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  settlement_id bigint NOT NULL REFERENCES courier_settlements (id),
  component settlement_component NOT NULL,
  amount numeric(12, 2) NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX settlement_adjustments_stmt_idx ON settlement_adjustments (settlement_id);

CREATE TRIGGER settlement_adjustments_reject_delete
  BEFORE DELETE ON settlement_adjustments
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE settlement_adjustments IS
  'Statement-level amounts that are not already inside the printed net. A deduction is negative. The M&P IBFT fee is -100.';

CREATE TABLE settlement_unmatched_queue (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  settlement_line_id bigint NOT NULL REFERENCES settlement_lines (id),
  courier_id bigint NOT NULL REFERENCES couriers (id),
  cn_norm text NOT NULL,
  order_ref_raw text,
  reason text NOT NULL DEFAULT 'no_shipment_for_cn',
  status settlement_match_status NOT NULL DEFAULT 'unmatched',
  linked_shipment_id bigint REFERENCES shipments (id),
  resolved_by bigint REFERENCES users (id),
  resolved_at timestamptz,
  resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT settlement_unmatched_line_key UNIQUE (settlement_line_id),
  CONSTRAINT settlement_unmatched_reason CHECK (
    reason IN ('no_shipment_for_cn', 'cn_pending_prepaid', 'reverse_pickup', 'old_manual_order', 'ambiguous_cn')
  ),
  CONSTRAINT settlement_unmatched_cn_not_blank CHECK (btrim(cn_norm) <> ''),
  CONSTRAINT settlement_unmatched_linked CHECK (status <> 'matched' OR linked_shipment_id IS NOT NULL)
);

CREATE INDEX settlement_unmatched_open_idx
  ON settlement_unmatched_queue (courier_id, cn_norm)
  WHERE status = 'unmatched';

CREATE TRIGGER settlement_unmatched_queue_reject_delete
  BEFORE DELETE ON settlement_unmatched_queue
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE settlement_unmatched_queue IS
  'Statement lines whose CN matched no shipment, or matched more than one. They stay here until a person links them.';

CREATE TABLE bank_receipts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  money_account_id bigint,
  bank_name text,
  received_date date NOT NULL,
  amount numeric(12, 2) NOT NULL,
  bank_reference text,
  description text,
  status bank_match_status NOT NULL DEFAULT 'unlinked',
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT bank_receipts_amount_pos CHECK (amount > 0),
  CONSTRAINT bank_receipts_ref_not_blank CHECK (bank_reference IS NULL OR btrim(bank_reference) <> '')
);

CREATE UNIQUE INDEX bank_receipts_ref_key
  ON bank_receipts (bank_name, bank_reference)
  WHERE bank_reference IS NOT NULL;

CREATE TRIGGER bank_receipts_reject_delete
  BEFORE DELETE ON bank_receipts
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE bank_receipts IS
  'Money that arrived in the bank. money_account_id has no foreign key until money accounts exist (expenses).';
COMMENT ON COLUMN bank_receipts.money_account_id IS
  'Reserved for money_accounts. Not referenced yet.';

CREATE TABLE settlement_bank_links (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  settlement_id bigint NOT NULL REFERENCES courier_settlements (id),
  bank_receipt_id bigint NOT NULL REFERENCES bank_receipts (id),
  amount_applied numeric(12, 2) NOT NULL,
  linked_by bigint REFERENCES users (id),
  linked_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT settlement_bank_links_pair_key UNIQUE (settlement_id, bank_receipt_id),
  CONSTRAINT settlement_bank_links_amount_pos CHECK (amount_applied > 0)
);

CREATE INDEX settlement_bank_links_receipt_idx ON settlement_bank_links (bank_receipt_id);

CREATE TRIGGER settlement_bank_links_reject_delete
  BEFORE DELETE ON settlement_bank_links
  FOR EACH ROW
  EXECUTE FUNCTION reject_kept_row_delete();

COMMENT ON TABLE settlement_bank_links IS
  'How much of a bank receipt is applied to a statement. Zero tolerance: the applied sum must equal the printed net plus adjustments.';

-- Line-level COD check. PKR 1 is allowed. Bank matching stays exact and is a different check.
CREATE VIEW settlement_cod_mismatch AS
SELECT
  l.id AS settlement_line_id,
  st.statement_ref,
  c.name AS courier,
  l.cn_norm,
  l.expected_cod,
  l.cod_collected,
  l.cod_collected - l.expected_cod AS cod_difference
FROM settlement_lines AS l
JOIN courier_settlements AS st ON st.id = l.settlement_id
JOIN couriers AS c ON c.id = l.courier_id
WHERE l.line_type = 'cod_payment'
  AND NOT l.is_void
  AND l.shipment_id IS NOT NULL
  AND l.expected_cod IS NOT NULL
  AND abs(l.cod_collected - l.expected_cod) > 1;

COMMENT ON VIEW settlement_cod_mismatch IS
  'Matched COD lines whose collected amount differs from the shipment COD by more than PKR 1. These do not become Remitted on their own.';

CREATE VIEW settlement_charge_vs_estimate AS
SELECT
  l.id AS settlement_line_id,
  st.statement_ref,
  c.name AS courier,
  l.cn_norm,
  l.line_type,
  l.delivery_charge + l.fuel_surcharge + l.gst + l.return_charge AS charged_total,
  l.estimated_charge,
  (l.delivery_charge + l.fuel_surcharge + l.gst + l.return_charge) - l.estimated_charge AS charge_difference
FROM settlement_lines AS l
JOIN courier_settlements AS st ON st.id = l.settlement_id
JOIN couriers AS c ON c.id = l.courier_id
WHERE NOT l.is_void
  AND l.estimated_charge IS NOT NULL
  AND abs((l.delivery_charge + l.fuel_surcharge + l.gst + l.return_charge) - l.estimated_charge) > 1;

COMMENT ON VIEW settlement_charge_vs_estimate IS
  'Charged delivery, fuel, GST, and return versus the estimate. Empty until estimated_charge is filled.';

CREATE VIEW settlements_delivered_not_paid AS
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
LEFT JOIN couriers AS c ON c.id = s.courier_id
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

COMMENT ON VIEW settlements_delivered_not_paid IS
  'Delivered COD parcels with no live COD-paid line. Late after app_settings.delivered_not_paid_late_days (10). Aging uses the delivery date, or the order date when delivery has none.';

CREATE VIEW settlements_paid_not_delivered AS
SELECT
  l.id AS settlement_line_id,
  st.statement_ref,
  c.name AS courier,
  l.cn_norm,
  l.cod_collected,
  s.status AS shipment_status,
  array_agg(DISTINCT o.status) AS order_statuses
FROM settlement_lines AS l
JOIN courier_settlements AS st ON st.id = l.settlement_id
JOIN couriers AS c ON c.id = l.courier_id
JOIN shipments AS s ON s.id = l.shipment_id
LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
LEFT JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
WHERE l.line_type = 'cod_payment'
  AND l.cod_collected > 0
  AND NOT l.is_void
  AND s.status NOT IN ('delivered', 'returned')
GROUP BY l.id, st.statement_ref, c.name, s.status;

COMMENT ON VIEW settlements_paid_not_delivered IS
  'COD was paid by the courier and the parcel is not delivered and not returned.';

CREATE VIEW settlement_statement_balance AS
SELECT
  st.id AS settlement_id,
  st.statement_ref,
  st.net_payable,
  COALESCE(SUM(
    l.cod_collected - l.delivery_charge - l.fuel_surcharge - l.gst
    - l.wht_income_tax - l.wht_sales_tax - l.cod_fee - l.return_charge
    + l.other_adjustment
  ) FILTER (WHERE NOT l.is_void), 0)
  + COALESCE((
    SELECT SUM(a.amount)
    FROM settlement_adjustments AS a
    WHERE a.settlement_id = st.id
  ), 0) AS computed_net
FROM courier_settlements AS st
LEFT JOIN settlement_lines AS l ON l.settlement_id = st.id
GROUP BY st.id;

COMMENT ON VIEW settlement_statement_balance IS
  'Printed net versus the sum of live line nets plus statement adjustments. An adjustment stored outside the printed net (M&P IBFT) shows here as a difference on purpose.';

CREATE VIEW settlement_bank_difference AS
SELECT
  st.id AS settlement_id,
  st.statement_ref,
  st.net_payable,
  st.net_payable + COALESCE((
    SELECT SUM(a.amount)
    FROM settlement_adjustments AS a
    WHERE a.settlement_id = st.id
  ), 0) AS expected_bank_amount,
  COALESCE(SUM(bl.amount_applied), 0) AS bank_received,
  COALESCE(SUM(bl.amount_applied), 0)
    - (
      st.net_payable + COALESCE((
        SELECT SUM(a.amount)
        FROM settlement_adjustments AS a
        WHERE a.settlement_id = st.id
      ), 0)
    ) AS bank_difference,
  CASE
    WHEN COUNT(bl.id) = 0 THEN 'not_linked'
    WHEN COALESCE(SUM(bl.amount_applied), 0)
      = st.net_payable + COALESCE((
        SELECT SUM(a.amount)
        FROM settlement_adjustments AS a
        WHERE a.settlement_id = st.id
      ), 0) THEN 'bank_matched'
    ELSE 'bank_difference_flagged'
  END AS bank_check
FROM courier_settlements AS st
LEFT JOIN settlement_bank_links AS bl ON bl.settlement_id = st.id
GROUP BY st.id;

COMMENT ON VIEW settlement_bank_difference IS
  'Zero tolerance. Expected bank amount is the printed net plus recorded adjustments. Any other difference is bank_difference_flagged.';

CREATE VIEW order_payment_bank_state AS
SELECT
  o.id AS order_id,
  o.order_no,
  o.payment_status,
  st.id AS settlement_id,
  st.statement_ref,
  st.bank_matched_at,
  CASE
    WHEN o.payment_status = 'remitted' AND st.bank_matched_at IS NOT NULL THEN 'Remitted, bank matched'
    WHEN o.payment_status = 'remitted' THEN 'Remitted, bank not matched'
    ELSE o.payment_status::text
  END AS payment_display
FROM orders AS o
LEFT JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
LEFT JOIN settlement_lines AS l
  ON l.shipment_id = so.shipment_id
 AND l.line_type = 'cod_payment'
 AND l.cod_collected > 0
 AND NOT l.is_void
LEFT JOIN courier_settlements AS st
  ON st.id = l.settlement_id
 AND st.status <> 'voided'
WHERE o.deleted_at IS NULL;

COMMENT ON VIEW order_payment_bank_state IS
  'Payment status plus the separate bank mark. Remitted does not change when the bank is matched.';

CREATE VIEW orders_remitted_bank_not_matched AS
SELECT *
FROM order_payment_bank_state
WHERE payment_status = 'remitted'
  AND bank_matched_at IS NULL;

COMMENT ON VIEW orders_remitted_bank_not_matched IS
  'Remitted orders whose COD statement has no bank matched mark yet, including history rows with no statement.';

-- Accounts named on the payment files. Trax is not here: the Phase 0 notes
-- do not give a Trax account number.
INSERT INTO courier_accounts (
  courier_id, account_no, account_name, account_type, notes
)
SELECT c.id, v.account_no, v.account_name, 'cod'::courier_account_type, v.notes
FROM (
  VALUES
    (
      'tcs',
      'MGEC11416',
      NULL::text,
      'TCS account on the weekly billing ledger.'
    ),
    (
      'postex',
      'ASAHUB',
      'ASA HUB',
      'PostEx account named ASA HUB on the CPR exports.'
    )
) AS v(code, account_no, account_name, notes)
JOIN couriers AS c ON c.code = v.code;

INSERT INTO users (email, display_name, role_id, kind, notes)
SELECT
  'accountant.placeholder@selection.pk',
  'Accountant placeholder',
  id,
  'person',
  'Placeholder acting user until sign-in exists. Not a real person.'
FROM roles
WHERE code = 'accountant';

-- Hook from the returns step. Editing a receipt is still rejected, so this
-- column stays empty until voiding a receipt exists.
ALTER TABLE return_receipts
  ADD CONSTRAINT return_receipts_settlement_line_fk
  FOREIGN KEY (settlement_line_id) REFERENCES settlement_lines (id);

COMMENT ON COLUMN return_receipts.settlement_line_id IS
  'Courier return-charge line, when a later step can write it. The receipt row is still not edited.';

-- Stores the bank mark when the zero-tolerance check holds and the statement
-- is already received. Clears it when a later link breaks the check.
CREATE FUNCTION refresh_settlement_bank_match(p_settlement_id bigint, p_actor bigint)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_check text;
  v_received timestamptz;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor AND is_active) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;

  SELECT received_confirmed_at
    INTO v_received
  FROM courier_settlements
  WHERE id = p_settlement_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'statement % does not exist', p_settlement_id USING ERRCODE = '55000';
  END IF;

  SELECT bank_check
    INTO v_check
  FROM settlement_bank_difference
  WHERE settlement_id = p_settlement_id;

  IF v_check = 'bank_matched' THEN
    UPDATE bank_receipts AS br
    SET status = 'matched'
    FROM settlement_bank_links AS bl
    WHERE bl.bank_receipt_id = br.id
      AND bl.settlement_id = p_settlement_id
      AND br.status IS DISTINCT FROM 'ignored';

    IF v_received IS NOT NULL THEN
      UPDATE courier_settlements
      SET bank_matched_at = coalesce(bank_matched_at, now()),
          bank_matched_by = coalesce(bank_matched_by, p_actor),
          status = 'bank_matched'
      WHERE id = p_settlement_id;
    END IF;
  ELSIF v_check = 'bank_difference_flagged' THEN
    UPDATE bank_receipts AS br
    SET status = 'difference'
    FROM settlement_bank_links AS bl
    WHERE bl.bank_receipt_id = br.id
      AND bl.settlement_id = p_settlement_id
      AND br.status IS DISTINCT FROM 'ignored';

    UPDATE courier_settlements
    SET bank_matched_at = NULL,
        bank_matched_by = NULL,
        status = CASE WHEN status = 'bank_matched' THEN 'received'::settlement_status ELSE status END
    WHERE id = p_settlement_id;
  ELSE
    UPDATE courier_settlements
    SET bank_matched_at = NULL,
        bank_matched_by = NULL,
        status = CASE WHEN status = 'bank_matched' THEN 'received'::settlement_status ELSE status END
    WHERE id = p_settlement_id;
  END IF;
END;
$$;

COMMENT ON FUNCTION refresh_settlement_bank_match(bigint, bigint) IS
  'Sets or clears the bank matched mark. The amounts must match exactly, and the statement must already be received before the mark is stored.';

-- COD lines whose collected amount differs by more than PKR 1 stay pending.
-- Prepaid orders are left as paid. Every active order on the shipment moves together.
CREATE FUNCTION mark_settlement_received(p_settlement_id bigint, p_actor bigint)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status settlement_status;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_actor AND is_active) THEN
    RAISE EXCEPTION 'an acting user is required' USING ERRCODE = '55000';
  END IF;

  SELECT status
    INTO v_status
  FROM courier_settlements
  WHERE id = p_settlement_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'statement % does not exist', p_settlement_id USING ERRCODE = '55000';
  END IF;
  IF v_status = 'voided' THEN
    RAISE EXCEPTION 'a voided statement cannot be marked received' USING ERRCODE = '55000';
  END IF;
  IF v_status IN ('received', 'bank_matched') THEN
    RAISE EXCEPTION 'this statement is already marked received' USING ERRCODE = '55000';
  END IF;

  UPDATE courier_settlements
  SET status = 'received',
      received_confirmed_at = now(),
      received_confirmed_by = p_actor
  WHERE id = p_settlement_id;

  UPDATE orders AS o
  SET payment_status = 'remitted'
  FROM shipment_orders AS so
  JOIN settlement_lines AS l ON l.shipment_id = so.shipment_id
  WHERE o.id = so.order_id
    AND so.is_active
    AND l.settlement_id = p_settlement_id
    AND l.line_type = 'cod_payment'
    AND l.cod_collected > 0
    AND NOT l.is_void
    AND l.match_status = 'matched'
    AND l.shipment_id IS NOT NULL
    AND o.payment_mode = 'cod'
    AND o.payment_status IS DISTINCT FROM 'remitted'
    AND o.deleted_at IS NULL
    AND NOT (
      l.expected_cod IS NOT NULL
      AND abs(l.cod_collected - l.expected_cod) > 1
    );

  PERFORM refresh_settlement_bank_match(p_settlement_id, p_actor);
END;
$$;

COMMENT ON FUNCTION mark_settlement_received(bigint, bigint) IS
  'Issued statement. Matched COD orders become Remitted. A COD difference above PKR 1 does not. Bank matched is applied only when the amounts already match exactly.';

CREATE FUNCTION link_settlement_bank_receipt(
  p_settlement_id bigint,
  p_bank_name text,
  p_received_date date,
  p_amount numeric,
  p_bank_reference text,
  p_description text,
  p_amount_applied numeric,
  p_actor bigint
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
    bank_name, received_date, amount, bank_reference, description, status, created_by
  ) VALUES (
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

COMMENT ON FUNCTION link_settlement_bank_receipt(bigint, text, date, numeric, text, text, numeric, bigint) IS
  'Records a bank receipt and applies it to one statement. The bank mark is stored only when the applied sum equals the printed net plus adjustments.';
