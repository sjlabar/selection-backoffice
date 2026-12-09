-- One settings table for the whole app.
-- Item 07 drafted app_settings and said to fold integration_settings (item 04)
-- into it at build time. Shopify keys live here. There is no second settings table.

CREATE TABLE app_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  description text,
  updated_by bigint REFERENCES users (id),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT app_settings_key_format CHECK (key ~ '^[a-z][a-z0-9_]*$')
);

CREATE TRIGGER app_settings_set_updated_at
  BEFORE UPDATE ON app_settings
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE app_settings IS
  'Key/value business settings. Confirmed defaults are seeded; change rows, not code.';

INSERT INTO app_settings (key, value, description) VALUES
  (
    'currency_code',
    'PKR',
    'Business currency. Money columns are numeric(12,2) in this currency.'
  ),
  (
    'business_timezone',
    'Asia/Karachi',
    'Business timezone. The app sets TimeZone on each connection. Dates in the UI are PKT.'
  ),
  (
    'delivered_not_paid_late_days',
    '10',
    'Delivered COD not on a courier payment list is late after this many days (07 D2, 9 Dec 2026).'
  ),
  (
    'sadapay_tax_rate',
    '0.09',
    'SadaPay tax on Meta ad spend (9%).'
  ),
  (
    'expense_approver_roles',
    'owner,manager',
    'Role codes that may approve expenses (08 D3). Keep in step with the approve permission.'
  ),
  (
    'party_default_terms_days',
    '15',
    'Payment terms when a party has none (09 D3, confirmed 15 days).'
  ),
  (
    'party_bill_max_line_qty',
    '100',
    'Hard block: qty above this on one party bill line.'
  ),
  (
    'party_bill_min_rate',
    '100',
    'Hard block: party bill rate below this.'
  ),
  (
    'party_rate_deviation_pct',
    '25',
    'Confirm when a party rate differs from the last rate to that party by more than this percent.'
  ),
  (
    'lot_wastage_high_pct',
    '10',
    'Wastage above this percent of expected pieces is flagged HIGH.'
  ),
  (
    'lot_stage_late_days',
    '14',
    'A lot stage still in progress after this many days is listed as late.'
  ),
  (
    'shopify_inventory_sync_enabled',
    'false',
    'Global on/off for the one-way stock push to Shopify. Stays off until opening stock is clean (04 D2).'
  ),
  (
    'shopify_location_id',
    '',
    'Shopify location id that represents the warehouse. Empty until Shopify is connected.'
  ),
  (
    'shopify_sync_debounce_seconds',
    '60',
    'Wait this long to batch several stock changes of one SKU before pushing.'
  ),
  (
    'shopify_sync_reconcile_minutes',
    '60',
    'How often to reconcile sellable stock with Shopify.'
  );
