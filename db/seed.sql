-- Example products and SKUs only. Not the stock sheet, not Shopify.
-- Every example row is marked with a note or raw_text starting "EXAMPLE:".
-- Codes use the 9000 range so they do not collide with real Selection.pk codes.
-- Re-running inserts nothing new (ON CONFLICT DO NOTHING). It does not overwrite.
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
