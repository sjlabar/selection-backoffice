-- One-way stock push (04 section 6). Software sets Shopify available.
-- Plain Postgres. No extensions. This file does not call Shopify and stores no token.
--
-- The worker is `pnpm shopify:push-stock`. Dry run is the default.
-- `--apply` sends inventorySetQuantities for SHOPIFY_LOCATION_ID.
-- The global switch stays off until opening-stock review is clear.

COMMENT ON TABLE shopify_inventory_sync IS
  'Queue and log for the one-way stock push. Open rows are pending or sending. Sent, failed, skipped, and superseded rows are the history. The worker sets Shopify available. It stores no token.';

ALTER TABLE shopify_inventory_sync
  ADD COLUMN claimed_at timestamptz;

COMMENT ON COLUMN shopify_inventory_sync.claimed_at IS
  'When a worker claimed this row to send. A sending row older than 15 minutes goes back to pending.';

INSERT INTO app_settings (key, value, description) VALUES
  (
    'shopify_sync_max_attempts',
    '5',
    'A stock push that keeps failing is marked failed after this many tries.'
  ),
  (
    'shopify_inventory_last_reconcile_at',
    '',
    'When the stock push last compared linked SKUs with Shopify. Empty until the first reconcile.'
  );

UPDATE permissions
SET description = 'See Shopify order sync, product sync, and the stock-push queue. Owner and Manager.'
WHERE code = 'view_shopify_sync';

UPDATE permissions
SET description = 'Link a Shopify variant or order line, resolve a cancel review, and turn the stock push on or off. Owner and Manager.'
WHERE code = 'edit_shopify_sync';

-- Turning the global switch on queues one push per linked SKU.
-- The quantity is still computed when the row is sent.
CREATE FUNCTION app_settings_queue_shopify_on_enable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_sku bigint;
BEGIN
  IF NEW.key IS DISTINCT FROM 'shopify_inventory_sync_enabled'
    OR NEW.value IS DISTINCT FROM 'true'
    OR OLD.value IS NOT DISTINCT FROM 'true'
  THEN
    RETURN NULL;
  END IF;

  FOR v_sku IN
    SELECT id
    FROM skus
    WHERE shopify_stock_sync_enabled
      AND shopify_inventory_item_id IS NOT NULL
  LOOP
    PERFORM queue_shopify_inventory_sync(v_sku, 'sync_enabled', NULL);
    UPDATE shopify_inventory_sync
    SET not_before = now()
    WHERE sku_id = v_sku
      AND status = 'pending'
      AND trigger = 'sync_enabled';
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER app_settings_queue_shopify_on_enable
  AFTER UPDATE ON app_settings
  FOR EACH ROW
  EXECUTE FUNCTION app_settings_queue_shopify_on_enable();

COMMENT ON FUNCTION app_settings_queue_shopify_on_enable() IS
  'Queues a first stock push for every linked SKU when the global switch turns on. Does not call Shopify.';

-- Linking an inventory item, or turning a SKU back on, queues the same first push.
CREATE FUNCTION skus_queue_shopify_on_link() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.shopify_stock_sync_enabled
    AND NEW.shopify_inventory_item_id IS NOT NULL
    AND (
      OLD.shopify_stock_sync_enabled IS NOT TRUE
      OR OLD.shopify_inventory_item_id IS NULL
      OR OLD.shopify_inventory_item_id IS DISTINCT FROM NEW.shopify_inventory_item_id
    )
  THEN
    PERFORM queue_shopify_inventory_sync(NEW.id, 'sync_enabled', NULL);
    UPDATE shopify_inventory_sync
    SET not_before = now()
    WHERE sku_id = NEW.id
      AND status = 'pending'
      AND trigger = 'sync_enabled';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER skus_queue_shopify_on_link
  AFTER UPDATE OF shopify_stock_sync_enabled, shopify_inventory_item_id ON skus
  FOR EACH ROW
  EXECUTE FUNCTION skus_queue_shopify_on_link();

COMMENT ON FUNCTION skus_queue_shopify_on_link() IS
  'Queues a stock push when a SKU becomes linked or its stock push is turned on. Does not call Shopify.';
