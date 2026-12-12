import { query } from "@/lib/db";

export type StockPushQueueRow = {
  id: string;
  sku_code: string;
  notes: string | null;
  trigger: string;
  status: string;
  attempts: number;
  last_error: string | null;
  not_before: Date;
  queued_at: Date;
};

export type StockPushLogRow = {
  id: string;
  sku_code: string;
  notes: string | null;
  trigger: string;
  status: string;
  attempts: number;
  qty_sent: number | null;
  qty_software_available: number | null;
  qty_shopify_before: number | null;
  shopify_location_id: string | null;
  last_error: string | null;
  queued_at: Date;
  sent_at: Date | null;
};

export type StockPushSettings = {
  enabled: boolean;
  debounceSeconds: string;
  reconcileMinutes: string;
  maxAttempts: string;
  updatedAt: Date | null;
  openReviews: number;
};

const QUEUE_SQL = `
  SELECT
    q.id::text AS id,
    s.sku_code,
    s.notes,
    q.trigger::text AS trigger,
    q.status::text AS status,
    q.attempts,
    q.last_error,
    q.not_before,
    q.queued_at
  FROM shopify_inventory_sync AS q
  JOIN skus AS s ON s.id = q.sku_id
  WHERE q.status IN ('pending', 'sending')
  ORDER BY q.not_before, q.id
  LIMIT 40
`;

const LOG_SQL = `
  SELECT
    q.id::text AS id,
    s.sku_code,
    s.notes,
    q.trigger::text AS trigger,
    q.status::text AS status,
    q.attempts,
    q.qty_sent,
    q.qty_software_available,
    q.qty_shopify_before,
    q.shopify_location_id::text AS shopify_location_id,
    q.last_error,
    q.queued_at,
    q.sent_at
  FROM shopify_inventory_sync AS q
  JOIN skus AS s ON s.id = q.sku_id
  WHERE q.status = $1
  ORDER BY coalesce(q.sent_at, q.queued_at) DESC, q.id DESC
  LIMIT 15
`;

export function listStockPushQueue(): Promise<StockPushQueueRow[]> {
  return query<StockPushQueueRow>(QUEUE_SQL);
}

export function listStockPushSent(): Promise<StockPushLogRow[]> {
  return query<StockPushLogRow>(LOG_SQL, ["sent"]);
}

export function listStockPushFailed(): Promise<StockPushLogRow[]> {
  return query<StockPushLogRow>(LOG_SQL, ["failed"]);
}

export async function stockPushSettings(): Promise<StockPushSettings> {
  const rows = await query<{ key: string; value: string; updated_at: Date | null; updated_by: string | null }>(`
    SELECT key, value, updated_at, updated_by::text AS updated_by
    FROM app_settings
    WHERE key IN (
      'shopify_inventory_sync_enabled',
      'shopify_sync_debounce_seconds',
      'shopify_sync_reconcile_minutes',
      'shopify_sync_max_attempts'
    )
  `);
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const enabledRow = byKey.get("shopify_inventory_sync_enabled");
  const reviews = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM stock_opening_review WHERE status = 'open'`,
  );
  return {
    enabled: enabledRow?.value === "true",
    debounceSeconds: byKey.get("shopify_sync_debounce_seconds")?.value ?? "60",
    reconcileMinutes: byKey.get("shopify_sync_reconcile_minutes")?.value ?? "60",
    maxAttempts: byKey.get("shopify_sync_max_attempts")?.value ?? "5",
    updatedAt: enabledRow?.updated_by ? (enabledRow.updated_at ?? null) : null,
    openReviews: reviews[0]?.n ?? 0,
  };
}
