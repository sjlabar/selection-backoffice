-- SKU master screens and in-app courier statement upload.
-- Parallel PRs keep 028–031. This file is 032.
--
-- selling_price is optional list price on a SKU. Cost stays in sku_cost_history.
-- settlement_upload_previews holds the uploaded bytes and the dry-run inputs so
-- apply uses exactly what was previewed. Hostinger shared hosting has no
-- persistent local disk for that file.

ALTER TABLE skus
  ADD COLUMN selling_price numeric(12, 2);

ALTER TABLE skus
  ADD CONSTRAINT skus_selling_price_nonneg CHECK (selling_price IS NULL OR selling_price >= 0);

COMMENT ON COLUMN skus.selling_price IS
  'Optional selling price in PKR. Not cost. Cost stays in sku_cost_history.';

INSERT INTO permissions (code, description) VALUES
  ('edit_products', 'Create a SKU, add a colour, and edit descriptive fields. Owner and Manager.')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, 'edit_products'
FROM roles AS r
WHERE r.code IN ('owner', 'manager')
ON CONFLICT DO NOTHING;

CREATE TABLE settlement_upload_previews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token text NOT NULL,
  file_name text NOT NULL,
  file_bytes bytea NOT NULL,
  file_sha256 text NOT NULL,
  inputs jsonb NOT NULL,
  report jsonb,
  error_summary text,
  dry_run_id bigint REFERENCES import_runs (id),
  created_by bigint NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  apply_started_at timestamptz,
  applied_at timestamptz,
  apply_run_id bigint REFERENCES import_runs (id),
  settlement_id bigint REFERENCES courier_settlements (id),

  CONSTRAINT settlement_upload_previews_token_key UNIQUE (token),
  CONSTRAINT settlement_upload_previews_token_shape CHECK (token ~ '^[0-9a-f]{32}$'),
  CONSTRAINT settlement_upload_previews_name CHECK (btrim(file_name) <> ''),
  CONSTRAINT settlement_upload_previews_sha CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT settlement_upload_previews_size CHECK (
    octet_length(file_bytes) > 0 AND octet_length(file_bytes) <= 8000000
  )
);

CREATE INDEX settlement_upload_previews_created_idx
  ON settlement_upload_previews (created_by, created_at DESC);

COMMENT ON TABLE settlement_upload_previews IS
  'One uploaded courier statement held for dry-run preview. Apply reads these bytes and inputs, not a second upload.';
