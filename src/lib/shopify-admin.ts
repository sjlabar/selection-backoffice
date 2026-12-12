import "server-only";
import { query } from "@/lib/db";

export type ShopifySyncRunRow = {
  id: string;
  since_at: Date;
  status: string;
  orders_read: number;
  orders_upserted: number;
  orders_unchanged: number;
  lines_unmatched: number;
  orders_error: number;
  pages_read: number;
  latest_updated_at: Date | null;
  error_summary: string | null;
  started_at: Date;
  finished_at: Date | null;
};

export type ShopifyWebhookRow = {
  id: string;
  webhook_id: string;
  topic: string;
  shop_domain: string | null;
  received_at: Date;
  processed_at: Date | null;
  process_error: string | null;
  order_id: string | null;
  order_no: string | null;
  example: boolean;
};

export type ShopifyUnmatchedLine = {
  order_id: string;
  order_no: string;
  line_no: number;
  sku_text_raw: string | null;
  product_title: string | null;
  reason: string | null;
  review_status: string | null;
  example: boolean;
};

export async function listShopifySyncRuns(): Promise<ShopifySyncRunRow[]> {
  return query<ShopifySyncRunRow>(
    `SELECT
       id::text AS id,
       since_at,
       status,
       orders_read,
       orders_upserted,
       orders_unchanged,
       lines_unmatched,
       orders_error,
       pages_read,
       latest_updated_at,
       error_summary,
       started_at,
       finished_at
     FROM shopify_sync_runs
     ORDER BY started_at DESC, id DESC
     LIMIT 50`,
  );
}

export async function listShopifyWebhookEvents(): Promise<ShopifyWebhookRow[]> {
  return query<ShopifyWebhookRow>(
    `SELECT
       e.id::text AS id,
       e.webhook_id,
       e.topic,
       e.shop_domain,
       e.received_at,
       e.processed_at,
       e.process_error,
       o.id::text AS order_id,
       o.order_no,
       (
         e.webhook_id LIKE 'example-%'
         OR coalesce(e.payload->>'note', '') LIKE 'EXAMPLE:%'
       ) AS example
     FROM shopify_webhook_events AS e
     LEFT JOIN orders AS o ON o.id = e.order_id
     ORDER BY e.received_at DESC, e.id DESC
     LIMIT 50`,
  );
}

export async function listShopifyUnmatchedLines(): Promise<ShopifyUnmatchedLine[]> {
  return query<ShopifyUnmatchedLine>(
    `SELECT
       o.id::text AS order_id,
       o.order_no,
       ol.line_no,
       ol.sku_text_raw,
       ol.product_title,
       q.reason::text AS reason,
       q.status::text AS review_status,
       (coalesce(o.notes, '') LIKE 'EXAMPLE:%' OR coalesce(ol.sku_text_raw, '') LIKE 'EXAMPLE:%') AS example
     FROM order_lines AS ol
     JOIN orders AS o ON o.id = ol.order_id
     LEFT JOIN sku_review_queue AS q
       ON q.source = 'shopify'
      AND q.raw_norm = normalize_sku_text(ol.sku_text_raw)
     WHERE o.channel = 'shopify'
       AND o.deleted_at IS NULL
       AND ol.sku_id IS NULL
       AND ol.removed_at IS NULL
     ORDER BY o.order_date DESC, o.id DESC, ol.line_no
     LIMIT 100`,
  );
}
