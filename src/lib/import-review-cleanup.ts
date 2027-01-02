import { loadOrderSnapshots, updateLinkHashes } from "@/lib/import-reapply";
import type { SqlClient } from "@/lib/import-run";
import { mapSheetOrderStatus } from "@/lib/sheet-status";
import { parseMoney } from "@/lib/import-skus";

export type CleanupItem = {
  id: string;
  area: string;
  issueCode: string;
  sourceName: string;
  sourceKey: string;
  contentSha256: string | null;
  reason: string;
};

type ReviewRow = {
  id: string;
  area: string;
  issue_code: string;
  source_name: string;
  source_key: string;
  raw_values: Record<string, unknown> | null;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function cellsOf(raw: Record<string, unknown> | null): Record<string, string> {
  const cells = raw?.cells;
  if (!cells || typeof cells !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(cells as Record<string, unknown>)) {
    if (typeof value === "string") out[key.trim().toLowerCase()] = value.trim();
  }
  return out;
}

function cell(cells: Record<string, string>, names: string[]): string {
  for (const name of names) {
    const value = cells[name];
    if (value !== undefined) return value;
  }
  return "";
}

export async function planStaleReviewCleanup(client: SqlClient): Promise<CleanupItem[]> {
  const rows = await client.query<ReviewRow>(
    `SELECT id::text AS id, area::text AS area, issue_code, source_name, source_key, raw_values
     FROM import_review_items
     WHERE status = 'open'
       AND issue_code IN ('changed_since_last_import', 'human_edited')
       AND area IN ('orders', 'shipments', 'skus_products')
     ORDER BY id`,
  );
  const planned: CleanupItem[] = [];
  const snapshots = new Map<string, Awaited<ReturnType<typeof loadOrderSnapshots>>>();

  for (const row of rows.rows) {
    const raw = row.raw_values;
    const hash = text(raw?.content_sha256) || null;
    if (row.area === "orders") {
      let bySource = snapshots.get(row.source_name);
      if (!bySource) {
        bySource = await loadOrderSnapshots(client, row.source_name);
        snapshots.set(row.source_name, bySource);
      }
      const stored = bySource.get(row.source_key);
      if (!stored || stored.humanLocked) continue;
      const cells = cellsOf(raw);
      const stage = cell(cells, ["order stage", "status"]);
      const sheetStatus = stage ? mapSheetOrderStatus(stage) : null;
      if (sheetStatus && sheetStatus !== stored.status) {
        const rank = { placed: 0, confirmed: 1, dispatched: 2, delivered: 3, returned: 4, cancelled: 5 } as const;
        const behind = stored.status !== "cancelled" && sheetStatus !== "cancelled" && rank[stored.status] > rank[sheetStatus];
        if (!behind && !stored.trackingOwned) continue;
      }
      const sale = cell(cells, ["sale amount"]);
      if (sale && Number(sale) !== Number(stored.saleAmount)) continue;
      const costRaw = cell(cells, ["product cost"]);
      const cost = parseMoney(costRaw);
      const storedCost = stored.lines[0]?.unitCost ?? null;
      if (cost.ok) {
        if (storedCost === null || Number(storedCost) === 0) continue;
        if (Number(storedCost) !== Number(cost.amount)) continue;
      }
      planned.push({
        id: row.id,
        area: row.area,
        issueCode: row.issue_code,
        sourceName: row.source_name,
        sourceKey: row.source_key,
        contentSha256: hash,
        reason: "Stored order already matches the sheet, or tracking already holds the status.",
      });
      continue;
    }

    if (row.area === "shipments") {
      const cn = text(raw?.cn);
      const stored = await client.query<{ cn: string | null; locked: boolean }>(
        `SELECT s.cn,
                (
                  s.booking_source IS DISTINCT FROM 'import'
                  OR s.courier_booking_ref IS NOT NULL
                  OR EXISTS (
                    SELECT 1 FROM shipment_tracking_events AS e
                    WHERE e.shipment_id = s.id AND e.source = 'manual'
                  )
                ) AS locked
         FROM import_row_links AS l
         JOIN shipments AS s ON s.id = l.target_id AND l.target_table = 'shipments'
         WHERE l.source_name = $1 AND l.source_key = $2
         LIMIT 1`,
        [row.source_name, row.source_key],
      );
      const shipment = stored.rows[0];
      if (!shipment || shipment.locked) continue;
      const sheetCn = cn.replace(/\s+/g, "").toUpperCase();
      const storedCn = (shipment.cn ?? "").replace(/\s+/g, "").toUpperCase();
      if (sheetCn && storedCn && sheetCn !== storedCn) continue;
      planned.push({
        id: row.id,
        area: row.area,
        issueCode: row.issue_code,
        sourceName: row.source_name,
        sourceKey: row.source_key,
        contentSha256: hash,
        reason: "Parcel CN already matches. Courier tracking is not a manual edit.",
      });
      continue;
    }

    const sku = text(raw?.sku);
    const cost = parseMoney(text(raw?.cost));
    const stored = await client.query<{ unit_cost: string | null }>(
      `SELECT h.unit_cost::text AS unit_cost
       FROM skus AS s
       LEFT JOIN sku_cost_history AS h ON h.sku_id = s.id
       WHERE s.sku_code = $1
       ORDER BY h.effective_from DESC NULLS LAST, h.id DESC
       LIMIT 1`,
      [sku],
    );
    if (!stored.rows[0]) continue;
    const storedCost = stored.rows[0].unit_cost;
    if (cost.ok && (storedCost === null || Number(storedCost) !== Number(cost.amount))) continue;
    if (!cost.ok && text(raw?.cost).trim() !== "" && !cost.blank) continue;
    planned.push({
      id: row.id,
      area: row.area,
      issueCode: row.issue_code,
      sourceName: row.source_name,
      sourceKey: row.source_key,
      contentSha256: hash,
      reason: "SKU cost already matches. A Quantity change is informational and does not post stock.",
    });
  }
  return planned;
}

export async function applyStaleReviewCleanup(client: SqlClient, items: readonly CleanupItem[]): Promise<number> {
  let closed = 0;
  for (const item of items) {
    await client.query(
      `UPDATE import_review_items
       SET status = 'skipped',
           resolved_at = now(),
           resolution_note = $2
       WHERE id = $1::bigint AND status = 'open'`,
      [item.id, item.reason],
    );
    if (item.contentSha256) {
      await updateLinkHashes(client, item.sourceName, item.sourceKey, item.contentSha256);
    }
    closed += 1;
  }
  return closed;
}
