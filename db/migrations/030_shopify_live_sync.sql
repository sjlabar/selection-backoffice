-- Live Shopify order polling. Plain Postgres. No extensions.
-- History is imported from the sheet first. Automatic order polling stays
-- idle until shopify_order_cutover_at is set. A pre-cutover Shopify order is
-- never inserted. Updates after cutover still apply when that order is
-- already stored.
--
-- The 24-hour Admin API token is kept in process memory only. This migration
-- does not store a token, a client secret, or a cron secret.

INSERT INTO app_settings (key, value, description) VALUES
  (
    'shopify_order_cutover_at',
    '',
    'ISO timestamp. Automatic order polling does nothing until this is set. A Shopify order created before this instant is never inserted. Updates after this instant still apply to a pre-cutover order that is already stored. Set it on /shopify after the history import.'
  ),
  (
    'shopify_order_poll_overlap_minutes',
    '30',
    'Incremental order polling starts this many minutes before the last successful run, so a late update is not missed.'
  );

COMMENT ON COLUMN shopify_sync_runs.since_at IS
  'updated_at lower bound sent to the Admin API. Incremental polls resume from the last successful run, minus the overlap, and never go before the cutover start.';

UPDATE permissions
SET description = 'Run a Shopify order or product poll, check the store connection, link a variant or order line to an existing SKU, resolve a cancel-after-dispatch review, and set the order-sync cutover. Owner and Manager.'
WHERE code = 'edit_shopify_sync';
