import type { SheetOrderStatus } from "@/lib/sheet-status";
import { nextImportHistoryAt, openingStockCutoverDone, runDateStamp } from "@/lib/import-dates";
import type { SqlClient } from "@/lib/import-run";
import type { PlannedOrderLine, PlannedOrderRow } from "@/lib/import-orders";

const STATUS_PATH: Record<SheetOrderStatus, SheetOrderStatus[]> = {
  placed: ["placed"],
  confirmed: ["placed", "confirmed"],
  dispatched: ["placed", "confirmed", "dispatched"],
  delivered: ["placed", "confirmed", "dispatched", "delivered"],
  returned: ["placed", "confirmed", "dispatched", "delivered", "returned"],
  cancelled: ["placed", "confirmed", "cancelled"],
};

const NEXT: Record<SheetOrderStatus, readonly SheetOrderStatus[]> = {
  placed: ["confirmed", "cancelled"],
  confirmed: ["dispatched", "cancelled"],
  dispatched: ["delivered", "returned"],
  delivered: ["returned"],
  returned: [],
  cancelled: [],
};

export type StoredOrderSnapshot = {
  sourceKey: string;
  orderId: string;
  orderNo: string;
  status: SheetOrderStatus;
  saleAmount: string;
  advanceReceived: string;
  paymentMode: "cod" | "bank_prepaid";
  paymentStatus: string;
  cancelPending: boolean;
  courierReturned: boolean;
  saleAmountUnknown: boolean;
  humanLocked: boolean;
  settled: boolean;
  dispatchedOrLater: boolean;
  /** True when Shopify created the order. Sheet re-import must not replace Shopify lines or prices. */
  shopifyOwned: boolean;
  trackingOwned: boolean;
  lines: { lineNo: number; skuText: string; qty: number; unitPrice: string; unitCost: string | null }[];
};

export type ReapplyDecision =
  | { kind: "unchanged" }
  | { kind: "apply"; reasons: string[] }
  | { kind: "review"; issueCodes: string[]; detail: string };

export function statusSteps(from: SheetOrderStatus, to: SheetOrderStatus): SheetOrderStatus[] | null {
  if (from === to) return [];
  if (!NEXT[from].includes(to) && !canReach(from, to)) return null;
  const fromPath = STATUS_PATH[from];
  const toPath = STATUS_PATH[to];
  if (to === "cancelled") {
    if (from !== "placed" && from !== "confirmed") return null;
    return ["cancelled"];
  }
  if (to === "returned") {
    if (from === "dispatched") return ["returned"];
    if (from === "delivered") return ["returned"];
    if (from === "confirmed" || from === "placed") return stepsAlong(from, "delivered").concat(["returned"]);
    return null;
  }
  const start = fromPath.length;
  if (toPath.length <= start) return null;
  const slice = toPath.slice(start);
  let current = from;
  for (const step of slice) {
    if (!NEXT[current].includes(step)) return null;
    current = step;
  }
  return slice;
}

function canReach(from: SheetOrderStatus, to: SheetOrderStatus): boolean {
  const seen = new Set<SheetOrderStatus>();
  const queue: SheetOrderStatus[] = [from];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    for (const next of NEXT[current]) {
      if (next === to) return true;
      queue.push(next);
    }
  }
  return false;
}

function stepsAlong(from: SheetOrderStatus, to: SheetOrderStatus): SheetOrderStatus[] {
  return statusSteps(from, to) ?? [];
}

function moneyDiffers(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a !== b;
  return Number(a) !== Number(b);
}

function linesDiffer(stored: StoredOrderSnapshot["lines"], planned: PlannedOrderLine[]): boolean {
  if (stored.length !== planned.length) return true;
  for (let i = 0; i < planned.length; i += 1) {
    const left = stored[i];
    const right = planned[i];
    if (!left || !right) return true;
    if (left.qty !== right.qty) return true;
    if (left.skuText.trim() !== right.skuTextRaw.trim()) return true;
    if (Number(left.unitPrice) !== Number(right.unitPrice)) return true;
  }
  return false;
}

function costMissing(value: string | null): boolean {
  return value === null || Number(value) === 0;
}

function costPlan(
  stored: StoredOrderSnapshot["lines"],
  planned: PlannedOrderLine[],
): { fill: boolean; conflict: boolean } {
  let fill = false;
  let conflict = false;
  const count = Math.max(stored.length, planned.length);
  for (let i = 0; i < count; i += 1) {
    const left = stored[i];
    const right = planned[i];
    if (!left || !right) {
      if (right?.unitCost && !costMissing(right.unitCost)) conflict = true;
      continue;
    }
    if (right.unitCost === null || right.unitCost === "") continue;
    if (costMissing(left.unitCost)) {
      if (!costMissing(right.unitCost)) fill = true;
      continue;
    }
    if (Number(left.unitCost) !== Number(right.unitCost)) conflict = true;
  }
  return { fill, conflict };
}

const STATUS_RANK: Record<SheetOrderStatus, number> = {
  placed: 0,
  confirmed: 1,
  dispatched: 2,
  delivered: 3,
  returned: 4,
  cancelled: 5,
};

export function decideOrderReapply(row: PlannedOrderRow, stored: StoredOrderSnapshot | undefined): ReapplyDecision {
  if (!stored) {
    return {
      kind: "review",
      issueCodes: ["changed_since_last_import"],
      detail: "This source key was imported before with different cell values, and the stored order could not be loaded. The stored row was left as it is.",
    };
  }
  if (stored.humanLocked) {
    return {
      kind: "review",
      issueCodes: ["human_edited"],
      detail: "A person already changed this order in the app (confirm, cancel, edit, delivery mark, exchange, or booking). The sheet change was not applied.",
    };
  }
  if (!row.status || row.saleAmount === null || !row.paymentMode) {
    return {
      kind: "review",
      issueCodes: ["changed_since_last_import"],
      detail: "The changed sheet row is missing a status, sale, or payment mode. The stored order was left as it is.",
    };
  }

  const reasons: string[] = [];
  const skipped: string[] = [];

  if (row.status !== stored.status) {
    const storedAhead =
      stored.status !== "cancelled" &&
      row.status !== "cancelled" &&
      STATUS_RANK[stored.status] > STATUS_RANK[row.status];
    if (storedAhead || stored.trackingOwned) {
      // Tracking owns status. A sheet status that is behind, or that tracking has not reached, stays as stored.
    } else {
      const steps = statusSteps(stored.status, row.status);
      if (!steps) {
        skipped.push(`status ${stored.status} cannot move to ${row.status}`);
      } else if (steps.length > 0) {
        reasons.push("status");
      }
    }
  }
  if (row.cancelPending !== stored.cancelPending) reasons.push("cancel_pending");
  if (Boolean(row.courierReturnedAt) !== stored.courierReturned) reasons.push("courier_returned");

  const amountChanged =
    moneyDiffers(row.saleAmount, stored.saleAmount) ||
    moneyDiffers(row.advanceReceived, stored.advanceReceived) ||
    row.paymentMode !== stored.paymentMode ||
    linesDiffer(stored.lines, row.lines);
  const costs = costPlan(stored.lines, row.lines);

  if (amountChanged) {
    if (stored.shopifyOwned) {
      // Shopify owns the customer, lines, and prices. A later sheet run leaves them.
    } else if (stored.dispatchedOrLater || stored.settled) {
      skipped.push("COD, sale, lines, or payment mode changed after dispatch or settlement");
    } else {
      reasons.push("amounts");
    }
  }
  if (costs.conflict) {
    skipped.push("product cost differs from the stored non-zero cost");
  } else if (costs.fill) {
    reasons.push("cost_fill");
  }

  if (skipped.length > 0 && reasons.length === 0) {
    return {
      kind: "review",
      issueCodes: ["changed_since_last_import"],
      detail: `${skipped.join(". ")}. The stored order was left as it is.`,
    };
  }
  if (skipped.length > 0) {
    return {
      kind: "apply",
      reasons: [...reasons, `review:${skipped.join("; ")}`],
    };
  }
  if (reasons.length === 0) {
    return { kind: "apply", reasons: ["sheet_text"] };
  }
  return { kind: "apply", reasons };
}

const HUMAN_LOCKED_SQL = `
            (
              EXISTS (
                SELECT 1 FROM order_status_history AS h
                WHERE h.order_id = o.id
                  AND h.change_source IN ('user', 'returns_scan')
              )
              OR EXISTS (
                SELECT 1 FROM audit_log AS a
                WHERE a.table_name = 'orders' AND a.row_id = o.id AND a.action = 'update'
              )
              OR EXISTS (
                SELECT 1
                FROM shipment_orders AS so
                JOIN shipments AS s ON s.id = so.shipment_id
                WHERE so.order_id = o.id
                  AND (
                    s.booking_source IS DISTINCT FROM 'import'
                    OR s.courier_booking_ref IS NOT NULL
                  )
              )
              OR EXISTS (
                SELECT 1
                FROM shipment_orders AS so
                JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
                WHERE so.order_id = o.id AND e.source = 'manual'
              )
              OR o.exchange_reason IN ('customer_choice', 'our_mistake')
              OR EXISTS (
                SELECT 1 FROM orders AS replacement
                WHERE replacement.original_order_id = o.id AND replacement.deleted_at IS NULL
              )
            ) AS human_locked,
            EXISTS (
              SELECT 1
              FROM shipment_orders AS so
              JOIN settlement_lines AS sl ON sl.shipment_id = so.shipment_id
              WHERE so.order_id = o.id AND NOT sl.is_void
            ) AS settled,
            o.status IN ('dispatched', 'delivered', 'returned') AS dispatched_or_later,
            EXISTS (
              SELECT 1 FROM order_status_history AS h
              WHERE h.order_id = o.id AND h.change_source = 'shopify'
            ) AS shopify_owned,
            (
              EXISTS (
                SELECT 1 FROM order_status_history AS h
                WHERE h.order_id = o.id AND h.change_source = 'courier'
              )
              OR EXISTS (
                SELECT 1
                FROM shipment_orders AS so
                JOIN shipment_tracking_events AS e ON e.shipment_id = so.shipment_id
                WHERE so.order_id = o.id AND e.source = 'api'
              )
            ) AS tracking_owned`;

type SnapshotRow = {
  source_key: string;
  order_id: string;
  order_no: string;
  status: SheetOrderStatus;
  sale_amount: string;
  advance_received: string;
  payment_mode: "cod" | "bank_prepaid";
  payment_status: string;
  cancel_pending: boolean;
  courier_returned: boolean;
  sale_amount_unknown: boolean;
  human_locked: boolean;
  settled: boolean;
  dispatched_or_later: boolean;
  shopify_owned: boolean;
  tracking_owned: boolean;
};

export async function loadOrderSnapshots(
  client: SqlClient,
  sourceName: string,
  extraOrders: ReadonlyArray<{ sourceKey: string; orderId: string }> = [],
): Promise<Map<string, StoredOrderSnapshot>> {
  const orders = await client.query<SnapshotRow>(
    `SELECT l.source_key,
            o.id::text AS order_id,
            o.order_no,
            o.status::text AS status,
            o.sale_amount::text AS sale_amount,
            o.advance_received::text AS advance_received,
            o.payment_mode::text AS payment_mode,
            o.payment_status::text AS payment_status,
            o.cancel_pending,
            o.courier_returned_at IS NOT NULL AS courier_returned,
            o.sale_amount_unknown,
            ${HUMAN_LOCKED_SQL}
     FROM import_row_links AS l
     JOIN orders AS o ON o.id = l.target_id AND l.target_table = 'orders'
     WHERE l.source_name = $1 AND o.deleted_at IS NULL`,
    [sourceName],
  );

  if (extraOrders.length > 0) {
    const extra = await client.query<SnapshotRow>(
      `SELECT extra.source_key,
              o.id::text AS order_id,
              o.order_no,
              o.status::text AS status,
              o.sale_amount::text AS sale_amount,
              o.advance_received::text AS advance_received,
              o.payment_mode::text AS payment_mode,
              o.payment_status::text AS payment_status,
              o.cancel_pending,
              o.courier_returned_at IS NOT NULL AS courier_returned,
              o.sale_amount_unknown,
              ${HUMAN_LOCKED_SQL}
       FROM unnest($1::text[], $2::bigint[]) AS extra(source_key, order_id)
       JOIN orders AS o ON o.id = extra.order_id
       WHERE o.deleted_at IS NULL`,
      [extraOrders.map((row) => row.sourceKey), extraOrders.map((row) => row.orderId)],
    );
    orders.rows.push(...extra.rows);
  }

  const orderIds = [...new Set(orders.rows.map((row) => row.order_id))];
  const lines = await client.query<{
    order_id: string;
    line_no: number;
    sku_text: string;
    qty: number;
    unit_price: string;
    unit_cost: string | null;
  }>(
    `SELECT ol.order_id::text AS order_id,
            ol.line_no,
            coalesce(ol.sku_text_raw, s.sku_code, '') AS sku_text,
            ol.qty,
            ol.unit_price::text AS unit_price,
            ol.unit_cost_snapshot::text AS unit_cost
     FROM order_lines AS ol
     LEFT JOIN skus AS s ON s.id = ol.sku_id
     WHERE ol.removed_at IS NULL
       AND ol.order_id = ANY ($1::bigint[])
     ORDER BY ol.order_id, ol.line_no`,
    [orderIds],
  );

  const linesByOrder = new Map<string, StoredOrderSnapshot["lines"]>();
  for (const line of lines.rows) {
    const list = linesByOrder.get(line.order_id) ?? [];
    list.push({
      lineNo: line.line_no,
      skuText: line.sku_text,
      qty: line.qty,
      unitPrice: line.unit_price,
      unitCost: line.unit_cost,
    });
    linesByOrder.set(line.order_id, list);
  }

  const map = new Map<string, StoredOrderSnapshot>();
  for (const row of orders.rows) {
    map.set(row.source_key, {
      sourceKey: row.source_key,
      orderId: row.order_id,
      orderNo: row.order_no,
      status: row.status,
      saleAmount: row.sale_amount,
      advanceReceived: row.advance_received,
      paymentMode: row.payment_mode,
      paymentStatus: row.payment_status,
      cancelPending: row.cancel_pending,
      courierReturned: row.courier_returned,
      saleAmountUnknown: row.sale_amount_unknown,
      humanLocked: row.human_locked,
      settled: row.settled,
      dispatchedOrLater: row.dispatched_or_later,
      shopifyOwned: row.shopify_owned,
      trackingOwned: row.tracking_owned,
      lines: linesByOrder.get(row.order_id) ?? [],
    });
  }
  return map;
}

export async function applyOrderReimport(
  client: SqlClient,
  input: {
    runId: string;
    sourceName: string;
    row: PlannedOrderRow;
    stored: StoredOrderSnapshot;
    decision: Extract<ReapplyDecision, { kind: "apply" }>;
    snapshot: Date;
    startedBy: string | null;
    example: boolean;
  },
): Promise<{ fullyApplied: boolean; reviewDetail: string | null }> {
  const { row, stored } = input;
  const cutover = await openingStockCutoverDone(client);
  let current = stored.status;
  const target = row.status ?? stored.status;
  const steps = stored.trackingOwned ? [] : (statusSteps(current, target) ?? []);
  const newlyDelivered = steps.includes("delivered");
  const newlyReturned = steps.includes("returned");
  const newlyDispatched = steps.includes("dispatched") || (current !== "dispatched" && target === "dispatched");

  if (!stored.shopifyOwned && input.decision.reasons.includes("amounts") && row.saleAmount && row.paymentMode) {
    await client.query(
      `UPDATE orders
       SET sale_amount = $2,
           sale_amount_unknown = $3,
           advance_received = $4,
           payment_mode = $5,
           payment_status = CASE WHEN payment_status = 'remitted' THEN payment_status ELSE $6::payment_status END
       WHERE id = $1::bigint`,
      [
        stored.orderId,
        row.saleAmount,
        row.saleAmountUnknown,
        row.advanceReceived,
        row.paymentMode,
        row.paymentStatus ?? stored.paymentStatus,
      ],
    );
    await replaceLines(client, stored.orderId, row.lines);
  } else if (input.decision.reasons.includes("cost_fill")) {
    await fillMissingCosts(client, stored, row.lines, input.startedBy);
  }

  if (row.cancelPending !== stored.cancelPending) {
    await client.query(`UPDATE orders SET cancel_pending = $2 WHERE id = $1::bigint`, [stored.orderId, row.cancelPending]);
  }

  await client.query(`SELECT set_config('selection.history_import', '1', true)`);
  for (const step of steps) {
    const at = await nextImportHistoryAt(client, stored.orderId, runDateStamp(input.snapshot));
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail, changed_by, changed_at)
       VALUES ($1::bigint, $2::order_status, $3::order_status, 'import', $4, $5, $6::timestamptz)`,
      [stored.orderId, current, step, row.stageSource || "daily sheet re-import", input.startedBy, at],
    );
    current = step;
  }
  await client.query(`SELECT set_config('selection.history_import', '', true)`);

  if (newlyDispatched && cutover) {
    await postDispatchStockIfNeeded(client, stored.orderId, input.snapshot, input.startedBy);
  }

  if (newlyReturned || row.courierReturnedAt) {
    await client.query(
      `UPDATE orders
       SET courier_returned_at = coalesce(courier_returned_at, $2::timestamptz)
       WHERE id = $1::bigint`,
      [stored.orderId, row.courierReturnedAt ?? runDateStamp(input.snapshot)],
    );
  }

  await syncShipmentToOrder(client, stored.orderId, current, input.snapshot, newlyDelivered, newlyReturned);

  const leftover = input.decision.reasons.find((reason) => reason.startsWith("review:"));
  return {
    fullyApplied: leftover === undefined,
    reviewDetail: leftover ? leftover.slice("review:".length) : null,
  };
}

async function fillMissingCosts(
  client: SqlClient,
  stored: StoredOrderSnapshot,
  lines: PlannedOrderLine[],
  actor: string | null,
): Promise<void> {
  for (const line of lines) {
    const current = stored.lines.find((item) => item.lineNo === line.lineNo);
    if (!current || !costMissing(current.unitCost) || !line.unitCost || costMissing(line.unitCost)) continue;
    const updated = await client.query<{ id: string }>(
      `UPDATE order_lines
       SET unit_cost_snapshot = $3
       WHERE order_id = $1::bigint AND line_no = $2 AND removed_at IS NULL
         AND (unit_cost_snapshot IS NULL OR unit_cost_snapshot = 0)
       RETURNING id::text AS id`,
      [stored.orderId, line.lineNo, line.unitCost],
    );
    const lineId = updated.rows[0]?.id;
    if (!lineId) continue;
    await client.query(
      `INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, reason, changed_by)
       VALUES ('order_lines', $1::bigint, 'update', $2::jsonb, $3::jsonb, $4, $5::bigint)`,
      [
        lineId,
        JSON.stringify({ unit_cost_snapshot: current.unitCost }),
        JSON.stringify({ unit_cost_snapshot: line.unitCost }),
        "Sheet re-import filled a missing product cost.",
        actor,
      ],
    );
  }
}

async function replaceLines(client: SqlClient, orderId: string, lines: PlannedOrderLine[]): Promise<void> {
  await client.query(
    `UPDATE order_lines SET removed_at = now() WHERE order_id = $1::bigint AND removed_at IS NULL`,
    [orderId],
  );
  for (const line of lines) {
    const existing = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM order_lines WHERE order_id = $1::bigint AND line_no = $2`,
      [orderId, line.lineNo],
    );
    if (existing.rows[0]) {
      await client.query(
        `UPDATE order_lines
         SET sku_id = $3, sku_text_raw = $4, product_title = $5, qty = $6, unit_price = $7,
             unit_cost_snapshot = $8, removed_at = NULL
         WHERE order_id = $1::bigint AND line_no = $2`,
        [orderId, line.lineNo, line.skuId, line.skuTextRaw, line.productTitle, line.qty, line.unitPrice, line.unitCost],
      );
    } else {
      await client.query(
        `INSERT INTO order_lines (
           order_id, line_no, sku_id, sku_text_raw, product_title, qty, unit_price, line_discount, unit_cost_snapshot
         ) VALUES ($1::bigint, $2, $3, $4, $5, $6, $7, 0, $8)`,
        [orderId, line.lineNo, line.skuId, line.skuTextRaw, line.productTitle, line.qty, line.unitPrice, line.unitCost],
      );
    }
  }
}

async function postDispatchStockIfNeeded(
  client: SqlClient,
  orderId: string,
  snapshot: Date,
  actor: string | null,
): Promise<void> {
  const shipment = await client.query<{ id: string }>(
    `SELECT s.id::text AS id
     FROM shipment_orders AS so
     JOIN shipments AS s ON s.id = so.shipment_id
     WHERE so.order_id = $1::bigint AND so.is_active`,
    [orderId],
  );
  const shipmentId = shipment.rows[0]?.id;
  if (!shipmentId || !actor) return;
  await client.query(`SELECT post_dispatch_stock($1::bigint[], $2::timestamptz, $3::bigint)`, [
    [shipmentId],
    snapshot.toISOString(),
    actor,
  ]);
}

async function syncShipmentToOrder(
  client: SqlClient,
  orderId: string,
  status: SheetOrderStatus,
  snapshot: Date,
  newlyDelivered: boolean,
  newlyReturned: boolean,
): Promise<void> {
  const found = await client.query<{ id: string; status: string }>(
    `SELECT s.id::text AS id, s.status::text AS status
     FROM shipment_orders AS so
     JOIN shipments AS s ON s.id = so.shipment_id
     WHERE so.order_id = $1::bigint AND so.is_active`,
    [orderId],
  );
  const shipment = found.rows[0];
  if (!shipment) return;

  const target = shipmentTarget(status, shipment.status);
  if (!target || target === shipment.status) {
    if (newlyDelivered) {
      await setShipmentTimes(client, shipment.id, "delivered", snapshot);
    }
    return;
  }
  await moveShipmentForward(client, shipment.id, shipment.status, target, snapshot, newlyDelivered, newlyReturned);
}

function shipmentTarget(orderStatus: SheetOrderStatus, shipmentStatus: string): string | null {
  if (orderStatus === "cancelled") return shipmentStatus === "booked" ? "cancelled" : null;
  if (orderStatus === "returned") {
    if (shipmentStatus === "delivered" || shipmentStatus === "returned") return shipmentStatus;
    return "returned";
  }
  if (orderStatus === "delivered") return "delivered";
  if (orderStatus === "dispatched") {
    if (shipmentStatus === "booked") return "picked_up";
    return shipmentStatus;
  }
  return null;
}

const SHIP_NEXT: Record<string, readonly string[]> = {
  booked: ["picked_up", "in_transit", "out_for_delivery", "cancelled"],
  picked_up: ["in_transit", "out_for_delivery", "delivered", "returned", "lost"],
  in_transit: ["out_for_delivery", "delivered", "returned", "lost"],
  out_for_delivery: ["delivered", "returned", "lost"],
};

async function moveShipmentForward(
  client: SqlClient,
  shipmentId: string,
  from: string,
  to: string,
  snapshot: Date,
  newlyDelivered: boolean,
  newlyReturned: boolean,
): Promise<void> {
  let current = from;
  const guard = 8;
  for (let i = 0; i < guard && current !== to; i += 1) {
    const options = SHIP_NEXT[current] ?? [];
    const next = options.includes(to) ? to : options.includes("picked_up") ? "picked_up" : options[0];
    if (!next) break;
    await client.query("SELECT set_config('selection.shipment_status_write', '1', true)");
    await client.query(
      `UPDATE shipments
       SET status = $2::shipment_status,
           picked_up_at = CASE WHEN $2 IN ('picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'returned') THEN coalesce(picked_up_at, $3::timestamptz) ELSE picked_up_at END,
           delivered_at = CASE WHEN $2 = 'delivered' THEN coalesce(delivered_at, $3::timestamptz) ELSE delivered_at END,
           returned_at = CASE WHEN $2 = 'returned' THEN coalesce(returned_at, $3::timestamptz) ELSE returned_at END,
           cancelled_at = CASE WHEN $2 = 'cancelled' THEN $3::timestamptz ELSE cancelled_at END
       WHERE id = $1::bigint`,
      [shipmentId, next, snapshot.toISOString()],
    );
    await client.query("SELECT set_config('selection.shipment_status_write', '', true)");
    current = next;
  }
  if (newlyDelivered && current === "delivered") {
    await setShipmentTimes(client, shipmentId, "delivered", snapshot);
  }
  if (newlyReturned && current === "returned") {
    await setShipmentTimes(client, shipmentId, "returned", snapshot);
  }
}

async function setShipmentTimes(
  client: SqlClient,
  shipmentId: string,
  kind: "delivered" | "returned",
  snapshot: Date,
): Promise<void> {
  await client.query("SELECT set_config('selection.shipment_status_write', '1', true)");
  if (kind === "delivered") {
    await client.query(
      `UPDATE shipments SET delivered_at = $2::timestamptz WHERE id = $1::bigint AND delivered_at IS NULL`,
      [shipmentId, snapshot.toISOString()],
    );
  } else {
    await client.query(
      `UPDATE shipments SET returned_at = $2::timestamptz WHERE id = $1::bigint AND returned_at IS NULL`,
      [shipmentId, snapshot.toISOString()],
    );
  }
  await client.query("SELECT set_config('selection.shipment_status_write', '', true)");
}

export async function closeAutoResolvedReviews(
  client: SqlClient,
  input: { area: "orders" | "shipments" | "skus_products"; sourceName: string; sourceKey: string },
): Promise<void> {
  await client.query(
    `UPDATE import_review_items
     SET status = 'skipped',
         resolved_at = now(),
         resolution_note = 'Auto-resolved: the stored row already matches the sheet, or tracking already holds a newer status.'
     WHERE area = $1
       AND source_name = $2
       AND source_key = $3
       AND status = 'open'
       AND issue_code IN ('changed_since_last_import', 'human_edited')`,
    [input.area, input.sourceName, input.sourceKey],
  );
}

export async function updateLinkHashes(
  client: SqlClient,
  sourceName: string,
  sourceKey: string,
  hash: string,
): Promise<void> {
  await client.query(
    `UPDATE import_row_links
     SET content_sha256 = $3
     WHERE source_name = $1 AND (source_key = $2 OR source_key LIKE $2 || ':%')`,
    [sourceName, sourceKey, hash],
  );
}

export async function reportMissingFromSheet(
  client: SqlClient,
  input: { runId: string; sourceName: string; area: "orders" | "shipments"; seen: ReadonlySet<string> },
): Promise<number> {
  const links = await client.query<{ source_key: string }>(
    `SELECT DISTINCT source_key
     FROM import_row_links
     WHERE source_name = $1
       AND source_key NOT LIKE '%:L%'
       AND source_key NOT LIKE '%:sku:%'
       AND source_key NOT LIKE '%:link'`,
    [input.sourceName],
  );
  let missing = 0;
  for (const row of links.rows) {
    if (input.seen.has(row.source_key)) continue;
    missing += 1;
    await client.query(
      `INSERT INTO import_review_items (
         import_run_id, area, issue_code, source_name, source_key, raw_values, detail
       ) VALUES ($1, $2, 'missing_from_sheet', $3, $4, '{}'::jsonb, $5)
       ON CONFLICT (area, issue_code, source_name, source_key) DO UPDATE
         SET detail = EXCLUDED.detail,
             import_run_id = EXCLUDED.import_run_id
         WHERE import_review_items.status = 'open'`,
      [
        input.runId,
        input.area,
        input.sourceName,
        row.source_key,
        "This source key was imported earlier and is not in this sheet export. The stored row was left as it is. Nothing was deleted.",
      ],
    );
  }
  return missing;
}
