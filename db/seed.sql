-- Example products, SKUs, orders, shipments, and stock movements. Not the stock sheet, not Shopify.
-- Every example row is marked with a note or raw_text starting "EXAMPLE:".
-- Codes use the 9000 range so they do not collide with real Selection.pk codes.
-- Re-running inserts nothing new (ON CONFLICT DO NOTHING, or NOT EXISTS). It does not overwrite.
-- Remove them with: pnpm db:purge-example

INSERT INTO products (
  product_code, design_code, product_type, name, status, is_legacy_code, notes
) VALUES
  (
    'SEL-9001A', 'SEL-9001', 'unstitched',
    'EXAMPLE single-colour suit', 'active', false,
    'EXAMPLE: not real Selection.pk data'
  ),
  (
    'SEL-9002B', 'SEL-9002', 'unstitched',
    'EXAMPLE two-colour suit', 'active', false,
    'EXAMPLE: not real Selection.pk data'
  ),
  (
    'S10-9001C', 'S10-9001', 'unstitched',
    'EXAMPLE legacy design', 'active', true,
    'EXAMPLE: not real Selection.pk data'
  ),
  (
    'SEL-9003D', 'SEL-9003', 'unstitched',
    'EXAMPLE discontinued suit', 'discontinued', false,
    'EXAMPLE: not real Selection.pk data'
  )
ON CONFLICT (product_code) DO NOTHING;

INSERT INTO skus (
  product_id, sku_code, colour_no, size_code, status, is_legacy_code, notes
)
SELECT
  p.id,
  v.sku_code,
  v.colour_no,
  NULL,
  v.status::sku_status,
  v.is_legacy_code,
  'EXAMPLE: not real Selection.pk data'
FROM (
  VALUES
    ('SEL-9001A', 'SEL-9001A', NULL::smallint, 'active', false),
    ('SEL-9002B', 'SEL-9002B-1', 1, 'active', false),
    ('SEL-9002B', 'SEL-9002B-2', 2, 'active', false),
    ('S10-9001C', 'S10-9001C-1', 1, 'active', true),
    ('S10-9001C', 'S10-9001C-2', 2, 'active', true),
    ('SEL-9003D', 'SEL-9003D', NULL::smallint, 'discontinued', false)
) AS v(product_code, sku_code, colour_no, status, is_legacy_code)
JOIN products AS p ON p.product_code = v.product_code
ON CONFLICT (sku_code) DO NOTHING;

INSERT INTO sku_cost_history (sku_id, unit_cost, effective_from, source, note)
SELECT s.id, v.unit_cost, DATE '2026-08-19', 'manual', 'EXAMPLE: not a real cost'
FROM (
  VALUES
    ('SEL-9001A', 1650.00),
    ('SEL-9002B-1', 1750.00),
    ('SEL-9002B-2', 1800.00),
    ('S10-9001C-1', 1550.00),
    ('S10-9001C-2', 1550.00),
    ('SEL-9003D', 2100.00)
) AS v(sku_code, unit_cost)
JOIN skus AS s ON s.sku_code = v.sku_code
ON CONFLICT (sku_id, effective_from) DO NOTHING;

INSERT INTO sku_aliases (sku_id, alias_text, alias_norm, source)
SELECT s.id, 'sel 9001 a', normalize_sku_text('sel 9001 a'), 'other'
FROM skus AS s
WHERE s.sku_code = 'SEL-9001A'
ON CONFLICT (alias_norm) DO NOTHING;

INSERT INTO sku_review_queue (raw_text, raw_norm, source, reason)
SELECT
  v.raw_text,
  normalize_sku_text(v.raw_text),
  v.source::sku_alias_source,
  v.reason::sku_review_reason
FROM (
  VALUES
    ('EXAMPLE: SKU missing', 'manual_orders_sheet', 'blank_or_missing'),
    ('EXAMPLE: S52-2502C-7', 'orders_sheet', 'not_in_sku_master'),
    ('EXAMPLE: sel9001', 'orders_sheet', 'bad_format')
) AS v(raw_text, source, reason)
ON CONFLICT (raw_norm, source) DO NOTHING;

-- Example orders. Phones are 03009001xxx. Order numbers are #9001, #9002, and M-9001 onward.
-- Status is inserted at the opening stage. History rows then walk the allowed steps.
-- Dispatch examples are booked at the bottom, after the orders are Confirmed:
--   #9001 prepaid, CN pending, handed over (Dispatched, CN still blank)
--   #9002 COD with a CN, handed over, then the courier marked it returned
--   M-9001 COD with a CN, booked and not on a loadsheet yet

INSERT INTO customers (phone_norm, name, city, address, notes) VALUES
  (
    '03009001001', 'Ayesha Example', 'Lahore',
    'EXAMPLE: House 12, Gulberg', 'EXAMPLE: not real Selection.pk data'
  ),
  (
    '03009001002', 'Hassan Example', 'Karachi',
    'EXAMPLE: Flat 4, Clifton', 'EXAMPLE: not real Selection.pk data'
  ),
  (
    '03009001003', 'Sana Example', 'Rawalpindi',
    'EXAMPLE: Street 7, Satellite Town', 'EXAMPLE: not real Selection.pk data'
  ),
  (
    '03009001004', 'Reseller Example', 'Multan',
    'EXAMPLE: Shop 2, Hussain Agahi', 'EXAMPLE: not real Selection.pk data'
  ),
  (
    '03009001005', 'Old Business Example', 'Faisalabad',
    'EXAMPLE: pre-19 Aug archive address', 'EXAMPLE: not real Selection.pk data'
  ),
  (
    '03009001006', 'Hina Example', 'Hyderabad',
    'EXAMPLE: Lane 3, Latifabad', 'EXAMPLE: not real Selection.pk data'
  )
ON CONFLICT (phone_norm) DO NOTHING;

INSERT INTO orders (
  order_no, channel, shopify_order_id, external_ref, customer_id,
  ship_name, ship_phone, ship_city, ship_address,
  order_date, status, cancel_pending, sale_amount, discount_amount, advance_received,
  payment_mode, payment_status, shopify_status_raw, notes, is_old_business
)
SELECT
  v.order_no,
  v.channel::order_channel,
  v.shopify_order_id,
  v.external_ref,
  c.id,
  v.ship_name,
  v.ship_phone,
  v.ship_city,
  v.ship_address,
  v.order_date,
  v.status::order_status,
  v.cancel_pending,
  v.sale_amount,
  v.discount_amount,
  v.advance_received,
  v.payment_mode::payment_mode,
  v.payment_status::payment_status,
  v.shopify_status_raw,
  v.notes,
  v.is_old_business
FROM (
  VALUES
    (
      '#9001', 'shopify', 9001001::bigint, NULL::text, '03009001001',
      'Ayesha Example', '0300-9001001', 'Lahore', 'EXAMPLE: House 12, Gulberg',
      DATE '2026-11-02', 'placed', false, 4500.00, 200.00, 4500.00,
      'bank_prepaid', 'paid', 'Unfulfilled',
      'EXAMPLE: not a real Selection.pk order', false
    ),
    (
      '#9002', 'shopify', 9001002::bigint, NULL::text, '03009001002',
      'Hassan Example', '03009001002', 'Karachi', 'EXAMPLE: Flat 4, Clifton',
      DATE '2026-11-08', 'placed', false, 6400.00, 0.00, 0.00,
      'cod', 'pending', 'Fulfilled',
      'EXAMPLE: not a real Selection.pk order', false
    ),
    (
      'M-9001', 'whatsapp', NULL::bigint, '3EB0EXAMPLE9001', '03009001003',
      'Sana Example', '03009001003', 'Rawalpindi', 'EXAMPLE: Street 7, Satellite Town',
      DATE '2026-11-12', 'confirmed', false, 2800.00, 0.00, 0.00,
      'cod', 'pending', NULL::text,
      'EXAMPLE: not a real Selection.pk order', false
    ),
    (
      'M-9002', 'reseller', NULL::bigint, NULL::text, '03009001004',
      'Reseller Example', '03009001004', 'Multan', 'EXAMPLE: Shop 2, Hussain Agahi',
      DATE '2026-11-20', 'placed', true, 4500.00, 0.00, 0.00,
      'cod', 'pending', NULL::text,
      'EXAMPLE: not a real Selection.pk order', false
    ),
    (
      'M-9003', 'manual', NULL::bigint, NULL::text, '03009001005',
      'Old Business Example', '03009001005', 'Faisalabad', 'EXAMPLE: pre-19 Aug archive address',
      DATE '2026-08-01', 'delivered', false, 3100.00, 0.00, 0.00,
      'cod', 'remitted', NULL::text,
      'EXAMPLE: pre-19 Aug old business, excluded from P&L', true
    ),
    (
      'M-9004', 'facebook', NULL::bigint, NULL::text, '03009001006',
      'Hina Example', '03009001006', 'Hyderabad', 'EXAMPLE: Lane 3, Latifabad',
      DATE '2026-11-25', 'placed', false, 1500.00, 0.00, 0.00,
      'cod', 'pending', NULL::text,
      'EXAMPLE: not a real Selection.pk order', false
    )
) AS v(
  order_no, channel, shopify_order_id, external_ref, phone_norm,
  ship_name, ship_phone, ship_city, ship_address,
  order_date, status, cancel_pending, sale_amount, discount_amount, advance_received,
  payment_mode, payment_status, shopify_status_raw, notes, is_old_business
)
JOIN customers AS c ON c.phone_norm = v.phone_norm
ON CONFLICT (order_no) DO NOTHING;

INSERT INTO order_lines (
  order_id, line_no, sku_id, sku_text_raw, product_title,
  qty, unit_price, line_discount, unit_cost_snapshot, shopify_line_item_id
)
SELECT
  o.id,
  v.line_no,
  s.id,
  v.sku_text_raw,
  v.product_title,
  v.qty,
  v.unit_price,
  v.line_discount,
  v.unit_cost_snapshot,
  v.shopify_line_item_id
FROM (
  VALUES
    (
      '#9001', 1::smallint, 'SEL-9001A'::text, NULL::text,
      'EXAMPLE: single-colour suit', 1, 4700.00, 200.00, 1650.00, 90010011::bigint
    ),
    (
      '#9002', 1::smallint, 'SEL-9002B-1', NULL::text,
      'EXAMPLE: two-colour suit, colour 1', 1, 3200.00, 0.00, 1750.00, 90010021::bigint
    ),
    (
      '#9002', 2::smallint, 'SEL-9002B-2', NULL::text,
      'EXAMPLE: two-colour suit, colour 2', 1, 3200.00, 0.00, 1800.00, 90010022::bigint
    ),
    (
      'M-9001', 1::smallint, NULL::text, 'EXAMPLE: S52-2502C-7',
      'EXAMPLE: unmatched SKU', 1, 2800.00, 0.00, NULL::numeric, NULL::bigint
    ),
    (
      'M-9002', 1::smallint, 'SEL-9001A', NULL::text,
      'EXAMPLE: single-colour suit', 1, 4500.00, 0.00, 1650.00, NULL::bigint
    ),
    (
      'M-9003', 1::smallint, 'S10-9001C-1', NULL::text,
      'EXAMPLE: legacy design', 1, 3100.00, 0.00, 1550.00, NULL::bigint
    ),
    (
      'M-9004', 1::smallint, 'SEL-9003D', NULL::text,
      'EXAMPLE: discontinued suit', 1, 1500.00, 0.00, 2100.00, NULL::bigint
    )
) AS v(
  order_no, line_no, sku_code, sku_text_raw, product_title,
  qty, unit_price, line_discount, unit_cost_snapshot, shopify_line_item_id
)
JOIN orders AS o ON o.order_no = v.order_no
LEFT JOIN skus AS s ON s.sku_code = v.sku_code
ON CONFLICT (order_id, line_no) DO NOTHING;

INSERT INTO order_status_history (
  order_id, from_status, to_status, change_source, source_detail, changed_at
)
SELECT
  o.id,
  NULL,
  v.to_status::order_status,
  v.change_source,
  v.source_detail,
  v.changed_at
FROM (
  VALUES
    ('#9001', 'placed', 'shopify', 'EXAMPLE: Shopify order created', timestamptz '2026-11-02 11:00:00+05'),
    ('#9002', 'placed', 'shopify', 'EXAMPLE: Shopify order created', timestamptz '2026-11-08 14:00:00+05'),
    ('M-9001', 'confirmed', 'import', 'EXAMPLE: Manual Orders status Booked, mapped to confirmed', timestamptz '2026-11-12 09:30:00+05'),
    ('M-9002', 'placed', 'user', 'EXAMPLE: reseller order entered', timestamptz '2026-11-20 12:00:00+05'),
    ('M-9003', 'delivered', 'import', 'EXAMPLE: Pre-19 Aug (Old Business) imported as delivered; Remitted is a payment status', timestamptz '2026-08-01 10:00:00+05'),
    ('M-9004', 'placed', 'user', 'EXAMPLE: Facebook order entered', timestamptz '2026-11-25 15:00:00+05')
) AS v(order_no, to_status, change_source, source_detail, changed_at)
JOIN orders AS o ON o.order_no = v.order_no
WHERE NOT EXISTS (
  SELECT 1
  FROM order_status_history AS h
  WHERE h.order_id = o.id
    AND h.from_status IS NULL
    AND h.to_status = v.to_status::order_status
);

INSERT INTO order_status_history (
  order_id, from_status, to_status, change_source, source_detail, changed_at
)
SELECT
  o.id,
  v.from_status::order_status,
  v.to_status::order_status,
  v.change_source,
  v.source_detail,
  v.changed_at
FROM (
  VALUES
    ('#9001', 'placed', 'confirmed', 'user', 'EXAMPLE: confirmed in the back office', timestamptz '2026-11-02 11:20:00+05'),
    ('#9002', 'placed', 'confirmed', 'user', 'EXAMPLE: confirmed in the back office', timestamptz '2026-11-08 14:10:00+05'),
    ('M-9002', 'placed', 'confirmed', 'user', 'EXAMPLE: still confirmed; cancel pending is a flag', timestamptz '2026-11-20 12:05:00+05'),
    ('M-9004', 'placed', 'cancelled', 'user', 'EXAMPLE: cancelled before dispatch', timestamptz '2026-11-25 15:30:00+05')
) AS v(order_no, from_status, to_status, change_source, source_detail, changed_at)
JOIN orders AS o ON o.order_no = v.order_no
WHERE NOT EXISTS (
  SELECT 1
  FROM order_status_history AS h
  WHERE h.order_id = o.id
    AND h.from_status = v.from_status::order_status
    AND h.to_status = v.to_status::order_status
);

-- Example stock. Openings are posted before any example handover so sale_dispatch
-- does not go below zero. Re-running uses the same source keys and inserts nothing new.
DO $$
DECLARE
  v_actor bigint;
  v_wh bigint;
  v_dmg bigint;
  v_ak bigint;
  v_sku bigint;
  rec record;
BEGIN
  SELECT id INTO v_actor FROM users WHERE email = 'dispatch.placeholder@selection.pk';
  SELECT id INTO v_wh FROM stock_locations WHERE code = 'WH';
  SELECT id INTO v_dmg FROM stock_locations WHERE code = 'DMG';
  SELECT id INTO v_ak FROM stock_locations WHERE code = 'AK-PRINT';

  IF v_actor IS NULL OR v_wh IS NULL THEN
    RAISE EXCEPTION 'stock seed needs the warehouse location and the dispatch placeholder user';
  END IF;

  FOR rec IN
    SELECT s.id AS sku_id, s.sku_code, v.qty
    FROM (
      VALUES
        ('SEL-9001A', 8),
        ('SEL-9002B-1', 5),
        ('SEL-9002B-2', 3),
        ('S10-9001C-1', 4),
        ('SEL-9003D', 2)
    ) AS v(sku_code, qty)
    JOIN skus AS s ON s.sku_code = v.sku_code
  LOOP
    PERFORM post_opening_balance(
      p_sku_id => rec.sku_id,
      p_location_id => v_wh,
      p_qty => rec.qty,
      p_source_key => 'opening:example:' || rec.sku_code,
      p_source_ref => 'EXAMPLE: seed opening balance',
      p_occurred_at => timestamptz '2026-11-01 09:00:00+05',
      p_actor => v_actor
    );
  END LOOP;

  SELECT id INTO v_sku FROM skus WHERE sku_code = 'SEL-9002B-2';
  PERFORM post_stock_transfer(
    p_sku_id => v_sku,
    p_from_location_id => v_wh,
    p_to_location_id => v_dmg,
    p_qty => 1,
    p_actor => v_actor,
    p_occurred_at => timestamptz '2026-11-01 12:00:00+05',
    p_transfer_id => '00000000-0000-4000-8000-000000009002'::uuid,
    p_source_ref => 'EXAMPLE: seed transfer to damaged'
  );

  SELECT id INTO v_sku FROM skus WHERE sku_code = 'SEL-9003D';
  PERFORM post_stock_transfer(
    p_sku_id => v_sku,
    p_from_location_id => v_wh,
    p_to_location_id => v_ak,
    p_qty => 1,
    p_actor => v_actor,
    p_occurred_at => timestamptz '2026-11-01 12:30:00+05',
    p_transfer_id => '00000000-0000-4000-8000-000000009003'::uuid,
    p_source_ref => 'EXAMPLE: seed transfer to AK Printing'
  );

  SELECT id INTO v_sku FROM skus WHERE sku_code = 'SEL-9001A';
  PERFORM request_stock_adjustment(
    p_sku_id => v_sku,
    p_location_id => v_wh,
    p_qty => -1,
    p_reason => 'EXAMPLE: counted one less than the book',
    p_actor => v_actor,
    p_occurred_at => timestamptz '2026-11-04 10:00:00+05',
    p_source_key => 'manual:example:SEL-9001A:short'
  );
END $$;

INSERT INTO stock_opening_review (
  sheet_sku_text, sheet_qty_text, issue, status, note, snapshot_taken_at, source_key
)
SELECT
  v.sheet_sku_text,
  v.sheet_qty_text,
  v.issue::stock_opening_issue,
  'open',
  v.note,
  timestamptz '2026-12-05 18:00:00+05',
  v.source_key
FROM (
  VALUES
    (
      'EXAMPLE: SEL-1030B',
      '-34',
      'negative_qty',
      'EXAMPLE: negative sheet qty is not imported as stock',
      'opening:example-review:SEL-1030B'
    ),
    (
      'EXAMPLE: SEL-1020D-1',
      '',
      'blank_qty',
      'EXAMPLE: blank sheet qty is not treated as zero',
      'opening:example-review:SEL-1020D-1'
    )
) AS v(sheet_sku_text, sheet_qty_text, issue, note, source_key)
WHERE NOT EXISTS (
  SELECT 1
  FROM stock_opening_review AS r
  WHERE r.sheet_sku_text = v.sheet_sku_text
    AND r.snapshot_taken_at = timestamptz '2026-12-05 18:00:00+05'
);

-- Example parcels. Re-running skips an order that already has an active shipment.
-- Handover writes the Dispatched history row and the sale_dispatch movements. Booking does not.
DO $$
DECLARE
  v_actor bigint;
  v_mnp bigint;
  v_mnp_account bigint;
  v_leopards bigint;
  v_leopards_account bigint;
  v_tcs bigint;
  v_order bigint;
  v_shipment bigint;
  v_loadsheet bigint;
BEGIN
  SELECT id INTO v_actor
  FROM users
  WHERE email = 'dispatch.placeholder@selection.pk';

  SELECT id INTO v_mnp FROM couriers WHERE code = 'mnp';
  SELECT id INTO v_mnp_account
  FROM courier_accounts
  WHERE courier_id = v_mnp AND account_no = '18A675';

  SELECT id INTO v_leopards FROM couriers WHERE code = 'leopards';
  SELECT id INTO v_leopards_account
  FROM courier_accounts
  WHERE courier_id = v_leopards AND account_no = '203628';

  SELECT id INTO v_tcs FROM couriers WHERE code = 'tcs';

  SELECT id INTO v_order FROM orders WHERE order_no = 'M-9001';
  IF v_order IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM shipment_orders WHERE order_id = v_order AND is_active
  ) THEN
    PERFORM book_shipment(
      p_order_ids => ARRAY[v_order],
      p_delivery_method => 'courier',
      p_courier_id => v_leopards,
      p_courier_account_id => v_leopards_account,
      p_cn_raw => 'MX7590000001',
      p_cn_pending => false,
      p_hand_note => NULL::text,
      p_actor => v_actor,
      p_weight_grams => 500,
      p_booked_at => timestamptz '2026-11-12 10:00:00+05'
    );
  END IF;

  SELECT id INTO v_order FROM orders WHERE order_no = '#9002';
  IF v_order IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM shipment_orders WHERE order_id = v_order AND is_active
  ) THEN
    v_shipment := book_shipment(
      p_order_ids => ARRAY[v_order],
      p_delivery_method => 'courier',
      p_courier_id => v_mnp,
      p_courier_account_id => v_mnp_account,
      p_cn_raw => '564152690000002',
      p_cn_pending => false,
      p_hand_note => NULL::text,
      p_actor => v_actor,
      p_weight_grams => 500,
      p_booked_at => timestamptz '2026-11-08 16:30:00+05'
    );
    v_loadsheet := create_loadsheet(
      p_courier_id => v_mnp,
      p_courier_account_id => v_mnp_account,
      p_actor => v_actor,
      p_loadsheet_no => 'LS-EX-9002'
    );
    PERFORM add_shipments_to_loadsheet(v_loadsheet, ARRAY[v_shipment], v_actor);
    PERFORM hand_over_loadsheet(
      v_loadsheet,
      'M&P / example rider',
      timestamptz '2026-11-08 18:00:00+05',
      v_actor
    );
    PERFORM mark_courier_returned(
      v_shipment,
      timestamptz '2026-11-18 16:40:00+05',
      v_actor
    );
  END IF;

  SELECT id INTO v_order FROM orders WHERE order_no = '#9001';
  IF v_order IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM shipment_orders WHERE order_id = v_order AND is_active
  ) THEN
    v_shipment := book_shipment(
      p_order_ids => ARRAY[v_order],
      p_delivery_method => 'courier',
      p_courier_id => v_tcs,
      p_courier_account_id => NULL::bigint,
      p_cn_raw => NULL::text,
      p_cn_pending => true,
      p_hand_note => NULL::text,
      p_actor => v_actor,
      p_weight_grams => 500,
      p_booked_at => timestamptz '2026-11-02 12:00:00+05'
    );
    v_loadsheet := create_loadsheet(
      p_courier_id => v_tcs,
      p_courier_account_id => NULL::bigint,
      p_actor => v_actor,
      p_loadsheet_no => 'LS-EX-9001'
    );
    PERFORM add_shipments_to_loadsheet(v_loadsheet, ARRAY[v_shipment], v_actor);
    PERFORM hand_over_loadsheet(
      v_loadsheet,
      'TCS / example rider',
      timestamptz '2026-11-03 10:00:00+05',
      v_actor
    );
  END IF;

  -- Idempotent if handover above already posted, and a backfill if this database
  -- was seeded before sale_dispatch existed.
  FOR v_order IN
    SELECT DISTINCT s.id
    FROM shipments AS s
    JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    JOIN orders AS o ON o.id = so.order_id
    WHERE o.notes LIKE 'EXAMPLE:%'
      AND s.status IN ('picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'returned')
  LOOP
    PERFORM post_dispatch_stock(
      p_shipment_ids => ARRAY[v_order],
      p_occurred_at => coalesce(
        (SELECT picked_up_at FROM shipments WHERE id = v_order),
        now()
      ),
      p_actor => v_actor,
      p_negative_override => false,
      p_override_reason => NULL,
      p_override_by => NULL
    );
  END LOOP;
END $$;

-- Example not-found scan. #9002 stays courier-returned and not received, so the
-- pending list has a row. This batch is R-EX and is not the live scanning batch.
DO $$
DECLARE
  v_actor bigint;
  v_batch bigint;
BEGIN
  SELECT id INTO v_actor
  FROM users
  WHERE email = 'dispatch.placeholder@selection.pk';

  v_batch := open_return_batch(
    p_actor => v_actor,
    p_batch_no => 'R-EX-9001',
    p_notes => 'EXAMPLE: not a real returns batch'
  );

  IF NOT EXISTS (
    SELECT 1
    FROM return_scans
    WHERE batch_id = v_batch
      AND cn_norm = normalize_return_cn('MX7590000999')
  ) THEN
    PERFORM record_return_scan(v_batch, 'mx7590000999', v_actor, NULL);
  END IF;
END $$;

-- Example draft count. It is not submitted and not approved, so it posts no stock.
DO $$
DECLARE
  v_actor bigint;
  v_wh bigint;
  v_session bigint;
  v_sku bigint;
  v_on_hand integer;
  v_moves integer;
BEGIN
  IF EXISTS (SELECT 1 FROM stock_count_sessions WHERE source_name = 'EXAMPLE: warehouse count') THEN
    RETURN;
  END IF;

  SELECT id INTO v_actor FROM users WHERE email = 'dispatch.placeholder@selection.pk';
  SELECT id INTO v_wh FROM stock_locations WHERE code = 'WH';
  IF v_actor IS NULL OR v_wh IS NULL THEN
    RAISE EXCEPTION 'opening-count seed needs the warehouse user and location';
  END IF;

  INSERT INTO stock_count_sessions (status, source_name, snapshot_taken_at, notes, created_by)
  VALUES (
    'draft',
    'EXAMPLE: warehouse count',
    timestamptz '2026-12-10 09:00:00+05',
    'EXAMPLE: draft physical count. Approval is what posts stock. This draft posts nothing.',
    v_actor
  )
  RETURNING id INTO v_session;

  SELECT s.id INTO v_sku FROM skus AS s WHERE s.sku_code = 'S10-9001C-2';
  SELECT
    count(*)::int,
    coalesce(sum(qty) FILTER (WHERE approval_status IS NULL OR approval_status = 'approved'), 0)::int
    INTO v_moves, v_on_hand
  FROM stock_movements
  WHERE sku_id = v_sku
    AND location_id = v_wh
    AND (approval_status IS NULL OR approval_status IS DISTINCT FROM 'rejected');

  IF v_sku IS NOT NULL AND v_moves = 0 THEN
    INSERT INTO stock_count_lines (
      session_id, sku_text, sku_id, location_text, location_id, qty_text, counted_qty,
      source_key, sheet_row, disposition, on_hand_qty, note
    ) VALUES (
      v_session, 'S10-9001C-2', v_sku, 'WH', v_wh, '4', 4,
      'screen:example:r1', 1, 'opening', 0,
      'EXAMPLE: counted 4. Approval would post an opening balance. This draft has not been approved.'
    );
  END IF;

  SELECT s.id INTO v_sku FROM skus AS s WHERE s.sku_code = 'SEL-9002B-1';
  SELECT
    count(*)::int,
    coalesce(sum(qty) FILTER (WHERE approval_status IS NULL OR approval_status = 'approved'), 0)::int
    INTO v_moves, v_on_hand
  FROM stock_movements
  WHERE sku_id = v_sku
    AND location_id = v_wh
    AND (approval_status IS NULL OR approval_status IS DISTINCT FROM 'rejected');

  IF v_sku IS NOT NULL AND v_moves > 0 AND (9 - v_on_hand) <> 0 THEN
    INSERT INTO stock_count_lines (
      session_id, sku_text, sku_id, location_text, location_id, qty_text, counted_qty,
      source_key, sheet_row, disposition, on_hand_qty, difference_qty, note
    ) VALUES (
      v_session, 'SEL-9002B-1', v_sku, 'WH', v_wh, '9', 9,
      'screen:example:r2', 2, 'adjustment', v_on_hand, 9 - v_on_hand,
      'EXAMPLE: on hand already has movements. Approval requests an adjustment, not a second opening.'
    );
  ELSIF v_sku IS NOT NULL AND v_moves > 0 THEN
    INSERT INTO stock_count_lines (
      session_id, sku_text, sku_id, location_text, location_id, qty_text, counted_qty,
      source_key, sheet_row, disposition, on_hand_qty, difference_qty, note
    ) VALUES (
      v_session, 'SEL-9002B-1', v_sku, 'WH', v_wh, '9', 9,
      'screen:example:r2', 2, 'matched', v_on_hand, 0,
      'EXAMPLE: counted quantity matches on hand. Nothing new would be posted.'
    );
  END IF;

  INSERT INTO stock_count_lines (
    session_id, sku_text, location_text, location_id, qty_text, counted_qty,
    source_key, sheet_row, disposition, issue, note
  ) VALUES (
    v_session, 'EXAMPLE: not-a-code', 'WH', v_wh, '2', 2,
    'screen:example:r3', 3, 'review', 'sku_not_matched',
    'EXAMPLE: SKU text does not match a SKU or an alias. No SKU was created.'
  );

  SELECT s.id INTO v_sku FROM skus AS s WHERE s.sku_code = 'S10-9001C-1';
  INSERT INTO stock_count_lines (
    session_id, sku_text, sku_id, location_text, location_id, qty_text, counted_qty,
    source_key, sheet_row, disposition, issue, note
  ) VALUES (
    v_session, 'S10-9001C-1', v_sku, 'WH', v_wh, '0', 0,
    'screen:example:r4', 4, 'review', 'zero_qty',
    'EXAMPLE: quantity is zero. An opening balance cannot be zero.'
  );
END $$;

-- Example courier statements. Synthetic CNs in the 9000 range. Not a portal export.
-- #9006 is delivered and COD-paid on a received, bank-matched M&P statement.
-- #9007 is delivered and still unpaid, so it shows on the ageing list.
-- #9008 is a Leopards COD difference and stays pending.
-- #9009 is dispatched, COD-paid, and not delivered.
-- 564152690000099 is on the M&P statement and matches no shipment.
DO $$
DECLARE
  v_dispatch bigint;
  v_accountant bigint;
  v_mnp bigint;
  v_mnp_account bigint;
  v_leopards bigint;
  v_leopards_account bigint;
  v_postex bigint;
  v_postex_account bigint;
  v_sku bigint;
  v_order bigint;
  v_statement bigint;
  v_line bigint;
  v_receipt bigint;
  v_at timestamptz;
  v_row record;
BEGIN
  IF EXISTS (SELECT 1 FROM courier_settlements WHERE statement_ref = 'EX-MP-9001') THEN
    RETURN;
  END IF;

  SELECT id INTO v_dispatch FROM users WHERE email = 'dispatch.placeholder@selection.pk';
  SELECT id INTO v_accountant FROM users WHERE email = 'accountant.placeholder@selection.pk';
  SELECT id INTO v_mnp FROM couriers WHERE code = 'mnp';
  SELECT id INTO v_mnp_account FROM courier_accounts WHERE courier_id = v_mnp AND account_no = '18A675';
  SELECT id INTO v_leopards FROM couriers WHERE code = 'leopards';
  SELECT id INTO v_leopards_account FROM courier_accounts WHERE courier_id = v_leopards AND account_no = '203628';
  SELECT id INTO v_postex FROM couriers WHERE code = 'postex';
  SELECT id INTO v_postex_account FROM courier_accounts WHERE courier_id = v_postex AND account_no = 'ASAHUB';
  SELECT id INTO v_sku FROM skus WHERE sku_code = 'SEL-9001A';

  IF v_dispatch IS NULL OR v_accountant IS NULL OR v_mnp_account IS NULL
     OR v_leopards_account IS NULL OR v_postex_account IS NULL OR v_sku IS NULL THEN
    RAISE EXCEPTION 'courier payment seed is missing a courier account or the accountant user';
  END IF;

  INSERT INTO customers (phone_norm, name, city, address, notes)
  VALUES
    ('03009001007', 'Farah Example', 'Lahore', 'EXAMPLE: House 7', 'EXAMPLE: not real Selection.pk data'),
    ('03009001008', 'Imran Example', 'Karachi', 'EXAMPLE: Flat 8', 'EXAMPLE: not real Selection.pk data'),
    ('03009001009', 'Nadia Example', 'Multan', 'EXAMPLE: Lane 9', 'EXAMPLE: not real Selection.pk data'),
    ('03009001010', 'Omar Example', 'Peshawar', 'EXAMPLE: Street 10', 'EXAMPLE: not real Selection.pk data')
  ON CONFLICT (phone_norm) DO NOTHING;

  FOR v_row IN
    SELECT *
    FROM (
      VALUES
        ('#9006', '03009001007', 'Farah Example', 'Lahore', 9001006::bigint, 12, 4500.00, 'delivered', 'delivered', 'mnp', '564152690000061'),
        ('#9007', '03009001008', 'Imran Example', 'Karachi', 9001007::bigint, 18, 3200.00, 'delivered', 'delivered', 'mnp', '564152690000062'),
        ('#9008', '03009001009', 'Nadia Example', 'Multan', 9001008::bigint, 4, 4900.00, 'delivered', 'delivered', 'leopards', 'MX7590000002'),
        ('#9009', '03009001010', 'Omar Example', 'Peshawar', 9001009::bigint, 6, 2100.00, 'dispatched', 'in_transit', 'postex', '17304590000009')
    ) AS v(order_no, phone, ship_name, city, shopify_id, age_days, sale, order_status, shipment_status, courier_code, cn)
  LOOP
    v_at := now() - make_interval(days => v_row.age_days::integer);
    INSERT INTO orders (
      order_no, channel, shopify_order_id, customer_id,
      ship_name, ship_phone, ship_city, ship_address,
      order_date, status, sale_amount, payment_mode, payment_status, notes
    )
    SELECT
      v_row.order_no, 'shopify', v_row.shopify_id, c.id,
      v_row.ship_name, v_row.phone, v_row.city, 'EXAMPLE: courier payment sample',
      (v_at AT TIME ZONE 'Asia/Karachi')::date, v_row.order_status::order_status, v_row.sale, 'cod', 'pending',
      'EXAMPLE: not a real Selection.pk order'
    FROM customers AS c
    WHERE c.phone_norm = v_row.phone
    RETURNING id INTO v_order;

    INSERT INTO order_lines (
      order_id, line_no, sku_id, product_title, qty, unit_price, line_discount, unit_cost_snapshot
    ) VALUES (
      v_order, 1, v_sku, 'EXAMPLE: single-colour suit', 1, v_row.sale, 0, 1650
    );

    -- Opening history matches the status the order was inserted with. A later
    -- step to Dispatched is only allowed at handover, which this sample is not.
    INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_at)
    VALUES (
      v_order, NULL, v_row.order_status::order_status, 'import', 'EXAMPLE: courier payment sample', v_at
    );

    PERFORM import_history_shipment(
      p_order_id => v_order,
      p_delivery_method => 'courier',
      p_courier_id => CASE v_row.courier_code
        WHEN 'mnp' THEN v_mnp
        WHEN 'leopards' THEN v_leopards
        ELSE v_postex
      END,
      p_courier_account_id => CASE v_row.courier_code
        WHEN 'mnp' THEN v_mnp_account
        WHEN 'leopards' THEN v_leopards_account
        ELSE v_postex_account
      END,
      p_cn_raw => v_row.cn,
      p_courier_status_raw => CASE WHEN v_row.shipment_status = 'delivered' THEN 'DELIVERED' ELSE 'IN TRANSIT' END,
      p_status => v_row.shipment_status::shipment_status,
      p_cn_pending => false,
      p_hand_note => NULL,
      p_actor => v_dispatch,
      p_booked_at => v_at,
      p_destination_city => v_row.city
    );
  END LOOP;

  INSERT INTO courier_settlements (
    courier_id, courier_account_id, statement_ref, statement_date, courier_status_raw,
    gross_cod_collected, total_charges, total_taxes, total_adjustments, net_payable,
    status, received_confirmed_at, received_confirmed_by, bank_matched_at, bank_matched_by,
    notes, created_by
  ) VALUES (
    v_mnp, v_mnp_account, 'EX-MP-9001', (now() AT TIME ZONE 'Asia/Karachi')::date, 'paid',
    6000, 300, 0, -100, 5700,
    'bank_matched', now(), v_accountant, now(), v_accountant,
    'EXAMPLE: not a real courier statement', v_accountant
  )
  RETURNING id INTO v_statement;

  INSERT INTO settlement_adjustments (settlement_id, component, amount, note)
  VALUES (v_statement, 'ibft_fee', -100, 'EXAMPLE: M&P IBFT fee');

  SELECT s.id INTO v_line
  FROM shipments AS s
  WHERE s.courier_id = v_mnp AND s.cn = '564152690000061';
  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, order_ref_raw, line_type, courier_status_raw,
    cod_collected, delivery_charge, net_amount, shipment_id, match_status, matched_by, matched_at,
    expected_cod, source_key
  ) VALUES (
    v_statement, 2, v_mnp, '564152690000061', '564152690000061', '#9006', 'cod_payment', 'DELIVERED',
    4500, 200, 4300, v_line, 'matched', v_accountant, now(),
    4500, 'EX-MP-9001:564152690000061:cod_payment:detail'
  );

  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, order_ref_raw, line_type, courier_status_raw,
    cod_collected, delivery_charge, net_amount, match_status, source_key
  ) VALUES (
    v_statement, 3, v_mnp, '564152690000099', '564152690000099', '#9910', 'cod_payment', 'DELIVERED',
    1500, 100, 1400, 'unmatched', 'EX-MP-9001:564152690000099:cod_payment:detail'
  )
  RETURNING id INTO v_line;

  INSERT INTO settlement_unmatched_queue (
    settlement_line_id, courier_id, cn_norm, order_ref_raw, reason
  ) VALUES (
    v_line, v_mnp, '564152690000099', '#9910', 'no_shipment_for_cn'
  );

  INSERT INTO bank_receipts (
    money_account_id, bank_name, received_date, amount, bank_reference, description, status, created_by
  )
  SELECT
    m.id, 'Faysal Bank', (now() AT TIME ZONE 'Asia/Karachi')::date, 5600, 'EXAMPLE-IBFT-9001',
    'EXAMPLE: not a real bank credit', 'matched', v_accountant
  FROM money_accounts AS m
  WHERE m.code = 'BANK'
  RETURNING id INTO v_receipt;

  INSERT INTO settlement_bank_links (settlement_id, bank_receipt_id, amount_applied, linked_by)
  VALUES (v_statement, v_receipt, 5600, v_accountant);

  UPDATE orders SET payment_status = 'remitted' WHERE order_no = '#9006';

  INSERT INTO courier_settlements (
    courier_id, courier_account_id, statement_ref, statement_date, courier_status_raw,
    gross_cod_collected, total_charges, total_taxes, total_adjustments, net_payable,
    status, notes, created_by
  ) VALUES (
    v_leopards, v_leopards_account, 'EX-LEO-9001', (now() AT TIME ZONE 'Asia/Karachi')::date, 'paid',
    4700, 180, 0, 0, 4520,
    'imported', 'EXAMPLE: not a real courier statement', v_accountant
  )
  RETURNING id INTO v_statement;

  SELECT s.id INTO v_line
  FROM shipments AS s
  WHERE s.courier_id = v_leopards AND s.cn = 'MX7590000002';
  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, order_ref_raw, line_type, courier_status_raw,
    cod_collected, delivery_charge, net_amount, shipment_id, match_status, matched_by, matched_at,
    expected_cod, source_key
  ) VALUES (
    v_statement, 2, v_leopards, 'MX7590000002', 'MX7590000002', '#9008', 'cod_payment', 'DELIVERED',
    4700, 180, 4520, v_line, 'matched', v_accountant, now(),
    4900, 'EX-LEO-9001:MX7590000002:cod_payment:detail'
  );

  INSERT INTO courier_settlements (
    courier_id, courier_account_id, statement_ref, statement_date, courier_status_raw,
    gross_cod_collected, total_charges, total_taxes, total_adjustments, net_payable,
    status, received_confirmed_at, received_confirmed_by, notes, created_by
  ) VALUES (
    v_postex, v_postex_account, 'EX-PX-9001', (now() AT TIME ZONE 'Asia/Karachi')::date, 'CLOSED',
    2100, 150, 27, 0, 1839,
    'received', now(), v_accountant, 'EXAMPLE: not a real courier statement', v_accountant
  )
  RETURNING id INTO v_statement;

  SELECT s.id INTO v_line
  FROM shipments AS s
  WHERE s.courier_id = v_postex AND s.cn = '17304590000009';
  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, order_ref_raw, line_type, courier_status_raw,
    cod_collected, delivery_charge, gst, cod_fee, net_amount, shipment_id, match_status,
    matched_by, matched_at, expected_cod, source_key
  ) VALUES (
    v_statement, 2, v_postex, '17304590000009', '17304590000009', '#9009', 'cod_payment', 'IN TRANSIT',
    2100, 150, 27, 84, 1839, v_line, 'matched',
    v_accountant, now(), 2100, 'EX-PX-9001:17304590000009:cod_payment:detail'
  );

  UPDATE orders SET payment_status = 'remitted' WHERE order_no = '#9009';
END $$;

-- Example expenses. Synthetic amounts. Not the Expenses tab and not Meta.
-- Two identical transport bills sit on the duplicate list. One printing row has no lot.
-- A Meta daily number of 100 creates a SadaPay tax draft-or-submitted row at 9%.
DO $$
DECLARE
  v_accountant bigint;
  v_owner bigint;
  v_id bigint;
  v_today date := (now() AT TIME ZONE 'Asia/Karachi')::date;
BEGIN
  IF EXISTS (
    SELECT 1 FROM expenses
    WHERE coalesce(notes, '') LIKE 'EXAMPLE:%' OR coalesce(description, '') LIKE 'EXAMPLE:%'
  ) THEN
    RETURN;
  END IF;

  SELECT id INTO v_accountant FROM users WHERE email = 'accountant.placeholder@selection.pk';
  SELECT id INTO v_owner FROM users WHERE email = 'owner.placeholder@selection.pk';
  IF v_accountant IS NULL OR v_owner IS NULL THEN
    RAISE EXCEPTION 'placeholder users are missing';
  END IF;

  PERFORM save_expense(
    v_today, 'TRANSPORT', 1200, 'CASH', NULL, 'EXAMPLE Rickshaw',
    'EXAMPLE: rickshaw to the warehouse', 'EXAMPLE: not a real expense',
    NULL, NULL, true, v_accountant
  );
  PERFORM save_expense(
    v_today, 'TRANSPORT', 1200, 'CASH', NULL, 'EXAMPLE Rickshaw',
    'EXAMPLE: second rickshaw bill, same amount', 'EXAMPLE: not a real expense',
    NULL, NULL, true, v_accountant
  );
  PERFORM save_expense(
    v_today, 'MISC', 50, 'CASH', NULL, 'EXAMPLE Shop',
    'EXAMPLE: petty cash', 'EXAMPLE: not a real expense',
    NULL, NULL, false, v_accountant
  );

  v_id := save_expense(
    v_today, 'RENT', 450, 'BANK', NULL, 'EXAMPLE Landlord',
    'EXAMPLE: office rent', 'EXAMPLE: not a real expense',
    NULL, NULL, true, v_accountant
  );
  PERFORM approve_expense(v_id, v_owner);

  v_id := save_expense(
    v_today, 'PRINTING_EXTRA', 200, 'CASH', NULL, 'EXAMPLE Printer',
    'EXAMPLE: printing with no lot', 'EXAMPLE: not a real expense',
    NULL, NULL, true, v_accountant
  );
  PERFORM approve_expense(v_id, v_owner);

  PERFORM record_meta_daily_spend(v_today, 'EXAMPLE-AD', 100, 'EXAMPLE: not a real Meta spend', v_accountant);
  PERFORM save_recurring_template(
    'EXAMPLE: Office rent', 'RENT', 45000, 'BANK', 'EXAMPLE Landlord', 5, v_today, v_accountant
  );
  PERFORM generate_recurring_drafts(v_today, v_accountant);
END $$;

-- Example parties and wholesale bills. Not the Parties tab and not Wholesale_Cash_Sales.
-- Opening 1,500 + credit 2,450 − payment 500 = 3,450. The cash walk-in does not change the balance.
-- Credit limit 2,000 is crossed on purpose: the bill is saved and the list shows the warning.
DO $$
DECLARE
  v_accountant bigint;
  v_party bigint;
  v_sku bigint;
  v_cash bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM parties WHERE party_code LIKE 'P-EX-%') THEN
    RETURN;
  END IF;

  SELECT id INTO v_accountant FROM users WHERE email = 'accountant.placeholder@selection.pk';
  SELECT id INTO v_sku FROM skus WHERE sku_code = 'SEL-9001A';
  SELECT id INTO v_cash FROM money_accounts WHERE code = 'CASH';
  IF v_accountant IS NULL OR v_sku IS NULL OR v_cash IS NULL THEN
    RAISE EXCEPTION 'party seed needs the accountant, SEL-9001A, and the cash account';
  END IF;

  v_party := save_party(
    NULL, 'P-EX-001', 'EXAMPLE Cloth House', 'Example Contact', '03009001001',
    'Lahore', 'EXAMPLE: Shop 9', true, false, 2000, NULL,
    1500, DATE '2026-11-15', 'EXAMPLE: not a real party', true, v_accountant
  );
  PERFORM save_party(
    NULL, 'P-EX-002', 'EXAMPLE Mill', NULL, NULL,
    'Faisalabad', NULL, false, true, NULL, NULL,
    0, NULL, 'EXAMPLE: not a real supplier', true, v_accountant
  );

  PERFORM save_party_bill(
    p_bill_id => NULL,
    p_bill_type => 'credit_sale',
    p_bill_date => DATE '2026-11-20',
    p_party_id => v_party,
    p_walk_in_name => NULL,
    p_original_bill_id => NULL,
    p_discount => 0,
    p_amount => NULL,
    p_notes => 'EXAMPLE: not a real wholesale bill',
    p_lines => jsonb_build_array(jsonb_build_object(
      'sku_id', v_sku, 'qty', 1, 'rate', 2450,
      'below_cost_confirmed', false, 'rate_confirmed', false
    )),
    p_payments => '[]'::jsonb,
    p_actor => v_accountant,
    p_bill_no => 'W-EX-9001',
    p_post_stock => true
  );

  PERFORM save_party_bill(
    p_bill_id => NULL,
    p_bill_type => 'payment',
    p_bill_date => DATE '2026-11-25',
    p_party_id => v_party,
    p_walk_in_name => NULL,
    p_original_bill_id => NULL,
    p_discount => 0,
    p_amount => 500,
    p_notes => 'EXAMPLE: not a real payment',
    p_lines => '[]'::jsonb,
    p_payments => jsonb_build_array(jsonb_build_object(
      'money_account_id', v_cash, 'amount', 500, 'is_offset', false
    )),
    p_actor => v_accountant,
    p_bill_no => 'W-EX-9002',
    p_post_stock => true
  );

  PERFORM save_party_bill(
    p_bill_id => NULL,
    p_bill_type => 'cash_sale',
    p_bill_date => DATE '2026-11-26',
    p_party_id => NULL,
    p_walk_in_name => 'EXAMPLE Walk-in',
    p_original_bill_id => NULL,
    p_discount => 0,
    p_amount => NULL,
    p_notes => 'EXAMPLE: walk-in cash sale',
    p_lines => jsonb_build_array(jsonb_build_object(
      'sku_id', v_sku, 'qty', 1, 'rate', 2000,
      'below_cost_confirmed', false, 'rate_confirmed', true
    )),
    p_payments => jsonb_build_array(jsonb_build_object(
      'money_account_id', v_cash, 'amount', 2000, 'is_offset', false
    )),
    p_actor => v_accountant,
    p_bill_no => 'W-EX-9003',
    p_post_stock => true
  );
END $$;

-- Example production. Not the production tracker. L-EX-001 is late at printing.
-- L-EX-002 is packed: 2 of 10 pieces, typed cost submitted and not approved.
DO $$
DECLARE
  v_accountant bigint;
  v_manager bigint;
  v_owner bigint;
  v_supplier bigint;
  v_cash bigint;
  v_ak bigint;
  v_sku bigint;
  v_purchase bigint;
  v_lot bigint;
  v_lot2 bigint;
  v_charge bigint;
  v_payment bigint;
  v_batch bigint;
  v_line bigint;
  v_expense bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM production_lots WHERE lot_no IN ('L-EX-001', 'L-EX-002')) THEN
    RETURN;
  END IF;

  SELECT id INTO v_accountant FROM users WHERE email = 'accountant.placeholder@selection.pk';
  SELECT id INTO v_manager FROM users WHERE email = 'manager.placeholder@selection.pk';
  SELECT id INTO v_owner FROM users WHERE email = 'owner.placeholder@selection.pk';
  SELECT id INTO v_supplier FROM parties WHERE party_code = 'P-EX-002';
  SELECT id INTO v_cash FROM money_accounts WHERE code = 'CASH';
  SELECT id INTO v_ak FROM stock_locations WHERE code = 'AK-PRINT';
  SELECT id INTO v_sku FROM skus WHERE sku_code = 'SEL-9001A';
  IF v_accountant IS NULL OR v_manager IS NULL OR v_owner IS NULL
     OR v_supplier IS NULL OR v_cash IS NULL OR v_ak IS NULL OR v_sku IS NULL
  THEN
    RAISE EXCEPTION 'production seed needs the placeholders, EXAMPLE Mill, cash, AK-PRINT, and SEL-9001A';
  END IF;

  v_purchase := save_fabric_purchase(
    NULL, DATE '2026-11-12', v_supplier, 'EXAMPLE Wool', 'EXAMPLE Print',
    100, 50, 'EXAMPLE-INV-1', 'EXAMPLE: not a real fabric purchase', true, v_accountant, 'P-EX-001'
  );
  PERFORM production_decide('fabric_purchase', v_purchase, 'approve', NULL, v_owner);

  v_lot := save_production_lot(
    NULL, 'EXAMPLE Print', NULL, 'EXAMPLE Wool', NULL,
    'EXAMPLE: not a real production lot', v_manager, 'L-EX-001'
  );
  PERFORM issue_lot_fabric(v_lot, v_purchase, 100, DATE '2026-11-12', v_manager);
  PERFORM save_lot_stage(
    v_lot, 'printing'::lot_stage, 1::smallint, v_supplier, v_ak,
    'meters'::lot_qty_unit, 100::numeric, CURRENT_DATE - 20,
    'meters'::lot_qty_unit, NULL::numeric, NULL::date,
    false, 'EXAMPLE: still at printing', v_manager
  );

  v_charge := save_lot_charge(
    NULL, v_lot, NULL::bigint, 'printing'::lot_cost_type, v_supplier, CURRENT_DATE,
    NULL::numeric, NULL::numeric, 800, 'EXAMPLE-CH-1', 'EXAMPLE: printing charge', true, v_accountant
  );
  PERFORM production_decide('lot_charge', v_charge, 'approve', NULL, v_owner);
  PERFORM save_lot_charge(
    NULL, v_lot, NULL::bigint, 'embroidery'::lot_cost_type, v_supplier, CURRENT_DATE,
    NULL::numeric, NULL::numeric, 50, NULL, 'EXAMPLE: draft embroidery charge', false, v_accountant
  );

  v_payment := save_supplier_payment(
    NULL, v_supplier, CURRENT_DATE, 1000, v_cash, NULL, v_lot,
    'EXAMPLE: not a real supplier payment', true, v_accountant
  );
  PERFORM production_decide('supplier_payment', v_payment, 'approve', NULL, v_owner);

  v_expense := save_expense(
    CURRENT_DATE, 'PRINTING_EXTRA', 75, 'CASH', NULL, 'EXAMPLE Mill',
    'EXAMPLE: printing on example lot', 'EXAMPLE: not a real expense',
    v_lot, NULL, true, v_accountant
  );
  PERFORM approve_expense(v_expense, v_owner);

  v_lot2 := save_production_lot(
    NULL, 'EXAMPLE Packed', NULL, NULL, 10,
    'EXAMPLE: packed batch', v_manager, 'L-EX-002'
  );
  v_batch := save_packing_batch(
    NULL::bigint, v_lot2, 1::smallint, CURRENT_DATE, false, 'EXAMPLE: not a real packing batch', v_manager
  );
  v_line := add_packing_line(v_batch, v_sku, 2, v_manager);
  PERFORM set_packing_line_cost(v_line, 2250, true, v_accountant);
  PERFORM complete_packing_stage(v_batch, v_manager);
  PERFORM stock_packing_batch(v_batch, v_manager);
END $$;

-- Example October 2026 profit and loss. Synthetic. Not a real month.
-- Retail is recognized on delivery. #9016 is delivered COD with no statement.
-- M-EX-9013 is delivered and returned in the same month. M-EX-9015 is old business.
-- EX-PNL-LEO-9010 is also an approved non-COD expense, so the statement is not
-- added again. The lot-linked printing row is not an operating expense.
DO $$
DECLARE
  v_accountant bigint;
  v_owner bigint;
  v_dispatch bigint;
  v_sku bigint;
  v_lot bigint;
  v_party bigint;
  v_wh bigint;
  v_cash bigint;
  v_mnp bigint;
  v_mnp_account bigint;
  v_leopards bigint;
  v_noncod bigint;
  v_order bigint;
  v_shipment bigint;
  v_statement bigint;
  v_credit bigint;
  v_expense bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM orders WHERE order_no = '#9010') THEN
    RETURN;
  END IF;

  SELECT id INTO v_accountant FROM users WHERE email = 'accountant.placeholder@selection.pk';
  SELECT id INTO v_owner FROM users WHERE email = 'owner.placeholder@selection.pk';
  SELECT id INTO v_dispatch FROM users WHERE email = 'dispatch.placeholder@selection.pk';
  SELECT id INTO v_sku FROM skus WHERE sku_code = 'SEL-9001A';
  SELECT id INTO v_lot FROM production_lots WHERE lot_no = 'L-EX-001';
  SELECT id INTO v_party FROM parties WHERE party_code = 'P-EX-001';
  SELECT id INTO v_wh FROM stock_locations WHERE code = 'WH';
  SELECT id INTO v_cash FROM money_accounts WHERE code = 'CASH';
  SELECT id INTO v_mnp FROM couriers WHERE code = 'mnp';
  SELECT id INTO v_mnp_account FROM courier_accounts WHERE courier_id = v_mnp AND account_no = '18A675';
  SELECT id INTO v_leopards FROM couriers WHERE code = 'leopards';
  SELECT id INTO v_noncod FROM courier_accounts WHERE courier_id = v_leopards AND account_no = '7001';
  IF v_accountant IS NULL OR v_owner IS NULL OR v_dispatch IS NULL OR v_sku IS NULL
     OR v_lot IS NULL OR v_party IS NULL OR v_wh IS NULL OR v_cash IS NULL
     OR v_mnp_account IS NULL OR v_noncod IS NULL
  THEN
    RAISE EXCEPTION 'P&L example seed is missing a user, SKU, lot, party, or courier account';
  END IF;

  INSERT INTO orders (
    order_no, channel, shopify_order_id, external_ref, customer_id,
    ship_name, ship_phone, ship_city, order_date, status,
    sale_amount, advance_received, payment_mode, payment_status, notes, is_old_business
  )
  SELECT
    v.order_no,
    v.channel::order_channel,
    v.shopify_order_id,
    v.external_ref,
    c.id,
    c.name,
    c.phone_norm,
    c.city,
    v.order_date,
    v.status::order_status,
    v.sale_amount,
    v.advance_received,
    v.payment_mode::payment_mode,
    v.payment_status::payment_status,
    'EXAMPLE: P&L October sample',
    v.is_old_business
  FROM (
    VALUES
      ('#9010', 'shopify', 9010010::bigint, NULL::text, '03009001001', DATE '2026-10-05', 'delivered', 10000.00, 0.00, 'cod', 'pending', false),
      ('M-EX-9011', 'whatsapp', NULL::bigint, 'EXAMPLE-PNL-9011', '03009001003', DATE '2026-10-08', 'delivered', 3000.00, 0.00, 'cod', 'pending', false),
      ('M-EX-9012', 'instagram', NULL::bigint, NULL::text, '03009001006', DATE '2026-10-12', 'delivered', 2000.00, 2000.00, 'bank_prepaid', 'paid', false),
      ('M-EX-9013', 'manual', NULL::bigint, NULL::text, '03009001002', DATE '2026-10-15', 'delivered', 1800.00, 0.00, 'cod', 'pending', false),
      ('#9016', 'shopify', 9010016::bigint, NULL::text, '03009001007', DATE '2026-10-22', 'delivered', 2500.00, 0.00, 'cod', 'pending', false),
      ('#9017', 'shopify', 9010017::bigint, NULL::text, '03009001008', DATE '2026-10-25', 'delivered', 4000.00, 4000.00, 'bank_prepaid', 'paid', false),
      ('M-EX-9014', 'reseller', NULL::bigint, NULL::text, '03009001004', DATE '2026-10-18', 'cancelled', 900.00, 0.00, 'cod', 'pending', false),
      ('M-EX-9015', 'manual', NULL::bigint, NULL::text, '03009001005', DATE '2026-10-10', 'delivered', 5000.00, 0.00, 'cod', 'pending', true)
  ) AS v(
    order_no, channel, shopify_order_id, external_ref, phone_norm, order_date, status,
    sale_amount, advance_received, payment_mode, payment_status, is_old_business
  )
  JOIN customers AS c ON c.phone_norm = v.phone_norm;

  INSERT INTO order_lines (
    order_id, line_no, sku_id, sku_text_raw, product_title, qty, unit_price, unit_cost_snapshot
  )
  SELECT o.id, 1, s.id, v.sku_text_raw, 'EXAMPLE: P&L October sample', v.qty, v.unit_price, v.unit_cost
  FROM (
    VALUES
      ('#9010', 'SEL-9001A'::text, NULL::text, 2, 5000.00, 2000.00),
      ('M-EX-9011', 'SEL-9001A', NULL::text, 1, 3000.00, 1200.00),
      ('M-EX-9012', NULL::text, 'EXAMPLE: no cost SKU', 1, 2000.00, NULL::numeric),
      ('M-EX-9013', 'SEL-9001A', NULL::text, 1, 1800.00, 700.00),
      ('#9016', 'SEL-9001A', NULL::text, 1, 2500.00, 800.00),
      ('#9017', 'SEL-9001A', NULL::text, 1, 4000.00, 1500.00),
      ('M-EX-9014', 'SEL-9001A', NULL::text, 1, 900.00, 400.00),
      ('M-EX-9015', 'SEL-9001A', NULL::text, 1, 5000.00, 2000.00)
  ) AS v(order_no, sku_code, sku_text_raw, qty, unit_price, unit_cost)
  JOIN orders AS o ON o.order_no = v.order_no
  LEFT JOIN skus AS s ON s.sku_code = v.sku_code;

  INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_at)
  SELECT o.id, NULL, o.status, 'import', 'EXAMPLE: P&L October sample', v.changed_at
  FROM (
    VALUES
      ('#9010', timestamptz '2026-10-05 11:00:00+05'),
      ('M-EX-9011', timestamptz '2026-10-08 11:00:00+05'),
      ('M-EX-9012', timestamptz '2026-10-12 11:00:00+05'),
      ('M-EX-9013', timestamptz '2026-10-15 11:00:00+05'),
      ('#9016', timestamptz '2026-10-22 11:00:00+05'),
      ('#9017', timestamptz '2026-10-25 11:00:00+05'),
      ('M-EX-9014', timestamptz '2026-10-18 11:00:00+05'),
      ('M-EX-9015', timestamptz '2026-10-10 11:00:00+05')
  ) AS v(order_no, changed_at)
  JOIN orders AS o ON o.order_no = v.order_no;

  SELECT id INTO v_order FROM orders WHERE order_no = 'M-EX-9013';
  INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_at)
  VALUES (
    v_order, 'delivered', 'returned', 'returns_scan',
    'EXAMPLE: P&L October sample', timestamptz '2026-10-20 15:00:00+05'
  );

  PERFORM import_history_shipment(
    (SELECT id FROM orders WHERE order_no = '#9010'),
    'courier', v_mnp, v_mnp_account, '564152690000910', 'DELIVERED', 'delivered',
    false, NULL, v_dispatch, timestamptz '2026-10-05 11:00:00+05', 'Lahore'
  );
  PERFORM import_history_shipment(
    (SELECT id FROM orders WHERE order_no = 'M-EX-9011'),
    'courier', v_mnp, v_mnp_account, '564152690000911', 'DELIVERED', 'delivered',
    false, NULL, v_dispatch, timestamptz '2026-10-08 11:00:00+05', 'Rawalpindi'
  );
  PERFORM import_history_shipment(
    (SELECT id FROM orders WHERE order_no = 'M-EX-9013'),
    'courier', v_mnp, v_mnp_account, '564152690000913', 'RETURNED', 'returned',
    false, NULL, v_dispatch, timestamptz '2026-10-15 11:00:00+05', 'Karachi'
  );
  PERFORM import_history_shipment(
    (SELECT id FROM orders WHERE order_no = '#9016'),
    'courier', v_mnp, v_mnp_account, '564152690000916', 'DELIVERED', 'delivered',
    false, NULL, v_dispatch, timestamptz '2026-10-22 11:00:00+05', 'Lahore'
  );

  INSERT INTO courier_settlements (
    courier_id, courier_account_id, statement_ref, statement_date, courier_status_raw,
    gross_cod_collected, total_charges, total_taxes, total_adjustments, net_payable,
    status, received_confirmed_at, received_confirmed_by, notes, created_by
  ) VALUES (
    v_mnp, v_mnp_account, 'EX-PNL-MP-9010', DATE '2026-10-28', 'paid',
    13000, 680, 50, -100, 12170,
    'received', timestamptz '2026-10-28 12:00:00+05', v_accountant,
    'EXAMPLE: P&L October settlement', v_accountant
  )
  RETURNING id INTO v_statement;

  INSERT INTO settlement_adjustments (settlement_id, component, amount, note)
  VALUES (v_statement, 'ibft_fee', -100, 'EXAMPLE: P&L October IBFT fee');

  SELECT s.id INTO v_shipment FROM shipments AS s WHERE s.courier_id = v_mnp AND s.cn = '564152690000910';
  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, order_ref_raw, line_type,
    cod_collected, delivery_charge, fuel_surcharge, gst, net_amount,
    shipment_id, match_status, matched_by, matched_at, expected_cod, source_key
  ) VALUES (
    v_statement, 1, v_mnp, '564152690000910', '564152690000910', '#9010', 'cod_payment',
    10000, 400, 50, 50, 9500,
    v_shipment, 'matched', v_accountant, timestamptz '2026-10-28 12:00:00+05', 10000,
    'EX-PNL-MP-9010:564152690000910:cod_payment:detail'
  );

  SELECT s.id INTO v_shipment FROM shipments AS s WHERE s.courier_id = v_mnp AND s.cn = '564152690000911';
  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, order_ref_raw, line_type,
    cod_collected, delivery_charge, net_amount,
    shipment_id, match_status, matched_by, matched_at, expected_cod, source_key
  ) VALUES (
    v_statement, 2, v_mnp, '564152690000911', '564152690000911', 'M-EX-9011', 'cod_payment',
    3000, 150, 2850,
    v_shipment, 'matched', v_accountant, timestamptz '2026-10-28 12:00:00+05', 3000,
    'EX-PNL-MP-9010:564152690000911:cod_payment:detail'
  );

  SELECT s.id INTO v_shipment FROM shipments AS s WHERE s.courier_id = v_mnp AND s.cn = '564152690000913';
  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, order_ref_raw, line_type,
    return_charge, net_amount, shipment_id, match_status, matched_by, matched_at, source_key
  ) VALUES (
    v_statement, 3, v_mnp, '564152690000913', '564152690000913', 'M-EX-9013', 'return_charge',
    80, -80, v_shipment, 'matched', v_accountant, timestamptz '2026-10-28 12:00:00+05',
    'EX-PNL-MP-9010:564152690000913:return_charge:detail'
  );

  UPDATE orders SET payment_status = 'remitted' WHERE order_no IN ('#9010', 'M-EX-9011', 'M-EX-9013');

  INSERT INTO courier_settlements (
    courier_id, courier_account_id, statement_ref, statement_date, courier_status_raw,
    gross_cod_collected, total_charges, total_taxes, total_adjustments, net_payable,
    status, notes, created_by
  ) VALUES (
    v_leopards, v_noncod, 'EX-PNL-LEO-9010', DATE '2026-10-21', 'paid',
    0, 300, 0, 0, -300,
    'imported', 'EXAMPLE: P&L October non-COD statement', v_accountant
  )
  RETURNING id INTO v_statement;

  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, line_type,
    delivery_charge, net_amount, match_status, source_key
  ) VALUES (
    v_statement, 1, v_leopards, 'MX7590000910', 'MX7590000910', 'charge_only',
    300, -300, 'unmatched', 'EX-PNL-LEO-9010:MX7590000910:charge_only:detail'
  );

  v_expense := save_expense(
    DATE '2026-10-21', 'COURIER_NONCOD', 300, 'BANK', NULL, 'EXAMPLE Leopards',
    'EXAMPLE: P&L October non-COD', 'EXAMPLE: P&L October non-COD',
    NULL, v_statement, true, v_accountant
  );
  PERFORM approve_expense(v_expense, v_owner);

  INSERT INTO courier_settlements (
    courier_id, courier_account_id, statement_ref, statement_date,
    gross_cod_collected, total_charges, total_taxes, total_adjustments, net_payable,
    status, notes, created_by
  ) VALUES (
    v_mnp, v_mnp_account, 'EX-PNL-VOID-9010', DATE '2026-10-29',
    0, 999, 0, 0, -999,
    'voided', 'EXAMPLE: P&L voided statement', v_accountant
  )
  RETURNING id INTO v_statement;

  INSERT INTO settlement_lines (
    settlement_id, line_no, courier_id, cn_raw, cn_norm, line_type,
    delivery_charge, net_amount, match_status, source_key
  ) VALUES (
    v_statement, 1, v_mnp, '564152690000999', '564152690000999', 'charge_only',
    999, -999, 'unmatched', 'EX-PNL-VOID-9010:564152690000999:charge_only:detail'
  );

  v_expense := record_meta_daily_spend(
    DATE '2026-10-15', 'EXAMPLE-PNL', 1000, 'EXAMPLE: P&L October Meta', v_accountant
  );
  PERFORM approve_expense(v_expense, v_owner);

  v_expense := save_expense(
    DATE '2026-10-01', 'SALARY', 2000, 'BANK', NULL, 'EXAMPLE Staff',
    'EXAMPLE: P&L October salary', 'EXAMPLE: P&L October salary',
    NULL, NULL, true, v_accountant
  );
  PERFORM approve_expense(v_expense, v_owner);

  v_expense := save_expense(
    DATE '2026-10-01', 'RENT', 450, 'BANK', NULL, 'EXAMPLE Landlord',
    'EXAMPLE: P&L October rent', 'EXAMPLE: P&L October rent',
    NULL, NULL, true, v_accountant
  );
  PERFORM approve_expense(v_expense, v_owner);

  v_expense := save_expense(
    DATE '2026-10-11', 'PRINTING_EXTRA', 150, 'CASH', NULL, 'EXAMPLE Printer',
    'EXAMPLE: P&L October printing with no lot', 'EXAMPLE: P&L October printing with no lot',
    NULL, NULL, true, v_accountant
  );
  PERFORM approve_expense(v_expense, v_owner);

  v_expense := save_expense(
    DATE '2026-10-11', 'PRINTING_EXTRA', 400, 'CASH', NULL, 'EXAMPLE Mill',
    'EXAMPLE: P&L October printing on a lot', 'EXAMPLE: P&L October printing on a lot',
    v_lot, NULL, true, v_accountant
  );
  PERFORM approve_expense(v_expense, v_owner);

  PERFORM save_expense(
    DATE '2026-10-19', 'TRANSPORT', 250, 'CASH', NULL, 'EXAMPLE Rickshaw',
    'EXAMPLE: P&L October transport waiting', 'EXAMPLE: P&L October transport waiting',
    NULL, NULL, true, v_accountant
  );
  PERFORM save_expense(
    DATE '2026-10-19', 'MISC', 40, 'CASH', NULL, 'EXAMPLE Shop',
    'EXAMPLE: P&L October draft', 'EXAMPLE: P&L October draft',
    NULL, NULL, false, v_accountant
  );

  v_expense := save_expense(
    DATE '2026-10-03', 'OFFICE', 75, 'CASH', NULL, 'EXAMPLE Shop',
    'EXAMPLE: P&L October voided', 'EXAMPLE: P&L October voided',
    NULL, NULL, true, v_accountant
  );
  PERFORM approve_expense(v_expense, v_owner);
  PERFORM void_expense(v_expense, 'EXAMPLE: P&L October voided', v_owner);

  v_credit := save_party_bill(
    NULL, 'credit_sale', DATE '2026-10-07', v_party, NULL, NULL, 0, NULL,
    'EXAMPLE: P&L October credit sale',
    jsonb_build_array(jsonb_build_object(
      'sku_id', v_sku, 'qty', 2, 'rate', 2450,
      'below_cost_confirmed', false, 'rate_confirmed', true
    )),
    '[]'::jsonb, v_accountant, 'W-EX-9010', NULL, false
  );
  PERFORM save_party_bill(
    NULL, 'cash_sale', DATE '2026-10-16', NULL, 'EXAMPLE Walk-in P&L', NULL, 0, NULL,
    'EXAMPLE: P&L October cash sale',
    jsonb_build_array(jsonb_build_object(
      'sku_id', v_sku, 'qty', 1, 'rate', 2000,
      'below_cost_confirmed', false, 'rate_confirmed', true
    )),
    jsonb_build_array(jsonb_build_object(
      'money_account_id', v_cash, 'amount', 2000, 'is_offset', false
    )),
    v_accountant, 'W-EX-9011', NULL, false
  );
  PERFORM save_party_bill(
    NULL, 'return', DATE '2026-10-18', v_party, NULL, v_credit, 0, NULL,
    'EXAMPLE: P&L October wholesale return',
    jsonb_build_array(jsonb_build_object(
      'sku_id', v_sku, 'qty', 1, 'rate', 2450, 'to_location_id', v_wh,
      'below_cost_confirmed', false, 'rate_confirmed', true
    )),
    '[]'::jsonb, v_accountant, 'W-EX-9012', NULL, false
  );
  PERFORM save_party_bill(
    NULL, 'payment', DATE '2026-10-20', v_party, NULL, NULL, 0, 500,
    'EXAMPLE: P&L October payment',
    '[]'::jsonb,
    jsonb_build_array(jsonb_build_object(
      'money_account_id', v_cash, 'amount', 500, 'is_offset', false
    )),
    v_accountant, 'W-EX-9013', NULL, false
  );
  PERFORM save_party_bill(
    NULL, 'credit_sale', DATE '2026-10-09', v_party, NULL, NULL, 0, NULL,
    'EXAMPLE: P&L October possible duplicate',
    jsonb_build_array(jsonb_build_object(
      'sku_id', v_sku, 'qty', 1, 'rate', 800,
      'below_cost_confirmed', true, 'rate_confirmed', true
    )),
    '[]'::jsonb, v_accountant, 'W-EX-9014', NULL, false, 'possible_duplicate', v_credit
  );
END $$;

-- Example Shopify sync rows. Not a live store. The webhook is already marked
-- processed, so seeding does not apply it again. Variant 90010001 is fake.
UPDATE skus
SET shopify_variant_id = 90010001,
    shopify_inventory_item_id = 90010002
WHERE sku_code = 'SEL-9001A'
  AND (shopify_variant_id IS NULL OR shopify_variant_id = 90010001)
  AND (shopify_inventory_item_id IS NULL OR shopify_inventory_item_id = 90010002);

-- Example stock-push log. Fake Shopify ids. The global switch stays off, so
-- seeding does not send anything. Remove with pnpm db:purge-example.
INSERT INTO shopify_inventory_sync (
  sku_id, shopify_inventory_item_id, shopify_location_id, trigger,
  qty_software_available, qty_sent, status, attempts, not_before, queued_at, sent_at
)
SELECT
  s.id, 90010002, 90010099, 'manual',
  4, 4, 'sent', 1,
  timestamptz '2026-11-02 11:59:00+05',
  timestamptz '2026-11-02 11:59:00+05',
  timestamptz '2026-11-02 12:00:00+05'
FROM skus AS s
WHERE s.sku_code = 'SEL-9001A'
  AND NOT EXISTS (
    SELECT 1 FROM shopify_inventory_sync AS q
    WHERE q.sku_id = s.id AND q.status = 'sent' AND q.shopify_inventory_item_id = 90010002
  );

INSERT INTO shopify_inventory_sync (
  sku_id, shopify_inventory_item_id, shopify_location_id, trigger,
  qty_software_available, status, attempts, last_error, not_before, queued_at
)
SELECT
  s.id, 90010002, 90010099, 'movement',
  4, 'failed', 5, 'EXAMPLE: the fixture store rejected this item',
  timestamptz '2026-11-02 12:10:00+05',
  timestamptz '2026-11-02 12:05:00+05'
FROM skus AS s
WHERE s.sku_code = 'SEL-9001A'
  AND NOT EXISTS (
    SELECT 1 FROM shopify_inventory_sync AS q
    WHERE q.sku_id = s.id AND q.status = 'failed' AND q.last_error LIKE 'EXAMPLE:%'
  );

INSERT INTO shopify_inventory_sync (
  sku_id, shopify_inventory_item_id, trigger, status, not_before, queued_at
)
SELECT
  s.id, 90010002, 'movement', 'pending',
  timestamptz '2026-11-02 12:30:00+05',
  timestamptz '2026-11-02 12:20:00+05'
FROM skus AS s
WHERE s.sku_code = 'SEL-9001A'
  AND NOT EXISTS (
    SELECT 1 FROM shopify_inventory_sync AS q
    WHERE q.sku_id = s.id AND q.status IN ('pending', 'sending')
  );

INSERT INTO shopify_sync_runs (
  kind, since_at, status, orders_read, orders_upserted, orders_unchanged,
  lines_unmatched, orders_error, pages_read, error_summary, finished_at
)
SELECT
  'poll',
  timestamptz '2026-11-01 00:00:00+05',
  'finished',
  1, 0, 1, 0, 0, 1,
  'EXAMPLE: not a real Shopify poll',
  timestamptz '2026-11-02 12:00:00+05'
WHERE NOT EXISTS (
  SELECT 1 FROM shopify_sync_runs WHERE error_summary = 'EXAMPLE: not a real Shopify poll'
);

INSERT INTO shopify_webhook_events (
  webhook_id, topic, shop_domain, payload, processed_at, order_id
)
SELECT
  'example-webhook-9001',
  'orders/updated',
  'example.myshopify.com',
  jsonb_build_object(
    'id', 9001001,
    'admin_graphql_api_id', 'gid://shopify/Order/9001001',
    'name', '#9001',
    'note', 'EXAMPLE: not a real Shopify payload',
    'currency', 'PKR',
    'financial_status', 'paid',
    'fulfillment_status', NULL,
    'tags', '',
    'current_total_price', '4500.00',
    'current_total_discounts', '200.00',
    'payment_gateway_names', jsonb_build_array('manual'),
    'line_items', jsonb_build_array(
      jsonb_build_object(
        'id', 90011001,
        'variant_id', 90010001,
        'title', 'EXAMPLE single-colour suit',
        'quantity', 1,
        'sku', 'SEL-9001A',
        'price', '4700.00',
        'total_discount', '200.00'
      )
    )
  ),
  timestamptz '2026-11-02 12:05:00+05',
  o.id
FROM orders AS o
WHERE o.order_no = '#9001'
ON CONFLICT (webhook_id) DO NOTHING;

-- Example product-sync review and a cancel that arrived after dispatch.
-- Not a live store. #9009 stays Dispatched; the review is the signal to stop the parcel.
INSERT INTO shopify_product_sync_runs (
  status, products_read, variants_read, variants_linked, variants_unchanged,
  variants_unmatched, variants_conflict, rows_error, pages_read, error_summary, finished_at
)
SELECT
  'finished',
  1, 1, 0, 0, 1, 0, 0, 1,
  'EXAMPLE: not a real Shopify product poll',
  timestamptz '2026-11-02 12:10:00+05'
WHERE NOT EXISTS (
  SELECT 1 FROM shopify_product_sync_runs WHERE error_summary = 'EXAMPLE: not a real Shopify product poll'
);

INSERT INTO shopify_variant_reviews (
  shopify_product_id, shopify_variant_id, shopify_inventory_item_id,
  product_title, variant_title, sku_text, sku_norm
) VALUES (
  90019001,
  90019002,
  90019003,
  'EXAMPLE: chiffon not in the SKU list',
  'EXAMPLE: colour blue',
  'SEL-9099Z',
  'SEL-9099Z'
)
ON CONFLICT (shopify_variant_id) DO NOTHING;

INSERT INTO shopify_cancel_reviews (order_id, shopify_order_id, kept_status, cancelled_at)
SELECT o.id, o.shopify_order_id, o.status, timestamptz '2026-11-20 09:00:00+05'
FROM orders AS o
WHERE o.order_no = '#9009'
  AND o.status IN ('dispatched', 'delivered', 'returned')
  AND o.shopify_order_id IS NOT NULL
ON CONFLICT (order_id) DO NOTHING;

-- Example tracking inbox. No courier was called. The wording is not in the verified map.
INSERT INTO shipment_tracking_events (
  shipment_id, event_at, courier_status_raw, mapped_status, location, source, event_key, recorded_by
)
SELECT
  s.id,
  timestamptz '2026-11-12 11:00:00+05',
  'Hub scan pending review',
  NULL,
  'Lahore',
  'api',
  'example:m-9001:hub-scan',
  u.id
FROM shipments AS s
JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
JOIN orders AS o ON o.id = so.order_id
JOIN users AS u ON u.email = 'dispatch.placeholder@selection.pk'
WHERE o.order_no = 'M-9001'
  AND NOT EXISTS (
    SELECT 1 FROM shipment_tracking_events AS e WHERE e.event_key = 'example:m-9001:hub-scan'
  );

INSERT INTO courier_status_reviews (
  courier_id, courier_status_raw, sample_cn, sample_shipment_id, notes
)
SELECT
  c.id,
  'Hub scan pending review',
  s.cn,
  s.id,
  'EXAMPLE: wording was not in courier_status_map'
FROM couriers AS c
JOIN shipments AS s ON s.courier_id = c.id
JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
JOIN orders AS o ON o.id = so.order_id
WHERE c.code = 'leopards'
  AND o.order_no = 'M-9001'
  AND NOT EXISTS (
    SELECT 1
    FROM courier_status_reviews AS r
    WHERE r.courier_id = c.id
      AND r.status_norm = 'hub scan pending review'
  );

UPDATE shipments AS s
SET last_tracking_sync_at = timestamptz '2026-11-12 11:05:00+05'
FROM shipment_orders AS so
JOIN orders AS o ON o.id = so.order_id
WHERE so.shipment_id = s.id
  AND o.order_no = 'M-9001'
  AND s.last_tracking_sync_at IS NULL;

INSERT INTO courier_tracking_sync_runs (
  started_at, finished_at, status, trigger, shipments_considered, events_inserted,
  events_duplicate, unknown_statuses, http_calls, accounts_skipped, error_summary, notes
)
SELECT
  timestamptz '2026-11-12 11:05:00+05',
  timestamptz '2026-11-12 11:05:00+05',
  'finished',
  'cli',
  1, 1, 0, 1, 0, 0,
  'EXAMPLE: tracking sync did not call a courier',
  'EXAMPLE: tracking sync did not call a courier'
WHERE NOT EXISTS (
  SELECT 1 FROM courier_tracking_sync_runs
  WHERE notes = 'EXAMPLE: tracking sync did not call a courier'
);

INSERT INTO courier_tracking_sync_accounts (
  run_id, courier_account_id, status, shipments_picked, events_inserted,
  events_duplicate, unknown_statuses, http_calls, error_summary, started_at, finished_at
)
SELECT
  r.id,
  a.id,
  'finished',
  1, 1, 0, 1, 0,
  'EXAMPLE: tracking sync did not call a courier',
  r.started_at,
  r.finished_at
FROM courier_tracking_sync_runs AS r
JOIN couriers AS c ON c.code = 'leopards'
JOIN courier_accounts AS a ON a.courier_id = c.id AND a.account_no = '203628'
WHERE r.notes = 'EXAMPLE: tracking sync did not call a courier'
  AND NOT EXISTS (
    SELECT 1 FROM courier_tracking_sync_accounts AS s WHERE s.run_id = r.id
  );

INSERT INTO courier_api_calls (
  courier_account_id, action, request_summary, response_summary, ok, called_by
)
SELECT
  a.id,
  'book',
  'EXAMPLE: POST courier.test/book order=#9001 cod=0.00. No courier was called.',
  'EXAMPLE: not a live response',
  false,
  u.id
FROM courier_accounts AS a
JOIN couriers AS c ON c.id = a.courier_id AND c.code = 'leopards' AND a.account_no = '203628'
JOIN users AS u ON u.email = 'dispatch.placeholder@selection.pk'
WHERE NOT EXISTS (
  SELECT 1 FROM courier_api_calls
  WHERE request_summary = 'EXAMPLE: POST courier.test/book order=#9001 cod=0.00. No courier was called.'
);
