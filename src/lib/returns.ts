import { WAREHOUSE_ACTOR_EMAIL } from "@/lib/actors";
import { query, withTransaction } from "@/lib/db";
import type { ReturnKind, ReturnReason } from "@/lib/returns-format";

export type OpenReturnBatch = {
  id: string;
  batch_no: string;
};

export type ScanOutcome =
  | { kind: "choose"; matchCount: number }
  | { kind: "invalid" }
  | { kind: "not_found" }
  | { kind: "duplicate"; shipmentId: string }
  | { kind: "matched"; shipmentId: string; scanId: string };

export type CnMatch = {
  shipment_id: string;
  courier_id: string;
  courier: string;
  order_nos: string;
  shipment_status: string;
};

export type DraftLine = {
  order_line_id: string;
  order_id: string;
  order_no: string;
  order_status: string;
  customer_name: string | null;
  qty: number;
  sku_code: string | null;
  sku_text_raw: string | null;
  example: boolean;
};

export type ReturnDraft = {
  shipment_id: string | null;
  order_id: string | null;
  cn: string | null;
  courier: string | null;
  shipment_status: string | null;
  lines: DraftLine[];
  example: boolean;
  blocked_reason: string | null;
  existing_receipt_no: string | null;
  existing_batch_no: string | null;
  existing_received_at: Date | null;
  existing_received_by: string | null;
};

export type PendingReturn = {
  shipment_id: string;
  cn: string | null;
  courier: string | null;
  courier_returned_at: Date | null;
  days: number | null;
  order_nos: string;
  example: boolean;
};

export type NotFoundScan = {
  id: string;
  cn_norm: string;
  courier: string | null;
  reason: string;
  first_seen_at: Date;
  days_open: number;
  shipment_exists_now: boolean;
  example: boolean;
};

export type OrderReturnLine = {
  receipt_id: string;
  receipt_no: string;
  return_kind: string;
  return_reason: string;
  received_at: Date;
  status_conflict: boolean;
  status_conflict_note: string | null;
  qty_sellable: number;
  qty_damaged: number;
  qty_missing: number;
  sku_label: string | null;
};

export type ReturnLineInput = {
  order_line_id: string;
  qty_sellable: number;
  qty_damaged: number;
  qty_missing: number;
};

type SaveResult = { ok: true; receiptNo: string; orderNos: string } | { ok: false; error: string };

type PgError = Error & { code?: string; constraint?: string };

function pgError(err: unknown): PgError | null {
  if (!(err instanceof Error)) return null;
  return err as PgError;
}

export function returnError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
  if (err.message.includes("placeholder user")) return err.message;
  const pg = pgError(err);
  const first = (err.message.split("\n")[0] ?? "").replace(/^error:\s*/i, "");
  if (pg?.code === "55000") return first;
  if (
    pg?.constraint === "return_receipts_one_live_per_shipment" ||
    pg?.constraint === "return_receipts_one_live_per_order_nocn" ||
    first.includes("return_receipts_one_live")
  ) {
    return "This parcel was already received.";
  }
  return "Could not save. Check the form and try again.";
}

async function actorId(): Promise<string> {
  const rows = await query<{ id: string }>(`SELECT id::text FROM users WHERE email = $1`, [
    WAREHOUSE_ACTOR_EMAIL,
  ]);
  const id = rows[0]?.id;
  if (!id) throw new Error("The dispatch placeholder user is missing. Run migrations.");
  return id;
}

export async function latestOpenBatch(): Promise<OpenReturnBatch | null> {
  const rows = await query<OpenReturnBatch>(`
    SELECT id::text, batch_no
    FROM return_batches
    WHERE status = 'open'
      AND batch_no NOT LIKE 'R-EX-%'
    ORDER BY opened_at DESC, id DESC
    LIMIT 1
  `);
  return rows[0] ?? null;
}

export async function openNewReturnBatch(): Promise<string> {
  const actor = await actorId();
  const rows = await query<{ batch_no: string }>(
    `
    SELECT batch_no
    FROM return_batches
    WHERE id = open_return_batch($1::bigint)
    `,
    [actor],
  );
  const batchNo = rows[0]?.batch_no;
  if (!batchNo) throw new Error("Could not open a returns batch.");
  return batchNo;
}

export async function scanReturnCn(raw: string, courierId: string | null): Promise<ScanOutcome> {
  const actor = await actorId();
  const rows = await query<{
    scan_id: string | null;
    result: string | null;
    shipment_id: string | null;
    match_count: number;
  }>(
    `
    SELECT scan_id::text, result::text, shipment_id::text, match_count
    FROM record_return_scan(
      current_return_batch($1::bigint),
      $2,
      $1::bigint,
      $3::bigint
    )
    `,
    [actor, raw, courierId],
  );
  const row = rows[0];
  if (!row) throw new Error("The scan did not return a result.");
  if (row.match_count > 1 && !row.scan_id) {
    return { kind: "choose", matchCount: row.match_count };
  }
  if (row.result === "invalid_format") return { kind: "invalid" };
  if (row.result === "not_found") return { kind: "not_found" };
  if (row.result === "duplicate" && row.shipment_id) {
    return { kind: "duplicate", shipmentId: row.shipment_id };
  }
  if (row.result === "matched" && row.shipment_id && row.scan_id) {
    return { kind: "matched", shipmentId: row.shipment_id, scanId: row.scan_id };
  }
  throw new Error("The scan did not return a result.");
}

export function listCnMatches(raw: string): Promise<CnMatch[]> {
  return query<CnMatch>(
    `
    SELECT
      s.id::text AS shipment_id,
      s.courier_id::text AS courier_id,
      c.name AS courier,
      s.status::text AS shipment_status,
      coalesce(string_agg(o.order_no, ', ' ORDER BY o.order_no), '') AS order_nos
    FROM shipments AS s
    JOIN couriers AS c ON c.id = s.courier_id
    LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    LEFT JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
    WHERE s.cn = normalize_return_cn($1)
    GROUP BY s.id, c.name
    ORDER BY c.name, s.id
    `,
    [raw],
  );
}

const DRAFT_LINES = `
  SELECT
    ol.id::text AS order_line_id,
    o.id::text AS order_id,
    o.order_no,
    o.status::text AS order_status,
    coalesce(cu.name, o.ship_name) AS customer_name,
    ol.qty,
    sk.sku_code,
    ol.sku_text_raw,
    o.notes LIKE 'EXAMPLE:%' AS example
  FROM orders AS o
  LEFT JOIN customers AS cu ON cu.id = o.customer_id
  JOIN order_lines AS ol ON ol.order_id = o.id AND ol.removed_at IS NULL
  LEFT JOIN skus AS sk ON sk.id = ol.sku_id
`;

function blockedReason(
  shipmentStatus: string | null,
  lines: DraftLine[],
): string | null {
  if (shipmentStatus && ["booked", "cancelled", "lost"].includes(shipmentStatus)) {
    return "This parcel has not been handed over.";
  }
  if (lines.length === 0) return "This parcel has no order lines.";
  if (lines.some((line) => !["dispatched", "delivered", "returned"].includes(line.order_status))) {
    return "Only a dispatched or delivered order can be received.";
  }
  return null;
}

export async function getReturnDraft(args: {
  shipmentId?: string | null;
  orderId?: string | null;
}): Promise<ReturnDraft | null> {
  let shipmentId = args.shipmentId ?? null;
  const orderId = args.orderId ?? null;
  if (!shipmentId && orderId) {
    const shipments = await query<{ id: string }>(
      `
      SELECT s.id::text
      FROM shipment_orders AS so
      JOIN shipments AS s ON s.id = so.shipment_id
      WHERE so.order_id = $1::bigint
        AND so.is_active
      ORDER BY s.id
      `,
      [orderId],
    );
    if (shipments.length === 1) shipmentId = shipments[0]?.id ?? null;
  }

  if (shipmentId) {
    const headers = await query<{
      shipment_id: string;
      cn: string | null;
      courier: string | null;
      shipment_status: string;
      existing_receipt_no: string | null;
      existing_batch_no: string | null;
      existing_received_at: Date | null;
      existing_received_by: string | null;
    }>(
      `
      SELECT
        s.id::text AS shipment_id,
        s.cn,
        c.name AS courier,
        s.status::text AS shipment_status,
        r.receipt_no AS existing_receipt_no,
        b.batch_no AS existing_batch_no,
        r.received_at AS existing_received_at,
        u.display_name AS existing_received_by
      FROM shipments AS s
      LEFT JOIN couriers AS c ON c.id = s.courier_id
      LEFT JOIN return_receipts AS r
        ON r.shipment_id = s.id AND r.status = 'received'
      LEFT JOIN return_batches AS b ON b.id = r.batch_id
      LEFT JOIN users AS u ON u.id = r.received_by
      WHERE s.id = $1::bigint
      `,
      [shipmentId],
    );
    const header = headers[0];
    if (!header) return null;
    const lines = await query<DraftLine>(
      `
      ${DRAFT_LINES}
      JOIN shipment_orders AS so ON so.order_id = o.id AND so.is_active
      WHERE so.shipment_id = $1::bigint
        AND o.deleted_at IS NULL
      ORDER BY o.order_no, ol.line_no
      `,
      [shipmentId],
    );
    return {
      shipment_id: header.shipment_id,
      order_id: null,
      cn: header.cn,
      courier: header.courier,
      shipment_status: header.shipment_status,
      lines,
      example: lines.some((line) => line.example),
      blocked_reason: header.existing_receipt_no ? null : blockedReason(header.shipment_status, lines),
      existing_receipt_no: header.existing_receipt_no,
      existing_batch_no: header.existing_batch_no,
      existing_received_at: header.existing_received_at,
      existing_received_by: header.existing_received_by,
    };
  }

  if (!orderId) return null;
  const lines = await query<DraftLine>(
    `
    ${DRAFT_LINES}
    WHERE o.id = $1::bigint
      AND o.deleted_at IS NULL
    ORDER BY ol.line_no
    `,
    [orderId],
  );
  if (lines.length === 0) {
    const exists = await query<{ id: string }>(
      `SELECT id::text FROM orders WHERE id = $1::bigint AND deleted_at IS NULL`,
      [orderId],
    );
    if (exists.length === 0) return null;
  }
  const existing = await query<{
    receipt_no: string;
    batch_no: string | null;
    received_at: Date;
    received_by: string | null;
  }>(
    `
    SELECT r.receipt_no, b.batch_no, r.received_at, u.display_name AS received_by
    FROM return_receipts AS r
    LEFT JOIN return_batches AS b ON b.id = r.batch_id
    LEFT JOIN users AS u ON u.id = r.received_by
    WHERE r.order_id = $1::bigint
      AND r.shipment_id IS NULL
      AND r.status = 'received'
    `,
    [orderId],
  );
  const prior = existing[0];
  return {
    shipment_id: null,
    order_id: orderId,
    cn: null,
    courier: null,
    shipment_status: null,
    lines,
    example: lines.some((line) => line.example),
    blocked_reason: prior ? null : blockedReason(null, lines),
    existing_receipt_no: prior?.receipt_no ?? null,
    existing_batch_no: prior?.batch_no ?? null,
    existing_received_at: prior?.received_at ?? null,
    existing_received_by: prior?.received_by ?? null,
  };
}

export async function lookupReturnOrder(orderNo: string): Promise<
  | { ok: true; orderId: string; shipmentId: string | null; orderNo: string }
  | { ok: false; error: string }
> {
  const orders = await query<{ id: string; order_no: string; status: string }>(
    `
    SELECT id::text, order_no, status::text
    FROM orders
    WHERE deleted_at IS NULL
      AND order_no IN ($1, '#' || $1)
    ORDER BY CASE WHEN order_no = $1 THEN 0 ELSE 1 END, id
    LIMIT 1
    `,
    [orderNo],
  );
  const order = orders[0];
  if (!order) return { ok: false, error: "No order with that number." };

  const shipments = await query<{ id: string; status: string }>(
    `
    SELECT s.id::text, s.status::text
    FROM shipment_orders AS so
    JOIN shipments AS s ON s.id = so.shipment_id
    WHERE so.order_id = $1::bigint
      AND so.is_active
    ORDER BY s.id
    `,
    [order.id],
  );
  if (shipments.length > 1) {
    return { ok: false, error: "This order is on more than one parcel. Scan the CN." };
  }
  const shipment = shipments[0];
  if (shipment && ["booked", "cancelled", "lost"].includes(shipment.status)) {
    return { ok: false, error: "This parcel has not been handed over." };
  }
  if (!shipment && !["delivered", "returned"].includes(order.status)) {
    return { ok: false, error: "This order has not been dispatched." };
  }
  return {
    ok: true,
    orderId: order.id,
    shipmentId: shipment?.id ?? null,
    orderNo: order.order_no,
  };
}

export async function findOrderIdByNo(orderNo: string): Promise<string | null> {
  const rows = await query<{ id: string }>(
    `
    SELECT id::text
    FROM orders
    WHERE deleted_at IS NULL
      AND order_no IN ($1, '#' || $1)
    ORDER BY CASE WHEN order_no = $1 THEN 0 ELSE 1 END, id
    LIMIT 1
    `,
    [orderNo],
  );
  return rows[0]?.id ?? null;
}

export async function saveReturnReceipt(input: {
  shipmentId: string | null;
  orderId: string | null;
  scanId: string | null;
  linkId: string | null;
  rawScan: string;
  kind: ReturnKind;
  reason: ReturnReason;
  reasonNote: string;
  replacementOrderId: string | null;
  lines: ReturnLineInput[];
}): Promise<SaveResult> {
  try {
    const actor = await actorId();
    const payload = JSON.stringify(
      input.lines.map((line) => ({
        order_line_id: Number(line.order_line_id),
        qty_sellable: line.qty_sellable,
        qty_damaged: line.qty_damaged,
        qty_missing: line.qty_missing,
      })),
    );
    const saved = await withTransaction(async (client) => {
      const batch = await client.query<{ id: string }>(
        `SELECT current_return_batch($1::bigint)::text AS id`,
        [actor],
      );
      const batchId = batch.rows[0]?.id;
      if (!batchId) throw new Error("Could not open a returns batch.");
      const params = [
        input.shipmentId,
        input.orderId,
        batchId,
        input.rawScan,
        input.kind,
        input.reason,
        input.reasonNote.length > 0 ? input.reasonNote : null,
        input.replacementOrderId,
        payload,
        actor,
        input.scanId,
      ];
      const receipt = input.linkId
        ? await client.query<{ id: string }>(
            `
            SELECT link_return_not_found(
              $1::bigint,
              $2::bigint,
              $3::bigint,
              $4,
              $5::return_kind,
              $6::return_reason,
              $7,
              $8::bigint,
              $9::jsonb,
              $10::bigint,
              NULL
            )::text AS id
            `,
            [
              input.linkId,
              input.shipmentId,
              batchId,
              input.rawScan,
              input.kind,
              input.reason,
              input.reasonNote.length > 0 ? input.reasonNote : null,
              input.replacementOrderId,
              payload,
              actor,
            ],
          )
        : await client.query<{ id: string }>(
            `
            SELECT receive_return_receipt(
              $1::bigint,
              $2::bigint,
              $3::bigint,
              $4,
              $5::return_kind,
              $6::return_reason,
              $7,
              $8::bigint,
              $9::jsonb,
              $10::bigint,
              NULL,
              $11::bigint
            )::text AS id
            `,
            params,
          );
      const receiptId = receipt.rows[0]?.id;
      if (!receiptId) throw new Error("The receipt was not saved.");
      const summary = await client.query<{ receipt_no: string; order_nos: string | null }>(
        `
        SELECT
          r.receipt_no,
          coalesce(
            (
              SELECT string_agg(o.order_no, ', ' ORDER BY o.order_no)
              FROM shipment_orders AS so
              JOIN orders AS o ON o.id = so.order_id
              WHERE so.shipment_id = r.shipment_id
                AND so.is_active
            ),
            (SELECT order_no FROM orders WHERE id = r.order_id)
          ) AS order_nos
        FROM return_receipts AS r
        WHERE r.id = $1::bigint
        `,
        [receiptId],
      );
      return {
        receiptNo: summary.rows[0]?.receipt_no ?? receiptId,
        orderNos: summary.rows[0]?.order_nos ?? "",
      };
    });
    return { ok: true, receiptNo: saved.receiptNo, orderNos: saved.orderNos };
  } catch (err) {
    return { ok: false, error: returnError(err) };
  }
}

export async function closeNotFoundScan(queueId: string, status: "scan_error" | "ignored", note: string): Promise<SaveResult> {
  try {
    const actor = await actorId();
    await query(
      `SELECT resolve_return_not_found($1::bigint, $2::return_not_found_status, $3, $4::bigint)`,
      [queueId, status, note, actor],
    );
    return { ok: true, receiptNo: "", orderNos: "" };
  } catch (err) {
    return { ok: false, error: returnError(err) };
  }
}

export function listPendingReturns(): Promise<PendingReturn[]> {
  return query<PendingReturn>(`
    SELECT
      v.shipment_id::text,
      v.cn,
      v.courier,
      v.courier_returned_at,
      v.days_since_courier_returned::int AS days,
      coalesce(array_to_string(v.order_nos, ', '), '') AS order_nos,
      coalesce((
        SELECT bool_or(o.notes LIKE 'EXAMPLE:%')
        FROM shipment_orders AS so
        JOIN orders AS o ON o.id = so.order_id
        WHERE so.shipment_id = v.shipment_id
      ), false) AS example
    FROM returns_courier_returned_not_received AS v
    ORDER BY v.days_since_courier_returned DESC NULLS LAST, v.shipment_id
  `);
}

export function listOpenNotFound(): Promise<NotFoundScan[]> {
  return query<NotFoundScan>(`
    SELECT
      v.id::text,
      v.cn_norm,
      v.courier,
      v.reason::text AS reason,
      v.first_seen_at,
      v.days_open::int AS days_open,
      v.shipment_exists_now,
      EXISTS (
        SELECT 1
        FROM return_not_found_queue AS q
        JOIN return_scans AS sc ON sc.id = q.scan_id
        JOIN return_batches AS b ON b.id = sc.batch_id
        WHERE q.id = v.id
          AND (b.batch_no LIKE 'R-EX-%' OR coalesce(b.notes, '') LIKE 'EXAMPLE:%')
      ) AS example
    FROM returns_not_found_open AS v
    ORDER BY v.first_seen_at, v.id
  `);
}

export function listOrderReturnLines(orderId: string): Promise<OrderReturnLine[]> {
  return query<OrderReturnLine>(
    `
    SELECT
      r.id::text AS receipt_id,
      r.receipt_no,
      r.return_kind::text,
      r.return_reason::text,
      r.received_at,
      r.status_conflict,
      r.status_conflict_note,
      l.qty_sellable,
      l.qty_damaged,
      l.qty_missing,
      coalesce(s.sku_code, l.sku_text_raw) AS sku_label
    FROM return_receipts AS r
    JOIN return_receipt_lines AS l ON l.receipt_id = r.id
    LEFT JOIN skus AS s ON s.id = l.sku_id
    WHERE r.status = 'received'
      AND (
        r.order_id = $1::bigint
        OR r.shipment_id IN (
          SELECT so.shipment_id
          FROM shipment_orders AS so
          WHERE so.order_id = $1::bigint
            AND so.is_active
        )
      )
    ORDER BY r.received_at, l.id
    `,
    [orderId],
  );
}
