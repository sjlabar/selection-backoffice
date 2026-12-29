-- CreditCash Sales history rows can omit Payment Method. A cash sale still
-- needs payments that add up to the net, except a possible_duplicate history
-- bill whose source key starts with sheet_creditcash:. That bill is stored
-- with no payment row so a person can confirm the account later. Confirming
-- it as a separate sale still requires the payments to add up.

CREATE OR REPLACE FUNCTION save_party_bill(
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
  v_review party_bill_review_status;
  v_stored_key text;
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
    SELECT edit_version, review_status, source_key
      INTO v_version, v_review, v_stored_key
    FROM party_bills
    WHERE id = p_bill_id AND status = 'active';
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
  ELSE
    v_review := p_review_status;
    v_stored_key := v_key;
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
    IF NOT (
      p_bill_type = 'cash_sale'
      AND v_review = 'possible_duplicate'
      AND coalesce(v_stored_key, '') LIKE 'sheet_creditcash:%'
      AND v_paid = 0
    ) THEN
      RAISE EXCEPTION 'the payments have to add up to the net' USING ERRCODE = '55000';
    END IF;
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
  'Saves a wholesale bill. Credit limit is not a block. Stock posts the difference unless this is a history import. A CreditCash possible_duplicate may be stored with no payment. Edit is manager or owner.';

CREATE OR REPLACE FUNCTION confirm_party_bill_distinct(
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
  v_type party_bill_type;
  v_net numeric(12, 2);
  v_paid numeric(12, 2);
BEGIN
  PERFORM party_require(p_actor, 'manage');
  SELECT party_bill_snapshot(id), bill_type, net_amount
    INTO v_old, v_type, v_net
  FROM party_bills
  WHERE id = p_bill_id
    AND status = 'active'
    AND review_status = 'possible_duplicate';
  IF v_old IS NULL THEN
    RAISE EXCEPTION 'that bill is not waiting for duplicate review' USING ERRCODE = '55000';
  END IF;
  IF v_type = 'cash_sale' THEN
    SELECT coalesce(sum(amount), 0) INTO v_paid
    FROM party_bill_payments
    WHERE bill_id = p_bill_id;
    IF v_paid IS DISTINCT FROM v_net THEN
      RAISE EXCEPTION 'confirm the payment account before this cash sale can count' USING ERRCODE = '55000';
    END IF;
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
  'The flagged bill is a separate sale and starts counting. A cash sale still needs its payment. Stock is still not posted for a history bill.';
