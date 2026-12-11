import "server-only";
import { omitCostFields } from "@/lib/cost-view";
import { query } from "@/lib/db";
import { stockSearchTerm, type StockListFilters } from "@/lib/stock-format";

export type StockListRow = {
  sku_id: string;
  sku_code: string;
  product_code: string;
  product_name: string | null;
  notes: string | null;
  qty_wh: number;
  qty_dmg: number;
  qty_other: number;
  qty_sellable: number;
  qty_open_demand: number;
  qty_available: number;
  sync_status: string | null;
};

export type LocationOption = {
  id: string;
  code: string;
  name: string;
  is_sellable: boolean;
};

export type MovementRow = {
  id: string;
  occurred_at: Date;
  movement_type: string;
  location_code: string;
  location_name: string;
  qty: number;
  source_ref: string | null;
  source_key: string;
  approval_status: string | null;
  negative_override: boolean;
  reason: string | null;
  created_by: string | null;
  order_no: string | null;
};

export type SkuStockDetail = {
  sku_id: string;
  sku_code: string;
  product_code: string;
  product_name: string | null;
  notes: string | null;
  qty_sellable: number;
  qty_open_demand: number;
  qty_available: number;
  locations: { code: string; name: string; qty_on_hand: number }[];
  unit_cost?: string | null;
};

export type PendingAdjustment = {
  id: string;
  sku_id: string;
  sku_code: string;
  location_id: string;
  location_code: string;
  location_name: string;
  qty: number;
  reason: string;
  occurred_at: Date;
  requested_by: string | null;
  qty_on_hand: number;
  notes: string | null;
};

export type DecidedAdjustment = {
  id: string;
  sku_code: string;
  location_code: string;
  qty: number;
  reason: string;
  approval_status: string;
  approved_at: Date | null;
  decided_by: string | null;
  negative_override: boolean;
};

export type OpeningReviewRow = {
  id: string;
  sheet_sku_text: string;
  sheet_qty_text: string | null;
  issue: string;
  note: string | null;
  location_code: string | null;
};

export type SkuOption = {
  id: string;
  sku_code: string;
  product_name: string | null;
};

const LIST_SQL = `
  SELECT
    s.id::text AS sku_id,
    s.sku_code,
    p.product_code,
    p.name AS product_name,
    s.notes,
    coalesce(wh.qty_on_hand, 0)::int AS qty_wh,
    coalesce(dmg.qty_on_hand, 0)::int AS qty_dmg,
    coalesce(oth.qty_other, 0)::int AS qty_other,
    sc.qty_sellable::int AS qty_sellable,
    sc.qty_open_demand::int AS qty_open_demand,
    sc.qty_available::int AS qty_available,
    sync.status::text AS sync_status
  FROM skus AS s
  JOIN products AS p ON p.id = s.product_id
  JOIN stock_current AS sc ON sc.sku_id = s.id
  LEFT JOIN stock_on_hand_by_location AS wh
    ON wh.sku_id = s.id
   AND wh.location_id = (SELECT id FROM stock_locations WHERE code = 'WH')
  LEFT JOIN stock_on_hand_by_location AS dmg
    ON dmg.sku_id = s.id
   AND dmg.location_id = (SELECT id FROM stock_locations WHERE code = 'DMG')
  LEFT JOIN LATERAL (
    SELECT coalesce(sum(h.qty_on_hand), 0) AS qty_other
    FROM stock_on_hand_by_location AS h
    JOIN stock_locations AS l ON l.id = h.location_id
    WHERE h.sku_id = s.id
      AND l.code NOT IN ('WH', 'DMG')
  ) AS oth ON true
  LEFT JOIN LATERAL (
    SELECT q.status
    FROM shopify_inventory_sync AS q
    WHERE q.sku_id = s.id
    ORDER BY q.queued_at DESC, q.id DESC
    LIMIT 1
  ) AS sync ON true
  WHERE (
    $1 = ''
    OR s.sku_code ILIKE '%' || $1 || '%' ESCAPE '\\'
    OR p.product_code ILIKE '%' || $1 || '%' ESCAPE '\\'
    OR coalesce(p.name, '') ILIKE '%' || $1 || '%' ESCAPE '\\'
  )
  AND (
    $2 = ''
    OR EXISTS (
      SELECT 1
      FROM stock_on_hand_by_location AS h
      JOIN stock_locations AS l ON l.id = h.location_id
      WHERE h.sku_id = s.id
        AND l.code = $2
    )
  )
  AND (NOT $3::boolean OR sc.qty_sellable <= 0)
  AND (NOT $4::boolean OR sc.qty_sellable < 0)
  ORDER BY s.sku_code
`;

export function listStock(filters: StockListFilters): Promise<StockListRow[]> {
  return query<StockListRow>(LIST_SQL, [
    stockSearchTerm(filters.q),
    filters.location,
    filters.low,
    filters.negative,
  ]);
}

export function listLocations(): Promise<LocationOption[]> {
  return query<LocationOption>(`
    SELECT id::text, code, name, is_sellable
    FROM stock_locations
    WHERE is_active
    ORDER BY is_sellable DESC, code
  `);
}

export function listSkuOptions(): Promise<SkuOption[]> {
  return query<SkuOption>(`
    SELECT s.id::text, s.sku_code, p.name AS product_name
    FROM skus AS s
    JOIN products AS p ON p.id = s.product_id
    ORDER BY s.sku_code
  `);
}

export async function getSkuStock(skuId: string, includeCost = false): Promise<SkuStockDetail | null> {
  const rows = await query<Omit<SkuStockDetail, "locations">>(
    `
    SELECT
      s.id::text AS sku_id,
      s.sku_code,
      p.product_code,
      p.name AS product_name,
      s.notes,
      sc.qty_sellable::int AS qty_sellable,
      sc.qty_open_demand::int AS qty_open_demand,
      sc.qty_available::int AS qty_available,
      CASE WHEN $2::boolean THEN (SELECT unit_cost::text FROM sku_current_cost WHERE sku_id = s.id) ELSE NULL END AS unit_cost
    FROM skus AS s
    JOIN products AS p ON p.id = s.product_id
    JOIN stock_current AS sc ON sc.sku_id = s.id
    WHERE s.id = $1::bigint
    `,
    [skuId, includeCost],
  );
  const sku = rows[0];
  if (!sku) return null;
  const locations = await query<{ code: string; name: string; qty_on_hand: number }>(
    `
    SELECT l.code, l.name, h.qty_on_hand::int AS qty_on_hand
    FROM stock_on_hand_by_location AS h
    JOIN stock_locations AS l ON l.id = h.location_id
    WHERE h.sku_id = $1::bigint
    ORDER BY l.is_sellable DESC, l.code
    `,
    [skuId],
  );
  const detail = { ...sku, locations };
  return includeCost ? detail : omitCostFields(detail, false);
}

export function listMovements(skuId: string): Promise<MovementRow[]> {
  return query<MovementRow>(
    `
    SELECT
      m.id::text,
      m.occurred_at,
      m.movement_type::text,
      l.code AS location_code,
      l.name AS location_name,
      m.qty,
      m.source_ref,
      m.source_key,
      m.approval_status::text,
      m.negative_override,
      m.reason,
      u.display_name AS created_by,
      o.order_no
    FROM stock_movements AS m
    JOIN stock_locations AS l ON l.id = m.location_id
    LEFT JOIN users AS u ON u.id = m.created_by
    LEFT JOIN order_lines AS ol ON ol.id = m.order_line_id
    LEFT JOIN orders AS o ON o.id = ol.order_id
    WHERE m.sku_id = $1::bigint
    ORDER BY m.occurred_at DESC, m.id DESC
    `,
    [skuId],
  );
}

export function listPendingAdjustments(): Promise<PendingAdjustment[]> {
  return query<PendingAdjustment>(`
    SELECT
      m.id::text,
      s.id::text AS sku_id,
      s.sku_code,
      l.id::text AS location_id,
      l.code AS location_code,
      l.name AS location_name,
      m.qty,
      m.reason,
      m.occurred_at,
      u.display_name AS requested_by,
      coalesce(h.qty_on_hand, 0)::int AS qty_on_hand,
      s.notes
    FROM stock_movements AS m
    JOIN skus AS s ON s.id = m.sku_id
    JOIN stock_locations AS l ON l.id = m.location_id
    LEFT JOIN users AS u ON u.id = m.created_by
    LEFT JOIN stock_on_hand_by_location AS h
      ON h.sku_id = m.sku_id
     AND h.location_id = m.location_id
    WHERE m.movement_type = 'adjustment'
      AND m.approval_status = 'pending'
    ORDER BY m.created_at, m.id
  `);
}

export function listDecidedAdjustments(): Promise<DecidedAdjustment[]> {
  return query<DecidedAdjustment>(`
    SELECT
      m.id::text,
      s.sku_code,
      l.code AS location_code,
      m.qty,
      m.reason,
      m.approval_status::text,
      m.approved_at,
      u.display_name AS decided_by,
      m.negative_override
    FROM stock_movements AS m
    JOIN skus AS s ON s.id = m.sku_id
    JOIN stock_locations AS l ON l.id = m.location_id
    LEFT JOIN users AS u ON u.id = m.approved_by
    WHERE m.movement_type = 'adjustment'
      AND m.approval_status IN ('approved', 'rejected')
    ORDER BY m.approved_at DESC NULLS LAST, m.id DESC
    LIMIT 12
  `);
}

export function listOpeningReview(): Promise<OpeningReviewRow[]> {
  return query<OpeningReviewRow>(`
    SELECT
      r.id::text,
      r.sheet_sku_text,
      r.sheet_qty_text,
      r.issue::text,
      r.note,
      l.code AS location_code
    FROM stock_opening_review AS r
    LEFT JOIN stock_locations AS l ON l.id = r.location_id
    WHERE r.status = 'open'
    ORDER BY r.sheet_sku_text, r.id
  `);
}

export async function shopifySyncEnabled(): Promise<boolean> {
  const rows = await query<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = 'shopify_inventory_sync_enabled'`,
  );
  return rows[0]?.value === "true";
}

export async function failedSyncCount(): Promise<number> {
  const rows = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM shopify_inventory_sync WHERE status = 'failed'`,
  );
  return rows[0]?.n ?? 0;
}
