-- Skipped Shopify order errors. Plain Postgres. No extensions.
-- One bad order does not stop the poll. Each skip is stored with the order
-- number and the reason so /shopify can list it. Nothing here calls Shopify.

CREATE TABLE shopify_sync_order_errors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES shopify_sync_runs (id),
  order_no text,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT shopify_sync_order_errors_reason_not_blank CHECK (btrim(reason) <> ''),
  CONSTRAINT shopify_sync_order_errors_order_no_not_blank CHECK (
    order_no IS NULL OR btrim(order_no) <> ''
  )
);

CREATE INDEX shopify_sync_order_errors_run_idx
  ON shopify_sync_order_errors (run_id, id);

CREATE INDEX shopify_sync_order_errors_created_idx
  ON shopify_sync_order_errors (created_at DESC, id DESC);

COMMENT ON TABLE shopify_sync_order_errors IS
  'One Shopify order the poll could not apply. The rest of the page still runs.';

UPDATE app_settings
SET description = 'ISO timestamp. Automatic order polling does nothing until this is set. A Shopify order created before this instant is never inserted. Updates after this instant still apply to a pre-cutover order that is already stored. Set it on /shopify after the history import.'
WHERE key = 'shopify_order_cutover_at';
