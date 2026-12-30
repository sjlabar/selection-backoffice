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

export type ShopifySyncOrderErrorRow = {
  id: string;
  run_id: string;
  order_no: string | null;
  reason: string;
  created_at: Date;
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
  order_line_id: string;
  order_id: string;
  order_no: string;
  line_no: number;
  sku_text_raw: string | null;
  product_title: string | null;
  reason: string | null;
  review_status: string | null;
  example: boolean;
};

export type ShopifyProductSyncRunRow = {
  id: string;
  status: string;
  products_read: number;
  variants_read: number;
  variants_linked: number;
  variants_unchanged: number;
  variants_unmatched: number;
  variants_conflict: number;
  rows_error: number;
  pages_read: number;
  error_summary: string | null;
  started_at: Date;
  finished_at: Date | null;
};

export type ShopifyVariantReviewRow = {
  id: string;
  shopify_product_id: string;
  shopify_variant_id: string;
  shopify_inventory_item_id: string | null;
  product_title: string | null;
  variant_title: string | null;
  sku_text: string | null;
  conflict_note: string | null;
  example: boolean;
};

export type ShopifyCancelReviewRow = {
  id: string;
  order_id: string;
  order_no: string;
  kept_status: string;
  cancelled_at: Date | null;
  opened_at: Date;
  shopify_status_raw: string | null;
  example: boolean;
};

export type ShopifyResolvedCancelRow = {
  id: string;
  order_id: string;
  order_no: string;
  kept_status: string;
  resolved_at: Date;
  resolved_by: string | null;
  example: boolean;
};

export type SkuPick = {
  id: string;
  sku_code: string;
  product_name: string | null;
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

export async function listShopifySyncOrderErrors(): Promise<ShopifySyncOrderErrorRow[]> {
  return query<ShopifySyncOrderErrorRow>(
    `SELECT
       e.id::text AS id,
       e.run_id::text AS run_id,
       e.order_no,
       e.reason,
       e.created_at
     FROM shopify_sync_order_errors AS e
     ORDER BY e.created_at DESC, e.id DESC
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
       ol.id::text AS order_line_id,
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

export async function listShopifyProductSyncRuns(): Promise<ShopifyProductSyncRunRow[]> {
  return query<ShopifyProductSyncRunRow>(
    `SELECT
       id::text AS id,
       status,
       products_read,
       variants_read,
       variants_linked,
       variants_unchanged,
       variants_unmatched,
       variants_conflict,
       rows_error,
       pages_read,
       error_summary,
       started_at,
       finished_at
     FROM shopify_product_sync_runs
     ORDER BY started_at DESC, id DESC
     LIMIT 50`,
  );
}

export async function listOpenShopifyVariantReviews(): Promise<ShopifyVariantReviewRow[]> {
  return query<ShopifyVariantReviewRow>(
    `SELECT
       id::text AS id,
       shopify_product_id::text AS shopify_product_id,
       shopify_variant_id::text AS shopify_variant_id,
       shopify_inventory_item_id::text AS shopify_inventory_item_id,
       product_title,
       variant_title,
       sku_text,
       conflict_note,
       (
         coalesce(product_title, '') LIKE 'EXAMPLE:%'
         OR coalesce(variant_title, '') LIKE 'EXAMPLE:%'
       ) AS example
     FROM shopify_variant_reviews
     WHERE status = 'open'
     ORDER BY created_at, id
     LIMIT 100`,
  );
}

export async function listOpenShopifyCancelReviews(): Promise<ShopifyCancelReviewRow[]> {
  return query<ShopifyCancelReviewRow>(
    `SELECT
       r.id::text AS id,
       o.id::text AS order_id,
       o.order_no,
       r.kept_status::text AS kept_status,
       r.cancelled_at,
       r.opened_at,
       o.shopify_status_raw,
       coalesce(o.notes, '') LIKE 'EXAMPLE:%' AS example
     FROM shopify_cancel_reviews AS r
     JOIN orders AS o ON o.id = r.order_id
     WHERE r.status = 'open'
     ORDER BY r.opened_at, r.id
     LIMIT 100`,
  );
}

export async function listResolvedShopifyCancelReviews(): Promise<ShopifyResolvedCancelRow[]> {
  return query<ShopifyResolvedCancelRow>(
    `SELECT
       r.id::text AS id,
       o.id::text AS order_id,
       o.order_no,
       r.kept_status::text AS kept_status,
       r.resolved_at,
       u.display_name AS resolved_by,
       coalesce(o.notes, '') LIKE 'EXAMPLE:%' AS example
     FROM shopify_cancel_reviews AS r
     JOIN orders AS o ON o.id = r.order_id
     LEFT JOIN users AS u ON u.id = r.resolved_by
     WHERE r.status = 'resolved' AND r.resolved_at IS NOT NULL
     ORDER BY r.resolved_at DESC, r.id DESC
     LIMIT 20`,
  );
}

export async function readShopifyCutoverSetting(): Promise<string> {
  const rows = await query<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = 'shopify_order_cutover_at'`,
  );
  return rows[0]?.value ?? "";
}

export function listActiveSkuPicks(): Promise<SkuPick[]> {
  return query<SkuPick>(`
    SELECT s.id::text AS id, s.sku_code, p.name AS product_name
    FROM skus AS s
    JOIN products AS p ON p.id = s.product_id
    WHERE s.status = 'active'
    ORDER BY s.sku_code
  `);
}
