-- Shopify order sync (02 D1).
-- Plain Postgres. No extensions.
--
-- Online order detail stays on Shopify. This app keeps a working copy
-- (customer, lines, amounts) keyed by shopify_order_id. Fulfilment, CN,
-- stock, and any status other than Placed or Cancelled stay with the app.
-- The poll script only sends GraphQL queries. Nothing here calls Shopify.
--
-- shopify_webhook_events stores the raw webhook body once per webhook id.
-- shopify_sync_runs is one poll (`pnpm shopify:sync`). Unmatched line text
-- still goes to sku_review_queue with source shopify. No SKU is created.

INSERT INTO permissions (code, description) VALUES (
  'view_shopify_sync',
  'See Shopify order sync runs, webhook events, and unmatched lines. Owner and Manager.'
);

INSERT INTO role_permissions (role_id, permission_code)
SELECT id, 'view_shopify_sync' FROM roles WHERE code IN ('owner', 'manager');

CREATE TABLE shopify_webhook_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  webhook_id text NOT NULL,
  topic text NOT NULL,
  shop_domain text,
  payload jsonb NOT NULL,
  processed_at timestamptz,
  process_error text,
  order_id bigint REFERENCES orders (id),
  received_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT shopify_webhook_events_id_key UNIQUE (webhook_id),
  CONSTRAINT shopify_webhook_events_id_not_blank CHECK (
    btrim(webhook_id) <> '' AND char_length(webhook_id) <= 128
  ),
  CONSTRAINT shopify_webhook_events_topic_check CHECK (
    topic IN ('orders/create', 'orders/updated', 'orders/cancelled')
  ),
  CONSTRAINT shopify_webhook_events_error_not_blank CHECK (
    process_error IS NULL OR btrim(process_error) <> ''
  )
);

CREATE INDEX shopify_webhook_events_received_idx
  ON shopify_webhook_events (received_at DESC, id DESC);

COMMENT ON TABLE shopify_webhook_events IS
  'One Shopify order webhook. webhook_id is the X-Shopify-Webhook-Id, so a retry does not apply twice.';
COMMENT ON COLUMN shopify_webhook_events.payload IS
  'Raw JSON body after the HMAC check. Not a live call, and not forwarded anywhere.';
COMMENT ON COLUMN shopify_webhook_events.process_error IS
  'Set when the body was valid HMAC but the order could not be applied. Shopify is not asked to retry.';

CREATE TABLE shopify_sync_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL DEFAULT 'poll',
  since_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'running',
  orders_read integer NOT NULL DEFAULT 0,
  orders_upserted integer NOT NULL DEFAULT 0,
  orders_unchanged integer NOT NULL DEFAULT 0,
  lines_unmatched integer NOT NULL DEFAULT 0,
  orders_error integer NOT NULL DEFAULT 0,
  pages_read integer NOT NULL DEFAULT 0,
  latest_updated_at timestamptz,
  error_summary text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,

  CONSTRAINT shopify_sync_runs_kind_check CHECK (kind = 'poll'),
  CONSTRAINT shopify_sync_runs_status_check CHECK (status IN ('running', 'finished', 'failed')),
  CONSTRAINT shopify_sync_runs_counts CHECK (
    orders_read >= 0
    AND orders_upserted >= 0
    AND orders_unchanged >= 0
    AND lines_unmatched >= 0
    AND orders_error >= 0
    AND pages_read >= 0
  ),
  CONSTRAINT shopify_sync_runs_finished CHECK (status = 'running' OR finished_at IS NOT NULL),
  CONSTRAINT shopify_sync_runs_error_not_blank CHECK (
    error_summary IS NULL OR btrim(error_summary) <> ''
  )
);

CREATE INDEX shopify_sync_runs_started_idx
  ON shopify_sync_runs (started_at DESC, id DESC);

COMMENT ON TABLE shopify_sync_runs IS
  'One read-only Shopify order poll. Webhooks are shopify_webhook_events, not rows here.';
COMMENT ON COLUMN shopify_sync_runs.since_at IS
  'updated_at lower bound sent to the Admin API. A date-only argument is midnight in Asia/Karachi.';
COMMENT ON COLUMN shopify_sync_runs.latest_updated_at IS
  'Newest order updated_at seen on this poll. The next --since can start here.';
