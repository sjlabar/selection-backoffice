-- Import runs (10, Part A), Phase 1 step 6.
-- Plain Postgres. No extensions. The importer reads a local CSV or XLSX export.
-- It does not connect to Google Sheets, Shopify, or a courier portal.
--
-- import_runs is one run of one source file. dry_run is the default: the run
-- row holds the report, and business tables are left untouched.
-- import_row_links remembers which source key became which row, and the hash
-- of the source cells, so a second run can tell unchanged from changed.
-- import_review_items is the review list for issues that have no queue of
-- their own (duplicate rows, mixed colour numbers, a cost that cannot be
-- stored, a row that changed since the last import). sku_review_queue stays
-- the queue for SKU text that is blank, "SKU missing", or the wrong shape.
--
-- History imports do not post stock_movements. Quantity on the SKU sheet is
-- for the later opening-stock import.
--
-- Left out on purpose (later chunks): orders, shipments, returns, courier
-- payments, parties, expenses, production, and opening stock.

CREATE TYPE import_area AS ENUM (
  'skus_products',
  'orders',
  'opening_stock',
  'shipments',
  'returns',
  'courier_payments',
  'expenses',
  'parties_bills',
  'production'
);

CREATE TYPE import_mode AS ENUM ('dry_run', 'apply');
CREATE TYPE import_run_status AS ENUM ('running', 'finished', 'failed');

CREATE TABLE import_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  area import_area NOT NULL,
  source_name text NOT NULL,
  source_file_id text,
  source_sha256 text NOT NULL,
  snapshot_taken_at timestamptz NOT NULL,
  mode import_mode NOT NULL DEFAULT 'dry_run',
  status import_run_status NOT NULL DEFAULT 'running',

  rows_read integer NOT NULL DEFAULT 0,
  rows_imported integer NOT NULL DEFAULT 0,
  rows_unchanged integer NOT NULL DEFAULT 0,
  rows_changed integer NOT NULL DEFAULT 0,
  rows_to_review integer NOT NULL DEFAULT 0,
  rows_error integer NOT NULL DEFAULT 0,
  dry_run_report jsonb,
  error_summary text,

  started_by bigint REFERENCES users (id),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,

  CONSTRAINT import_runs_source_name_not_blank CHECK (btrim(source_name) <> ''),
  CONSTRAINT import_runs_sha256_hex CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT import_runs_counts CHECK (
    rows_read >= 0
    AND rows_imported >= 0
    AND rows_unchanged >= 0
    AND rows_changed >= 0
    AND rows_to_review >= 0
    AND rows_error >= 0
  ),
  CONSTRAINT import_runs_finished CHECK (status = 'running' OR finished_at IS NOT NULL)
);

CREATE INDEX import_runs_area_idx ON import_runs (area, started_at DESC);

COMMENT ON TABLE import_runs IS
  'One importer run for one local export. Dry run writes this report and nothing in the business tables.';
COMMENT ON COLUMN import_runs.source_file_id IS
  'Local path of the dated copy. Not a Google Drive id and not a live sheet.';
COMMENT ON COLUMN import_runs.rows_unchanged IS
  'Already imported earlier with the same source key and the same content.';
COMMENT ON COLUMN import_runs.rows_changed IS
  'Already imported earlier, content differs. Listed for a person; the stored row is left as it is.';
COMMENT ON COLUMN import_runs.dry_run_report IS
  'Counts per check and totals, so the source can be compared before apply writes anything.';

CREATE TABLE import_row_links (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_run_id bigint NOT NULL REFERENCES import_runs (id),
  source_name text NOT NULL,
  source_key text NOT NULL,
  target_table text NOT NULL,
  target_id bigint NOT NULL,
  content_sha256 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT import_row_links_key UNIQUE (source_name, source_key, target_table),
  CONSTRAINT import_row_links_source_not_blank CHECK (
    btrim(source_name) <> '' AND btrim(source_key) <> '' AND btrim(target_table) <> ''
  ),
  CONSTRAINT import_row_links_sha256_hex CHECK (content_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE INDEX import_row_links_run_idx ON import_row_links (import_run_id);

COMMENT ON TABLE import_row_links IS
  'Which source key became which row. The content hash detects a change on the next run.';

CREATE TYPE import_review_status AS ENUM ('open', 'imported_as_is', 'fixed_and_imported', 'skipped');

CREATE TABLE import_review_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_run_id bigint REFERENCES import_runs (id),
  area import_area NOT NULL,
  issue_code text NOT NULL,
  source_name text NOT NULL,
  source_key text NOT NULL,
  raw_values jsonb,
  detail text,
  status import_review_status NOT NULL DEFAULT 'open',
  resolution_note text,
  resolved_by bigint REFERENCES users (id),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT import_review_items_key UNIQUE (area, issue_code, source_name, source_key),
  CONSTRAINT import_review_items_text_not_blank CHECK (
    btrim(issue_code) <> '' AND btrim(source_name) <> '' AND btrim(source_key) <> ''
  ),
  CONSTRAINT import_review_items_resolved CHECK (status = 'open' OR resolved_at IS NOT NULL)
);

CREATE INDEX import_review_items_open_idx
  ON import_review_items (area, status)
  WHERE status = 'open';

COMMENT ON TABLE import_review_items IS
  'Review rows that no existing queue covers. sku_review_queue, stock_opening_review, and the other queues stay as they are.';
