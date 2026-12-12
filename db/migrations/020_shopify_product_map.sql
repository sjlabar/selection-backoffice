-- Shopify product sync, SKU mapping, and cancel-after-dispatch review.
-- Plain Postgres. No extensions. Nothing here calls Shopify.
--
-- `pnpm shopify:sync-products` only sends GraphQL queries. A variant is
-- linked when its SKU text matches skus.sku_code or sku_aliases.alias_norm.
-- A miss is a row in shopify_variant_reviews. No product and no SKU is created.
-- Stock is not pushed.
--
-- A Shopify cancel of a Dispatched, Delivered, or Returned order does not
-- change orders.status. shopify_cancel_reviews is the row the team resolves
-- after they stop or receive the parcel.

INSERT INTO permissions (code, description) VALUES (
  'edit_shopify_sync',
  'Link a Shopify variant or order line to an existing SKU, and resolve a cancel-after-dispatch review. Owner and Manager.'
);

INSERT INTO role_permissions (role_id, permission_code)
SELECT id, 'edit_shopify_sync' FROM roles WHERE code IN ('owner', 'manager');

UPDATE permissions
SET description = 'See Shopify sync runs, webhook events, unmatched lines, variant reviews, and cancel-after-dispatch reviews. Owner and Manager.'
WHERE code = 'view_shopify_sync';

CREATE TABLE shopify_product_sync_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status text NOT NULL DEFAULT 'running',
  products_read integer NOT NULL DEFAULT 0,
  variants_read integer NOT NULL DEFAULT 0,
  variants_linked integer NOT NULL DEFAULT 0,
  variants_unchanged integer NOT NULL DEFAULT 0,
  variants_unmatched integer NOT NULL DEFAULT 0,
  variants_conflict integer NOT NULL DEFAULT 0,
  rows_error integer NOT NULL DEFAULT 0,
  pages_read integer NOT NULL DEFAULT 0,
  error_summary text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,

  CONSTRAINT shopify_product_sync_runs_status_check CHECK (status IN ('running', 'finished', 'failed')),
  CONSTRAINT shopify_product_sync_runs_counts CHECK (
    products_read >= 0
    AND variants_read >= 0
    AND variants_linked >= 0
    AND variants_unchanged >= 0
    AND variants_unmatched >= 0
    AND variants_conflict >= 0
    AND rows_error >= 0
    AND pages_read >= 0
  ),
  CONSTRAINT shopify_product_sync_runs_finished CHECK (status = 'running' OR finished_at IS NOT NULL),
  CONSTRAINT shopify_product_sync_runs_error_not_blank CHECK (
    error_summary IS NULL OR btrim(error_summary) <> ''
  )
);

CREATE INDEX shopify_product_sync_runs_started_idx
  ON shopify_product_sync_runs (started_at DESC, id DESC);

COMMENT ON TABLE shopify_product_sync_runs IS
  'One read-only Shopify product poll. It does not push stock and does not create a SKU.';

CREATE TABLE shopify_variant_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shopify_product_id bigint NOT NULL,
  shopify_variant_id bigint NOT NULL,
  shopify_inventory_item_id bigint,
  product_title text,
  variant_title text,
  sku_text text,
  sku_norm text,
  status text NOT NULL DEFAULT 'open',
  conflict_note text,
  resolved_sku_id bigint REFERENCES skus (id),
  resolved_by bigint REFERENCES users (id),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT shopify_variant_reviews_variant_key UNIQUE (shopify_variant_id),
  CONSTRAINT shopify_variant_reviews_status_check CHECK (status IN ('open', 'mapped')),
  CONSTRAINT shopify_variant_reviews_sku_text_not_blank CHECK (
    sku_text IS NULL OR btrim(sku_text) <> ''
  ),
  CONSTRAINT shopify_variant_reviews_conflict_not_blank CHECK (
    conflict_note IS NULL OR btrim(conflict_note) <> ''
  ),
  CONSTRAINT shopify_variant_reviews_resolved CHECK (
    (
      status = 'open'
      AND resolved_sku_id IS NULL
      AND resolved_at IS NULL
      AND resolved_by IS NULL
    )
    OR (
      status = 'mapped'
      AND resolved_sku_id IS NOT NULL
      AND resolved_at IS NOT NULL
    )
  )
);

CREATE INDEX shopify_variant_reviews_open_idx
  ON shopify_variant_reviews (created_at, id)
  WHERE status = 'open';

CREATE TRIGGER shopify_variant_reviews_set_updated_at
  BEFORE UPDATE ON shopify_variant_reviews
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE shopify_variant_reviews IS
  'A Shopify variant whose SKU text matched no SKU or alias, or whose link would overwrite a different variant. Mapping picks an existing SKU. No SKU is created.';

CREATE TABLE shopify_cancel_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES orders (id),
  shopify_order_id bigint NOT NULL,
  kept_status order_status NOT NULL,
  cancelled_at timestamptz,
  status text NOT NULL DEFAULT 'open',
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_by bigint REFERENCES users (id),
  resolved_at timestamptz,

  CONSTRAINT shopify_cancel_reviews_order_key UNIQUE (order_id),
  CONSTRAINT shopify_cancel_reviews_status_check CHECK (status IN ('open', 'resolved')),
  CONSTRAINT shopify_cancel_reviews_kept_status_check CHECK (
    kept_status IN ('dispatched', 'delivered', 'returned')
  ),
  CONSTRAINT shopify_cancel_reviews_resolved CHECK (
    (status = 'open' AND resolved_at IS NULL AND resolved_by IS NULL)
    OR (status = 'resolved' AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL)
  )
);

CREATE INDEX shopify_cancel_reviews_open_idx
  ON shopify_cancel_reviews (opened_at, id)
  WHERE status = 'open';

COMMENT ON TABLE shopify_cancel_reviews IS
  'Shopify cancelled an order that was already Dispatched, Delivered, or Returned. orders.status stays. The team stops or receives the parcel, then marks this row resolved.';
COMMENT ON COLUMN shopify_cancel_reviews.kept_status IS
  'orders.status at the time Shopify cancelled. Resolving the row does not change it.';
