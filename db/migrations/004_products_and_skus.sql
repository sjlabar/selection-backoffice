-- Products, SKUs, aliases, cost history, and the SKU review queue (03).
-- Plain Postgres 15+ (UNIQUE NULLS NOT DISTINCT). Tested on Postgres 17.
--
-- Not created yet, on purpose:
--   sku_review_order_lines  needs order_lines (step 2)
--   production_lots         sku_cost_history.production_lot_id has no FK until then

CREATE TYPE sku_status AS ENUM ('active', 'discontinued');
CREATE TYPE sku_alias_source AS ENUM (
  'orders_sheet',
  'manual_orders_sheet',
  'wholesale_sheet',
  'shopify',
  'stock_sheet',
  'other'
);
CREATE TYPE sku_review_reason AS ENUM ('not_in_sku_master', 'blank_or_missing', 'bad_format');
CREATE TYPE sku_review_status AS ENUM ('open', 'mapped', 'created_sku', 'ignored');

-- Sheet text → match key. Same steps as src/lib/sku.ts (kept in lockstep by a test):
-- trim, upper case, drop a leading apostrophe, remove spaces around hyphens,
-- collapse inner whitespace, drop trailing ASCII punctuation, trim again.
CREATE FUNCTION normalize_sku_text(raw text) RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $$
  SELECT btrim(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(upper(btrim(raw)), '^''+', ''),
          '[[:space:]]*-[[:space:]]*',
          '-',
          'g'
        ),
        '[[:space:]]+',
        ' ',
        'g'
      ),
      '[!"#$%&''()*+,./:;<=>?@\[\\\]^_`{|}~-]+$',
      ''
    )
  );
$$;

CREATE TABLE products (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_code text NOT NULL,
  design_code text,
  product_type text NOT NULL DEFAULT 'unstitched',
  name text,
  shopify_product_id bigint,
  status sku_status NOT NULL DEFAULT 'active',
  is_legacy_code boolean NOT NULL DEFAULT false,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT products_product_code_key UNIQUE (product_code),
  CONSTRAINT products_product_code_format CHECK (
    product_code ~ '^(SEL|S[0-9]{2})-[0-9]{2,4}[A-Z]$'
  ),
  CONSTRAINT products_design_code_format CHECK (
    design_code IS NULL OR design_code ~ '^(SEL|S[0-9]{2})-[0-9]{2,4}$'
  ),
  CONSTRAINT products_design_code_matches CHECK (
    design_code IS NULL OR product_code ~ ('^' || design_code || '[A-Z]$')
  ),
  -- Spec check allowed is_legacy_code on a SEL- row. Tightened so the flag is
  -- true only for imported S##- codes, which is what the column comment says.
  CONSTRAINT products_new_code_sel_prefix CHECK (
    (product_code LIKE 'SEL-%' AND NOT is_legacy_code)
    OR (is_legacy_code AND product_code ~ '^S[0-9]{2}-')
  ),
  CONSTRAINT products_product_type_check CHECK (product_type IN ('unstitched', 'stitched')),
  CONSTRAINT products_shopify_id_key UNIQUE (shopify_product_id)
);

CREATE TRIGGER products_set_updated_at
  BEFORE UPDATE ON products
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE products IS
  'Full code including the letter, without the trailing colour number. S10-67A and S10-67B are different products.';
COMMENT ON COLUMN products.design_code IS
  'Optional grouping only (S10-67 groups S10-67A and S10-67B). Not its own table.';
COMMENT ON COLUMN products.is_legacy_code IS
  'True only for imported S##- products. New products are SEL-.';

CREATE TABLE skus (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id bigint NOT NULL REFERENCES products (id),
  sku_code text NOT NULL,
  colour_no smallint,
  size_code text,
  shopify_variant_id bigint,
  shopify_inventory_item_id bigint,
  shopify_stock_sync_enabled boolean NOT NULL DEFAULT true,
  barcode text,
  status sku_status NOT NULL DEFAULT 'active',
  is_legacy_code boolean NOT NULL DEFAULT false,
  notes text,
  created_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT skus_sku_code_key UNIQUE (sku_code),
  CONSTRAINT skus_sku_code_format CHECK (
    sku_code ~ '^(SEL|S[0-9]{2})-[0-9]{2,4}[A-Z](-[0-9]{1,2})?$'
  ),
  -- 1–2 digits, matching the sku_code pattern. 0 is not a colour.
  CONSTRAINT skus_colour_no_positive CHECK (
    colour_no IS NULL OR (colour_no >= 1 AND colour_no <= 99)
  ),
  CONSTRAINT skus_shopify_variant_key UNIQUE (shopify_variant_id),
  CONSTRAINT skus_barcode_key UNIQUE (barcode),
  CONSTRAINT skus_new_code_sel_prefix CHECK (
    (sku_code LIKE 'SEL-%' AND NOT is_legacy_code)
    OR (is_legacy_code AND sku_code ~ '^S[0-9]{2}-')
  ),
  -- NULLS NOT DISTINCT: one no-colour SKU per product, and one SKU per colour + size.
  CONSTRAINT skus_product_colour_size_key UNIQUE NULLS NOT DISTINCT (product_id, colour_no, size_code)
);

CREATE INDEX skus_product_id_idx ON skus (product_id);

CREATE TRIGGER skus_set_updated_at
  BEFORE UPDATE ON skus
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE skus IS
  'Sellable code: product plus optional colour number. No stock quantity and no current-cost column.';
COMMENT ON COLUMN skus.colour_no IS
  'Trailing colour number. NULL means the product has a single colour and the SKU code has no suffix.';
COMMENT ON COLUMN skus.size_code IS
  'Placeholder for stitched sizes. Format is not decided. Unstitched SKUs must stay NULL.';
COMMENT ON COLUMN skus.shopify_stock_sync_enabled IS
  'Per-SKU switch. The global switch is app_settings.shopify_inventory_sync_enabled and is off.';

-- sku_code must be product_code, or product_code || '-' || colour_no.
-- Unstitched products cannot carry a size. A canonical code cannot also be an alias.
CREATE FUNCTION skus_enforce_code_rules() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  product_code text;
  product_type text;
  expected text;
BEGIN
  SELECT p.product_code, p.product_type
    INTO product_code, product_type
  FROM products AS p
  WHERE p.id = NEW.product_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sku % has no product', NEW.sku_code;
  END IF;

  IF product_type = 'unstitched' AND NEW.size_code IS NOT NULL THEN
    RAISE EXCEPTION 'unstitched SKU % cannot have a size_code', NEW.sku_code;
  END IF;

  IF NEW.colour_no IS NULL THEN
    expected := product_code;
  ELSE
    expected := product_code || '-' || NEW.colour_no::text;
  END IF;

  IF NEW.sku_code <> expected THEN
    RAISE EXCEPTION 'sku_code % does not match product % and colour %',
      NEW.sku_code, product_code, NEW.colour_no;
  END IF;

  IF EXISTS (SELECT 1 FROM sku_aliases AS a WHERE a.alias_norm = NEW.sku_code) THEN
    RAISE EXCEPTION 'sku_code % is already an alias', NEW.sku_code;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER skus_enforce_code_rules
  BEFORE INSERT OR UPDATE ON skus
  FOR EACH ROW
  EXECUTE FUNCTION skus_enforce_code_rules();

-- Code, type, and legacy flag define the SKU. Refuse those edits while SKUs exist
-- so the trigger above cannot be bypassed by rewriting the parent row.
CREATE FUNCTION products_reject_identity_change_with_skus() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (
    NEW.product_code IS DISTINCT FROM OLD.product_code
    OR NEW.product_type IS DISTINCT FROM OLD.product_type
    OR NEW.is_legacy_code IS DISTINCT FROM OLD.is_legacy_code
  ) AND EXISTS (SELECT 1 FROM skus WHERE product_id = NEW.id) THEN
    RAISE EXCEPTION 'product % still has SKUs; change the SKUs first', OLD.product_code;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER products_reject_identity_change_with_skus
  BEFORE UPDATE ON products
  FOR EACH ROW
  EXECUTE FUNCTION products_reject_identity_change_with_skus();

CREATE TABLE sku_aliases (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku_id bigint NOT NULL REFERENCES skus (id),
  alias_text text NOT NULL,
  alias_norm text NOT NULL,
  source sku_alias_source NOT NULL DEFAULT 'other',
  approved_by bigint REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT sku_aliases_norm_key UNIQUE (alias_norm),
  CONSTRAINT sku_aliases_text_not_blank CHECK (btrim(alias_text) <> ''),
  CONSTRAINT sku_aliases_norm_not_blank CHECK (btrim(alias_norm) <> '')
);

CREATE INDEX sku_aliases_sku_id_idx ON sku_aliases (sku_id);

CREATE FUNCTION sku_aliases_reject_canonical() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM skus AS s WHERE s.sku_code = NEW.alias_norm) THEN
    RAISE EXCEPTION 'alias_norm % equals a canonical sku_code', NEW.alias_norm;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sku_aliases_reject_canonical
  BEFORE INSERT OR UPDATE ON sku_aliases
  FOR EACH ROW
  EXECUTE FUNCTION sku_aliases_reject_canonical();

COMMENT ON TABLE sku_aliases IS
  'Old spellings used only to match imported text. One normalised alias points at one SKU.';

CREATE TABLE sku_cost_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku_id bigint NOT NULL REFERENCES skus (id),
  unit_cost numeric(12, 2) NOT NULL,
  effective_from date NOT NULL,
  source text NOT NULL DEFAULT 'manual',
  production_lot_id bigint,
  changed_by bigint REFERENCES users (id),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT sku_cost_history_sku_from_key UNIQUE (sku_id, effective_from),
  CONSTRAINT sku_cost_history_nonneg CHECK (unit_cost >= 0),
  CONSTRAINT sku_cost_history_source_check CHECK (
    source IN ('manual', 'import_stock_sheet', 'production_lot')
  )
);

CREATE INDEX sku_cost_history_lookup_idx ON sku_cost_history (sku_id, effective_from DESC);

CREATE TRIGGER sku_cost_history_append_only
  BEFORE UPDATE OR DELETE ON sku_cost_history
  FOR EACH ROW
  EXECUTE FUNCTION reject_append_only_mutation();

COMMENT ON TABLE sku_cost_history IS
  'Append-only cost per SKU. A change is a new effective_from. Current cost is the view sku_current_cost.';
COMMENT ON COLUMN sku_cost_history.production_lot_id IS
  'Set when source is production_lot. Foreign key arrives with production_lots.';

CREATE VIEW sku_current_cost AS
SELECT DISTINCT ON (sku_id)
  sku_id,
  unit_cost,
  effective_from
FROM sku_cost_history
ORDER BY sku_id, effective_from DESC;

COMMENT ON VIEW sku_current_cost IS
  'Latest cost row per SKU. Owner-only in the UI once logins exist.';

-- Review flag, not a hard block: a product should not have both a no-number SKU
-- and numbered colours (stock sheet conflict SEL-1020C). Import may keep both.
CREATE VIEW sku_mixed_colour_numbering AS
SELECT p.product_code
FROM products AS p
JOIN skus AS s ON s.product_id = p.id
GROUP BY p.product_code
HAVING bool_or(s.colour_no IS NULL) AND bool_or(s.colour_no IS NOT NULL);

COMMENT ON VIEW sku_mixed_colour_numbering IS
  'Products that have both a single-colour SKU and numbered colour SKUs.';

CREATE TABLE sku_review_queue (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  raw_text text NOT NULL,
  raw_norm text NOT NULL,
  source sku_alias_source NOT NULL,
  reason sku_review_reason NOT NULL,
  status sku_review_status NOT NULL DEFAULT 'open',
  resolved_sku_id bigint REFERENCES skus (id),
  resolved_by bigint REFERENCES users (id),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT sku_review_queue_norm_key UNIQUE (raw_norm, source),
  CONSTRAINT sku_review_text_not_blank CHECK (btrim(raw_text) <> ''),
  CONSTRAINT sku_review_resolved CHECK (
    status = 'open'
    OR status = 'ignored'
    OR resolved_sku_id IS NOT NULL
  )
);

CREATE INDEX sku_review_queue_open_idx
  ON sku_review_queue (created_at, id)
  WHERE status = 'open';

COMMENT ON TABLE sku_review_queue IS
  'SKU texts that did not match the master. Import never auto-creates a SKU (03 D3).';
