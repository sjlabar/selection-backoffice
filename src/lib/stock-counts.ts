import "server-only";
import { query } from "@/lib/db";

export type CountSessionListRow = {
  id: string;
  status: string;
  source_name: string;
  notes: string | null;
  snapshot_taken_at: Date;
  submitted_at: Date | null;
  approved_at: Date | null;
  line_count: number;
};

export type CountSessionDetail = {
  id: string;
  status: string;
  source_name: string;
  notes: string | null;
  snapshot_taken_at: Date;
  submitted_at: Date | null;
  approved_at: Date | null;
};

export type CountLineRow = {
  id: string;
  sku_text: string;
  sku_id: string | null;
  sku_code: string | null;
  location_text: string;
  location_code: string | null;
  qty_text: string | null;
  counted_qty: number | null;
  disposition: string;
  issue: string | null;
  on_hand_qty: number | null;
  difference_qty: number | null;
  note: string | null;
};

export function listCountSessions(): Promise<CountSessionListRow[]> {
  return query<CountSessionListRow>(`
    SELECT
      s.id::text,
      s.status::text,
      s.source_name,
      s.notes,
      s.snapshot_taken_at,
      s.submitted_at,
      s.approved_at,
      (SELECT count(*)::int FROM stock_count_lines AS l WHERE l.session_id = s.id) AS line_count
    FROM stock_count_sessions AS s
    ORDER BY s.created_at DESC, s.id DESC
  `);
}

export async function getCountSession(id: string): Promise<CountSessionDetail | null> {
  const rows = await query<CountSessionDetail>(
    `SELECT
       id::text,
       status::text,
       source_name,
       notes,
       snapshot_taken_at,
       submitted_at,
       approved_at
     FROM stock_count_sessions
     WHERE id = $1::bigint`,
    [id],
  );
  return rows[0] ?? null;
}

export function listCountLines(sessionId: string): Promise<CountLineRow[]> {
  return query<CountLineRow>(
    `SELECT
       l.id::text,
       l.sku_text,
       l.sku_id::text,
       s.sku_code,
       l.location_text,
       loc.code AS location_code,
       l.qty_text,
       l.counted_qty,
       l.disposition::text,
       l.issue::text,
       l.on_hand_qty,
       l.difference_qty,
       l.note
     FROM stock_count_lines AS l
     LEFT JOIN skus AS s ON s.id = l.sku_id
     LEFT JOIN stock_locations AS loc ON loc.id = l.location_id
     WHERE l.session_id = $1::bigint
     ORDER BY l.sheet_row NULLS LAST, l.id`,
    [sessionId],
  );
}
