import { omitCostFields } from "@/lib/cost-view";
import { query } from "@/lib/db";

export type SkuListRow = {
  sku_id: string;
  product_code: string;
  product_type: string;
  product_name: string | null;
  product_status: string;
  sku_code: string;
  colour_no: number | null;
  sku_status: string;
  is_legacy_code: boolean;
  notes: string | null;
  selling_price: string | null;
  unit_cost?: string | null;
};

export type ReviewListRow = {
  raw_text: string;
  source: string;
  reason: string;
  status: string;
  created_at: Date;
};

export type RoleRow = {
  code: string;
  name: string;
  is_placeholder: boolean;
};

export type HomeCounts = {
  orders: number;
  products: number;
  skus: number;
  open_reviews: number;
  booked_waiting: number;
  cn_pending: number;
  opening_review: number;
  negative_or_zero: number;
  adjustments_pending: number;
  sync_failed: number;
  courier_not_received: number;
  not_found_open: number;
  open_import_reviews: number;
  unmatched_settlements: number;
  delivered_not_paid: number;
  paid_not_delivered: number;
  cod_mismatch: number;
  bank_difference: number;
  remitted_bank_open: number;
  expenses_pending: number;
  expense_drafts: number;
  production_extra: number;
  expense_duplicates: number;
  parties_overdue: number;
  parties_import_review: number;
  parties_total_mismatch: number;
  lots_late: number;
  costs_waiting: number;
  wastage_high: number;
  unknown_courier_statuses: number;
};

export async function listSkus(includeCost = false): Promise<SkuListRow[]> {
  const rows = await query<SkuListRow>(`
    SELECT
      s.id::text AS sku_id,
      p.product_code,
      p.product_type,
      p.name AS product_name,
      p.status::text AS product_status,
      s.sku_code,
      s.colour_no,
      s.status::text AS sku_status,
      s.is_legacy_code,
      s.notes,
      s.selling_price::text AS selling_price,
      CASE WHEN $1::boolean THEN c.unit_cost::text ELSE NULL END AS unit_cost
    FROM products AS p
    JOIN skus AS s ON s.product_id = p.id
    LEFT JOIN sku_current_cost AS c ON c.sku_id = s.id AND $1::boolean
    ORDER BY p.product_code, s.colour_no NULLS FIRST, s.sku_code
  `, [includeCost]);
  return includeCost ? rows : rows.map((row) => omitCostFields(row, false));
}

export function listOpenReviews(): Promise<ReviewListRow[]> {
  return query<ReviewListRow>(`
    SELECT raw_text, source::text AS source, reason::text AS reason, status::text AS status, created_at
    FROM sku_review_queue
    WHERE status = 'open'
    ORDER BY created_at, id
    LIMIT 50
  `);
}

export async function homeCounts(): Promise<HomeCounts> {
  const rows = await query<HomeCounts>(`
    SELECT
      (SELECT count(*)::int FROM orders WHERE deleted_at IS NULL) AS orders,
      (SELECT count(*)::int FROM products) AS products,
      (SELECT count(*)::int FROM skus) AS skus,
      (SELECT count(*)::int FROM sku_review_queue WHERE status = 'open') AS open_reviews,
      (SELECT count(*)::int FROM shipments_booked_not_picked_up) AS booked_waiting,
      (SELECT count(*)::int FROM shipments_cn_pending) AS cn_pending,
      (SELECT count(*)::int FROM stock_opening_review WHERE status = 'open') AS opening_review,
      (SELECT count(*)::int FROM stock_negative_or_zero) AS negative_or_zero,
      (
        SELECT count(*)::int
        FROM stock_movements
        WHERE movement_type = 'adjustment' AND approval_status = 'pending'
      ) AS adjustments_pending,
      (SELECT count(*)::int FROM shopify_inventory_sync WHERE status = 'failed') AS sync_failed,
      (SELECT count(*)::int FROM returns_courier_returned_not_received) AS courier_not_received,
      (SELECT count(*)::int FROM returns_not_found_open) AS not_found_open,
      (SELECT count(*)::int FROM import_review_items WHERE status = 'open') AS open_import_reviews,
      (SELECT count(*)::int FROM settlement_unmatched_queue WHERE status = 'unmatched') AS unmatched_settlements,
      (SELECT count(*)::int FROM settlements_delivered_not_paid) AS delivered_not_paid,
      (SELECT count(*)::int FROM settlements_paid_not_delivered) AS paid_not_delivered,
      (SELECT count(*)::int FROM settlement_cod_mismatch) AS cod_mismatch,
      (SELECT count(*)::int FROM settlement_bank_difference WHERE bank_check = 'bank_difference_flagged') AS bank_difference,
      (SELECT count(*)::int FROM orders_remitted_bank_not_matched) AS remitted_bank_open,
      (SELECT count(*)::int FROM expenses_pending_approval) AS expenses_pending,
      (SELECT count(*)::int FROM expenses_drafts_pending) AS expense_drafts,
      (SELECT count(*)::int FROM expenses_production_extra_no_lot) AS production_extra,
      (SELECT count(*)::int FROM expenses_possible_duplicates) AS expense_duplicates,
      (SELECT count(*)::int FROM party_open_items WHERE is_overdue) AS parties_overdue,
      (SELECT count(*)::int FROM party_bills_import_review) AS parties_import_review,
      (SELECT count(*)::int FROM party_bills_total_check) AS parties_total_mismatch,
      (SELECT count(*)::int FROM lot_stages_late) AS lots_late,
      (
        SELECT coalesce(sum(lines_awaiting_approval), 0)::int
        FROM lot_cost_vs_typed_sku_cost
      ) AS costs_waiting,
      (
        SELECT count(*)::int
        FROM lot_wastage AS w
        WHERE w.wastage_pct > (SELECT value::numeric FROM app_settings WHERE key = 'lot_wastage_high_pct')
      ) AS wastage_high,
      (SELECT count(*)::int FROM courier_status_reviews WHERE status = 'open') AS unknown_courier_statuses
  `);
  return (
    rows[0] ?? {
      orders: 0,
      products: 0,
      skus: 0,
      open_reviews: 0,
      booked_waiting: 0,
      cn_pending: 0,
      opening_review: 0,
      negative_or_zero: 0,
      adjustments_pending: 0,
      sync_failed: 0,
      courier_not_received: 0,
      not_found_open: 0,
      open_import_reviews: 0,
      unmatched_settlements: 0,
      delivered_not_paid: 0,
      paid_not_delivered: 0,
      cod_mismatch: 0,
      bank_difference: 0,
      remitted_bank_open: 0,
      expenses_pending: 0,
      expense_drafts: 0,
      production_extra: 0,
      expense_duplicates: 0,
      parties_overdue: 0,
      parties_import_review: 0,
      parties_total_mismatch: 0,
      lots_late: 0,
      costs_waiting: 0,
      wastage_high: 0,
      unknown_courier_statuses: 0,
    }
  );
}

export function listRoles(): Promise<RoleRow[]> {
  return query<RoleRow>(`
    SELECT code, name, is_placeholder
    FROM roles
    WHERE is_active
    ORDER BY sort_order
  `);
}
