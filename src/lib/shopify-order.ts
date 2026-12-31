import type { QueryResultRow } from "pg";
import { normalizePkPhone } from "@/lib/phone";
import { normalizeSkuText, parseSkuCode } from "@/lib/sku";
import {
  ShopifyOrderError,
  mapRestOrder,
  prepaidAdvance,
  shopifyPaymentMode,
  shopifyPaymentStatus,
  shopifyStatusRaw,
  tagsHaveCancelPending,
  type MappedShopifyLine,
  type MappedShopifyOrder,
} from "@/lib/shopify-map";
import type { ShopifyOrderTopic } from "@/lib/shopify-hmac";

export type Sql = {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};

export type UpsertAction = "inserted" | "updated" | "unchanged" | "skipped";

export type UpsertOutcome = {
  action: UpsertAction;
  orderId: string;
  orderNo: string;
  unmatchedLines: number;
  status: string;
};

type OrderStatus = "placed" | "confirmed" | "dispatched" | "delivered" | "returned" | "cancelled";

type ExistingOrder = {
  id: string;
  order_no: string;
  channel: string;
  shopify_order_id: string | null;
  status: OrderStatus;
  cancel_pending: boolean;
  sale_amount: string;
  discount_amount: string;
  advance_received: string;
  payment_mode: string;
  payment_status: string;
  shopify_status_raw: string | null;
  customer_id: string | null;
  ship_name: string | null;
  ship_phone: string | null;
  ship_city: string | null;
  ship_address: string | null;
  deleted_at: Date | null;
  imported: boolean;
  has_active_shipment: boolean;
};

type ExistingLine = {
  id: string;
  line_no: number;
  sku_id: string | null;
  sku_text_raw: string | null;
  product_title: string | null;
  qty: number;
  unit_price: string;
  line_discount: string;
  unit_cost_snapshot: string | null;
  shopify_line_item_id: string | null;
  removed_at: Date | null;
};

type PlannedLine = {
  incoming: MappedShopifyLine;
  existing: ExistingLine | null;
  skuId: string | null;
  skuText: string | null;
  removed: boolean;
  cost: string | null;
  queueText: string | null;
  queueReason: "blank_or_missing" | "bad_format" | "not_in_sku_master" | null;
};

// Shopify may open an order as Placed, or as Cancelled when it is already
// cancelled. It may cancel Placed or Confirmed. Confirmed, Dispatched,
// Delivered, and Returned are not copied from fulfillment. A cancel after
// dispatch keeps the status and opens shopify_cancel_reviews. Remitted, the
// courier-returned flag, CN, and stock are not written here.
const SHOPIFY_CAN_CANCEL: readonly OrderStatus[] = ["placed", "confirmed"];
const SHOPIFY_CANCEL_REVIEW: readonly OrderStatus[] = ["dispatched", "delivered", "returned"];
// History imported from the sheet is the source of truth for these statuses.
// A later Shopify poll may attach shopify_order_id and record the raw Shopify
// status, but it must not rewrite sale, discount, payment, lines, or cost
// snapshots. Those figures feed dispatch, returns, and monthly P&L.
const IMPORTED_FINANCIALS_FROZEN: readonly OrderStatus[] = [
  "dispatched",
  "delivered",
  "returned",
  "cancelled",
];

export function shopifyApplyError(error: unknown): ShopifyOrderError | null {
  if (error instanceof ShopifyOrderError) return error;
  const code = pgErrorCode(error);
  if (code === "23505" || code === "23514" || code === "23503" || code === "55000") {
    const message = error instanceof Error ? error.message.split("\n")[0] : "";
    return new ShopifyOrderError(message || "The order could not be stored.");
  }
  return null;
}

export async function acceptShopifyWebhook(
  client: Sql,
  input: { rawBody: string; topic: ShopifyOrderTopic; webhookId: string; shopDomain: string | null },
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  let payload: unknown;
  try {
    payload = JSON.parse(input.rawBody) as unknown;
  } catch {
    return { httpStatus: 400, body: { ok: false, error: "Body is not JSON." } };
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO shopify_webhook_events (webhook_id, topic, shop_domain, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (webhook_id) DO NOTHING
     RETURNING id::text AS id`,
    [input.webhookId, input.topic, input.shopDomain, input.rawBody],
  );
  let eventId = inserted.rows[0]?.id ?? null;
  if (!eventId) {
    const existing = await client.query<{ id: string; processed_at: Date | null }>(
      `SELECT id::text AS id, processed_at
       FROM shopify_webhook_events
       WHERE webhook_id = $1
       FOR UPDATE`,
      [input.webhookId],
    );
    const row = existing.rows[0];
    if (!row) throw new Error("Webhook event was not stored.");
    if (row.processed_at) {
      return { httpStatus: 200, body: { ok: true, duplicate: true } };
    }
    eventId = row.id;
  }

  await client.query("SAVEPOINT shopify_apply");
  try {
    const mapped = mapRestOrder(payload);
    const cutover = await readCutoverSetting(client);
    const outcome = await upsertShopifyOrder(client, mapped, { detail: `Shopify ${input.topic}`, cutover });
    await client.query("RELEASE SAVEPOINT shopify_apply");
    await client.query(
      `UPDATE shopify_webhook_events
       SET processed_at = now(), order_id = $2::bigint, process_error = NULL
       WHERE id = $1::bigint`,
      [eventId, outcome.orderId || null],
    );
    return {
      httpStatus: 200,
      body: { ok: true, duplicate: false, orderNo: outcome.orderNo, action: outcome.action },
    };
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT shopify_apply");
    const applyError = shopifyApplyError(error);
    if (!applyError) throw error;
    await client.query(
      `UPDATE shopify_webhook_events
       SET processed_at = now(), process_error = $2
       WHERE id = $1::bigint`,
      [eventId, clip(applyError.message, 500)],
    );
    return { httpStatus: 200, body: { ok: false, error: applyError.message } };
  }
}

export async function upsertShopifyOrder(
  client: Sql,
  mapped: MappedShopifyOrder,
  input: { detail: string; cutover?: Date | null },
): Promise<UpsertOutcome> {
  const seen = new Set<string>();
  for (const line of mapped.lines) {
    if (seen.has(line.shopifyLineItemId)) {
      throw new ShopifyOrderError(`Line ${line.shopifyLineItemId} is repeated.`);
    }
    seen.add(line.shopifyLineItemId);
  }

  const existing = await lockOrder(client, mapped);
  const statusRaw = shopifyStatusRaw({
    cancelled: mapped.cancelledAt !== null,
    fulfillment: mapped.fulfillmentStatus,
    currency: mapped.currency,
  });
  const shopifyCancelPending = tagsHaveCancelPending(mapped.tags);
  const cancelPending = existing
    ? await keptCancelPending(client, existing.id, existing.cancel_pending, shopifyCancelPending)
    : shopifyCancelPending;
  const paymentMode = shopifyPaymentMode(mapped.gateways);
  const openedCancelled = mapped.cancelledAt !== null;

  if (existing?.imported && IMPORTED_FINANCIALS_FROZEN.includes(existing.status)) {
    return freezeImportedOrder(client, existing, mapped);
  }
  if (existing?.imported && existing.has_active_shipment) {
    return freezeBookedImportedOrder(client, existing, mapped, input.detail);
  }

  const customerId = await upsertCustomer(client, mapped);

  if (!existing) {
    if (createdBeforeCutover(mapped.createdAt, input.cutover ?? null)) {
      return {
        action: "skipped",
        orderId: "",
        orderNo: mapped.orderNo,
        unmatchedLines: 0,
        status: "placed",
      };
    }
    const status: OrderStatus = openedCancelled ? "cancelled" : "placed";
    const paymentStatus = shopifyPaymentStatus(mapped.financialStatus);
    const advance = paymentMode === "cod" ? "0.00" : prepaidAdvance(mapped.totalPrice, mapped.totalOutstanding, mapped.financialStatus);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO orders (
         order_no, channel, shopify_order_id, customer_id,
         ship_name, ship_phone, ship_city, ship_address,
         order_date, status, cancel_pending,
         sale_amount, discount_amount, advance_received,
         payment_mode, payment_status, shopify_status_raw, shopify_synced_at,
         notes
       ) VALUES (
         $1, 'shopify', $2::bigint, $3::bigint,
         $4, $5, $6, $7,
         (($8::timestamptz) AT TIME ZONE 'Asia/Karachi')::date, $9::order_status, $10,
         $11, $12, LEAST($13::numeric, $11::numeric),
         $14::payment_mode, $15::payment_status, $16, now(),
         $17
       )
       RETURNING id::text AS id`,
      [
        mapped.orderNo,
        mapped.shopifyOrderId,
        customerId,
        mapped.shipping.name,
        mapped.shipping.phone,
        mapped.shipping.city,
        mapped.shipping.address,
        mapped.createdAt,
        status,
        cancelPending,
        mapped.totalPrice,
        mapped.totalDiscounts,
        advance,
        paymentMode,
        paymentStatus,
        statusRaw,
        mapped.note,
      ],
    );
    const orderId = inserted.rows[0]?.id;
    if (!orderId) throw new ShopifyOrderError("The order was not stored.");
    await insertHistory(client, orderId, null, status, input.detail);
    const orderDate = await orderDateOf(client, orderId);
    const planned = await planLines(client, mapped, [], orderDate);
    await writeLines(client, orderId, mapped, planned, []);
    return {
      action: "inserted",
      orderId,
      orderNo: mapped.orderNo,
      unmatchedLines: countUnmatched(planned, mapped, []),
      status,
    };
  }

  const nextCustomer = customerId ?? existing.customer_id;
  const paymentStatus = existing.payment_status === "remitted" ? "remitted" : shopifyPaymentStatus(mapped.financialStatus);
  const advance =
    paymentMode === "cod"
      ? existing.advance_received
      : prepaidAdvance(mapped.totalPrice, mapped.totalOutstanding, mapped.financialStatus);
  const shipName = mapped.shipping.name ?? existing.ship_name;
  const shipPhone = mapped.shipping.phone ?? existing.ship_phone;
  const shipCity = mapped.shipping.city ?? existing.ship_city;
  const shipAddress = mapped.shipping.address ?? existing.ship_address;
  // A local Confirm or Cancel stays. Shopify may still cancel Placed or Confirmed
  // when cancelled_at is set. It never moves Confirmed back to Placed, and it
  // never reopens a Cancelled order. Cancel pending still follows the Shopify tag.
  const willCancel =
    openedCancelled &&
    existing.status !== "cancelled" &&
    SHOPIFY_CAN_CANCEL.includes(existing.status);
  const nextStatus: OrderStatus = willCancel ? "cancelled" : existing.status;
  const orderDate = await orderDateOf(client, existing.id);
  const storedLines = await lockLines(client, existing.id);
  const planned = await planLines(client, mapped, storedLines, orderDate);
  if (openedCancelled && SHOPIFY_CANCEL_REVIEW.includes(existing.status)) {
    await ensureShopifyCancelReview(client, existing.id, existing.status, mapped);
  }
  const same =
    !willCancel &&
    sameText(existing.shopify_order_id, mapped.shopifyOrderId) &&
    sameText(nextCustomer, existing.customer_id) &&
    sameText(shipName, existing.ship_name) &&
    sameText(shipPhone, existing.ship_phone) &&
    sameText(shipCity, existing.ship_city) &&
    sameText(shipAddress, existing.ship_address) &&
    existing.cancel_pending === cancelPending &&
    sameMoney(existing.sale_amount, mapped.totalPrice) &&
    sameMoney(existing.discount_amount, mapped.totalDiscounts) &&
    sameMoney(existing.advance_received, minMoney(advance, mapped.totalPrice)) &&
    existing.payment_mode === paymentMode &&
    existing.payment_status === paymentStatus &&
    sameText(existing.shopify_status_raw, statusRaw) &&
    linesMatch(mapped, storedLines, planned);

  if (same) {
    return {
      action: "unchanged",
      orderId: existing.id,
      orderNo: existing.order_no,
      unmatchedLines: countUnmatched(planned, mapped, storedLines),
      status: existing.status,
    };
  }

  await client.query(
    `UPDATE orders SET
       customer_id = COALESCE($2::bigint, customer_id),
       shopify_order_id = COALESCE(shopify_order_id, $3::bigint),
       ship_name = COALESCE($4, ship_name),
       ship_phone = COALESCE($5, ship_phone),
       ship_city = COALESCE($6, ship_city),
       ship_address = COALESCE($7, ship_address),
       cancel_pending = $8,
       sale_amount = $9,
       discount_amount = $10,
       advance_received = LEAST(
         CASE WHEN $11::text = 'cod' THEN advance_received ELSE $12::numeric END,
         $9::numeric
       ),
       payment_mode = $11::payment_mode,
       payment_status = CASE
         WHEN payment_status = 'remitted' THEN payment_status
         ELSE $13::payment_status
       END,
       shopify_status_raw = $14,
       shopify_synced_at = now()
     WHERE id = $1::bigint`,
    [
      existing.id,
      customerId,
      mapped.shopifyOrderId,
      mapped.shipping.name,
      mapped.shipping.phone,
      mapped.shipping.city,
      mapped.shipping.address,
      cancelPending,
      mapped.totalPrice,
      mapped.totalDiscounts,
      paymentMode,
      advance,
      paymentStatus,
      statusRaw,
    ],
  );
  if (willCancel) await insertHistory(client, existing.id, existing.status, "cancelled", input.detail);
  await writeLines(client, existing.id, mapped, planned, storedLines);
  return {
    action: "updated",
    orderId: existing.id,
    orderNo: existing.order_no,
    unmatchedLines: countUnmatched(planned, mapped, storedLines),
    status: nextStatus,
  };
}

async function upsertCustomer(client: Sql, mapped: MappedShopifyOrder): Promise<string | null> {
  const phone = normalizePkPhone(mapped.shipping.phone ?? mapped.customer.phone ?? "");
  const shopifyCustomerId = mapped.customer.shopifyCustomerId;
  const name = mapped.shipping.name ?? mapped.customer.name;
  if (!phone && !shopifyCustomerId) return null;

  const byShopify = shopifyCustomerId
    ? await client.query<{ id: string; phone_norm: string }>(
        `SELECT id::text AS id, phone_norm
         FROM customers
         WHERE shopify_customer_id = $1::bigint`,
        [shopifyCustomerId],
      )
    : { rows: [] };
  const byPhone = phone
    ? await client.query<{ id: string; shopify_customer_id: string | null }>(
        `SELECT id::text AS id, shopify_customer_id::text AS shopify_customer_id
         FROM customers
         WHERE phone_norm = $1`,
        [phone],
      )
    : { rows: [] };
  const shopifyRow = byShopify.rows[0] ?? null;
  const phoneRow = byPhone.rows[0] ?? null;

  if (shopifyRow) {
    await client.query(
      `UPDATE customers SET
         name = COALESCE(name, $2),
         city = COALESCE(city, $3),
         address = COALESCE(address, $4),
         phone_norm = CASE
           WHEN $5::text IS NULL OR phone_norm = $5 THEN phone_norm
           WHEN EXISTS (
             SELECT 1 FROM customers AS other
             WHERE other.phone_norm = $5 AND other.id <> customers.id
           ) THEN phone_norm
           ELSE $5
         END
       WHERE id = $1::bigint`,
      [shopifyRow.id, name, mapped.shipping.city, mapped.shipping.address, phone],
    );
    return shopifyRow.id;
  }

  if (phoneRow) {
    if (phoneRow.shopify_customer_id && shopifyCustomerId && phoneRow.shopify_customer_id !== shopifyCustomerId) {
      return null;
    }
    await client.query(
      `UPDATE customers SET
         name = COALESCE(name, $2),
         city = COALESCE(city, $3),
         address = COALESCE(address, $4),
         shopify_customer_id = COALESCE(shopify_customer_id, $5::bigint)
       WHERE id = $1::bigint`,
      [phoneRow.id, name, mapped.shipping.city, mapped.shipping.address, shopifyCustomerId],
    );
    return phoneRow.id;
  }

  if (!phone) return null;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO customers (phone_norm, name, city, address, shopify_customer_id)
     VALUES ($1, $2, $3, $4, $5::bigint)
     RETURNING id::text AS id`,
    [phone, name, mapped.shipping.city, mapped.shipping.address, shopifyCustomerId],
  );
  return inserted.rows[0]?.id ?? null;
}

async function lockOrder(client: Sql, mapped: MappedShopifyOrder): Promise<ExistingOrder | null> {
  const found = await client.query<ExistingOrder>(
    `SELECT
       id::text AS id,
       order_no,
       channel::text AS channel,
       shopify_order_id::text AS shopify_order_id,
       status::text AS status,
       cancel_pending,
       sale_amount::text AS sale_amount,
       discount_amount::text AS discount_amount,
       advance_received::text AS advance_received,
       payment_mode::text AS payment_mode,
       payment_status::text AS payment_status,
       shopify_status_raw,
       customer_id::text AS customer_id,
       ship_name,
       ship_phone,
       ship_city,
       ship_address,
       deleted_at,
       (
         EXISTS (
           SELECT 1 FROM order_status_history AS h
           WHERE h.order_id = orders.id AND h.change_source = 'import'
         )
         OR EXISTS (
           SELECT 1 FROM import_row_links AS l
           WHERE l.target_table = 'orders' AND l.target_id = orders.id
         )
       ) AS imported,
       EXISTS (
         SELECT 1 FROM shipment_orders AS so
         WHERE so.order_id = orders.id AND so.is_active
       ) AS has_active_shipment
     FROM orders
     WHERE shopify_order_id = $1::bigint OR order_no = $2
     FOR UPDATE`,
    [mapped.shopifyOrderId, mapped.orderNo],
  );
  if (found.rows.length > 1) {
    throw new ShopifyOrderError(`Order ${mapped.orderNo} matches more than one stored order.`);
  }
  const row = found.rows[0];
  if (!row) return null;
  if (row.deleted_at) throw new ShopifyOrderError(`Order ${row.order_no} is deleted.`);
  if (row.channel !== "shopify") {
    throw new ShopifyOrderError(`Order ${row.order_no} is not a Shopify order.`);
  }
  if (row.shopify_order_id && row.shopify_order_id !== mapped.shopifyOrderId) {
    throw new ShopifyOrderError(`Order ${row.order_no} is already linked to a different Shopify order.`);
  }
  return row;
}

async function lockLines(client: Sql, orderId: string): Promise<ExistingLine[]> {
  const lines = await client.query<ExistingLine>(
    `SELECT
       id::text AS id,
       line_no,
       sku_id::text AS sku_id,
       sku_text_raw,
       product_title,
       qty,
       unit_price::text AS unit_price,
       line_discount::text AS line_discount,
       unit_cost_snapshot::text AS unit_cost_snapshot,
       shopify_line_item_id::text AS shopify_line_item_id,
       removed_at
     FROM order_lines
     WHERE order_id = $1::bigint
     ORDER BY line_no
     FOR UPDATE`,
    [orderId],
  );
  return lines.rows;
}

async function planLines(
  client: Sql,
  mapped: MappedShopifyOrder,
  stored: readonly ExistingLine[],
  orderDate: string,
): Promise<PlannedLine[]> {
  const byShopify = new Map(
    stored.filter((line) => line.shopify_line_item_id).map((line) => [line.shopify_line_item_id as string, line]),
  );
  const unmatchedStored = stored.filter((line) => !line.shopify_line_item_id && !line.removed_at);
  const planned: PlannedLine[] = [];
  for (const incoming of mapped.lines) {
    const existing =
      byShopify.get(incoming.shopifyLineItemId) ?? takeImportedLine(unmatchedStored, incoming);
    const resolved = await resolveSku(client, incoming);
    const skuId = existing?.sku_id ?? resolved ?? null;
    const skuText = incoming.sku ?? (skuId ? null : "SKU missing");
    const needsQueue = skuId === null;
    const queueText = needsQueue ? (skuText ?? "SKU missing") : null;
    const cost = skuId && (existing?.unit_cost_snapshot ?? null) === null ? await costOn(client, skuId, orderDate) : null;
    planned.push({
      incoming,
      existing,
      skuId,
      skuText,
      removed: incoming.removed,
      cost,
      queueText,
      queueReason: queueText ? reviewReason(queueText) : null,
    });
  }
  return planned;
}

async function writeLines(
  client: Sql,
  orderId: string,
  mapped: MappedShopifyOrder,
  planned: readonly PlannedLine[],
  stored: readonly ExistingLine[],
): Promise<void> {
  let nextLineNo = stored.reduce((max, line) => Math.max(max, line.line_no), 0);
  const incomingIds = new Set(planned.map((line) => line.incoming.shopifyLineItemId));
  for (const line of planned) {
    if (line.existing) {
      await client.query(
        `UPDATE order_lines SET
           sku_id = $2::bigint,
           sku_text_raw = $3,
           product_title = $4,
           qty = $5,
           unit_price = $6,
           line_discount = $7,
           unit_cost_snapshot = COALESCE(unit_cost_snapshot, $8::numeric),
           shopify_line_item_id = COALESCE(shopify_line_item_id, $10::bigint),
           removed_at = CASE WHEN $9::boolean THEN COALESCE(removed_at, now()) ELSE NULL END
         WHERE id = $1::bigint`,
        [
          line.existing.id,
          line.skuId,
          line.skuText,
          line.incoming.title ?? line.existing.product_title,
          line.incoming.quantity,
          line.incoming.unitPrice,
          line.incoming.lineDiscount,
          line.cost,
          line.removed,
          line.incoming.shopifyLineItemId,
        ],
      );
    } else {
      nextLineNo += 1;
      await client.query(
        `INSERT INTO order_lines (
           order_id, line_no, sku_id, sku_text_raw, product_title,
           qty, unit_price, line_discount, unit_cost_snapshot, shopify_line_item_id, removed_at
         ) VALUES (
           $1::bigint, $2, $3::bigint, $4, $5,
           $6, $7, $8, $9::numeric, $10::bigint, CASE WHEN $11::boolean THEN now() ELSE NULL END
         )`,
        [
          orderId,
          nextLineNo,
          line.skuId,
          line.skuText,
          line.incoming.title,
          line.incoming.quantity,
          line.incoming.unitPrice,
          line.incoming.lineDiscount,
          line.cost,
          line.incoming.shopifyLineItemId,
          line.removed,
        ],
      );
    }
    if (line.queueText && line.queueReason) await queueSku(client, line.queueText, line.queueReason);
  }

  if (!mapped.linesComplete) return;
  const matchedIds = new Set(planned.map((line) => line.existing?.id).filter((id): id is string => Boolean(id)));
  for (const line of stored) {
    if (line.removed_at || matchedIds.has(line.id)) continue;
    if (line.shopify_line_item_id && incomingIds.has(line.shopify_line_item_id)) continue;
    await client.query(`UPDATE order_lines SET removed_at = now() WHERE id = $1::bigint AND removed_at IS NULL`, [
      line.id,
    ]);
  }
}

function takeImportedLine(unmatched: ExistingLine[], incoming: MappedShopifyLine): ExistingLine | null {
  const sku = (incoming.sku ?? "").trim().toLowerCase();
  const skuIndex = unmatched.findIndex((line) => (line.sku_text_raw ?? "").trim().toLowerCase() === sku && sku !== "");
  if (skuIndex >= 0) {
    const [line] = unmatched.splice(skuIndex, 1);
    return line ?? null;
  }
  const title = (incoming.title ?? "").trim().toLowerCase();
  const titleIndex = unmatched.findIndex(
    (line) => title !== "" && (line.product_title ?? "").trim().toLowerCase() === title,
  );
  if (titleIndex >= 0) {
    const [line] = unmatched.splice(titleIndex, 1);
    return line ?? null;
  }
  return unmatched.shift() ?? null;
}

async function freezeBookedImportedOrder(
  client: Sql,
  existing: ExistingOrder,
  mapped: MappedShopifyOrder,
  detail: string,
): Promise<UpsertOutcome> {
  const statusRaw = shopifyStatusRaw({
    cancelled: mapped.cancelledAt !== null,
    fulfillment: mapped.fulfillmentStatus,
    currency: mapped.currency,
  });
  const cancelPending = await keptCancelPending(
    client,
    existing.id,
    existing.cancel_pending,
    tagsHaveCancelPending(mapped.tags),
  );
  const willCancel =
    mapped.cancelledAt !== null &&
    existing.status !== "cancelled" &&
    SHOPIFY_CAN_CANCEL.includes(existing.status);
  if (mapped.cancelledAt && SHOPIFY_CANCEL_REVIEW.includes(existing.status)) {
    await ensureShopifyCancelReview(client, existing.id, existing.status, mapped);
  }
  const alreadyLinked = existing.shopify_order_id === mapped.shopifyOrderId;
  const sameRaw = (existing.shopify_status_raw ?? null) === statusRaw;
  if (!willCancel && alreadyLinked && sameRaw && existing.cancel_pending === cancelPending) {
    const storedLines = await lockLines(client, existing.id);
    return {
      action: "unchanged",
      orderId: existing.id,
      orderNo: existing.order_no,
      unmatchedLines: storedLines.filter((line) => !line.removed_at && !line.sku_id).length,
      status: existing.status,
    };
  }
  await client.query(
    `UPDATE orders SET
       shopify_order_id = COALESCE(shopify_order_id, $2::bigint),
       cancel_pending = $3,
       shopify_status_raw = $4,
       shopify_synced_at = now()
     WHERE id = $1::bigint`,
    [existing.id, mapped.shopifyOrderId, cancelPending, statusRaw],
  );
  if (willCancel) await insertHistory(client, existing.id, existing.status, "cancelled", detail);
  const storedLines = await lockLines(client, existing.id);
  return {
    action: "updated",
    orderId: existing.id,
    orderNo: existing.order_no,
    unmatchedLines: storedLines.filter((line) => !line.removed_at && !line.sku_id).length,
    status: willCancel ? "cancelled" : existing.status,
  };
}

function createdBeforeCutover(createdAt: string, cutover: Date | null): boolean {
  if (!cutover) return false;
  const created = new Date(createdAt);
  if (Number.isNaN(created.getTime())) return false;
  return created.getTime() < cutover.getTime();
}

async function readCutoverSetting(client: Sql): Promise<Date | null> {
  const result = await client.query<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = 'shopify_order_cutover_at'`,
  );
  const raw = result.rows[0]?.value?.trim() ?? "";
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function freezeImportedOrder(
  client: Sql,
  existing: ExistingOrder,
  mapped: MappedShopifyOrder,
): Promise<UpsertOutcome> {
  const statusRaw = shopifyStatusRaw({
    cancelled: mapped.cancelledAt !== null,
    fulfillment: mapped.fulfillmentStatus,
    currency: mapped.currency,
  });
  if (mapped.cancelledAt && SHOPIFY_CANCEL_REVIEW.includes(existing.status)) {
    await ensureShopifyCancelReview(client, existing.id, existing.status, mapped);
  }
  const alreadyLinked = existing.shopify_order_id === mapped.shopifyOrderId;
  const sameRaw = (existing.shopify_status_raw ?? null) === statusRaw;
  if (alreadyLinked && sameRaw) {
    const storedLines = await lockLines(client, existing.id);
    return {
      action: "unchanged",
      orderId: existing.id,
      orderNo: existing.order_no,
      unmatchedLines: storedLines.filter((line) => !line.removed_at && !line.sku_id).length,
      status: existing.status,
    };
  }
  await client.query(
    `UPDATE orders SET
       shopify_order_id = COALESCE(shopify_order_id, $2::bigint),
       shopify_status_raw = $3,
       shopify_synced_at = now()
     WHERE id = $1::bigint`,
    [existing.id, mapped.shopifyOrderId, statusRaw],
  );
  const storedLines = await lockLines(client, existing.id);
  return {
    action: "updated",
    orderId: existing.id,
    orderNo: existing.order_no,
    unmatchedLines: storedLines.filter((line) => !line.removed_at && !line.sku_id).length,
    status: existing.status,
  };
}

function linesMatch(mapped: MappedShopifyOrder, stored: readonly ExistingLine[], planned: readonly PlannedLine[]): boolean {
  const byShopify = new Map(
    stored.filter((line) => line.shopify_line_item_id).map((line) => [line.shopify_line_item_id as string, line]),
  );
  const incomingIds = new Set(planned.map((line) => line.incoming.shopifyLineItemId));
  for (const line of planned) {
    const existing = line.existing;
    if (!existing) return false;
    const title = line.incoming.title ?? existing.product_title;
    const snapshot = existing.unit_cost_snapshot ?? line.cost;
    if (
      (existing.sku_id ?? null) !== line.skuId ||
      (existing.sku_text_raw ?? null) !== line.skuText ||
      (existing.product_title ?? null) !== title ||
      existing.qty !== line.incoming.quantity ||
      !sameMoney(existing.unit_price, line.incoming.unitPrice) ||
      !sameMoney(existing.line_discount, line.incoming.lineDiscount) ||
      (existing.removed_at !== null) !== line.removed ||
      (existing.unit_cost_snapshot ?? null) !== snapshot
    ) {
      return false;
    }
  }
  if (!mapped.linesComplete) return true;
  for (const line of byShopify.values()) {
    if (!incomingIds.has(line.shopify_line_item_id as string) && line.removed_at === null) return false;
  }
  return true;
}

function countUnmatched(planned: readonly PlannedLine[], mapped: MappedShopifyOrder, stored: readonly ExistingLine[]): number {
  const incomingIds = new Set(planned.map((line) => line.incoming.shopifyLineItemId));
  let count = planned.filter((line) => line.skuId === null && !line.removed).length;
  for (const line of stored) {
    if (line.removed_at || line.sku_id) continue;
    if (line.shopify_line_item_id && incomingIds.has(line.shopify_line_item_id)) continue;
    if (line.shopify_line_item_id && mapped.linesComplete) continue;
    count += 1;
  }
  return count;
}

async function resolveSku(client: Sql, line: MappedShopifyLine): Promise<string | null> {
  if (line.variantId) {
    const byVariant = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM skus WHERE shopify_variant_id = $1::bigint`,
      [line.variantId],
    );
    if (byVariant.rows[0]?.id) return byVariant.rows[0].id;
  }
  if (!line.sku) return null;
  const code = normalizeSkuText(line.sku);
  if (!code) return null;
  const byCode = await client.query<{ id: string }>(`SELECT id::text AS id FROM skus WHERE sku_code = $1`, [code]);
  if (byCode.rows[0]?.id) return byCode.rows[0].id;
  const byAlias = await client.query<{ id: string }>(
    `SELECT sku_id::text AS id FROM sku_aliases WHERE alias_norm = normalize_sku_text($1)`,
    [line.sku],
  );
  return byAlias.rows[0]?.id ?? null;
}

async function costOn(client: Sql, skuId: string, orderDate: string): Promise<string | null> {
  const cost = await client.query<{ unit_cost: string }>(
    `SELECT unit_cost::text AS unit_cost
     FROM sku_cost_history
     WHERE sku_id = $1::bigint AND effective_from <= $2::date
     ORDER BY effective_from DESC
     LIMIT 1`,
    [skuId, orderDate],
  );
  return cost.rows[0]?.unit_cost ?? null;
}

async function queueSku(
  client: Sql,
  rawText: string,
  reason: "blank_or_missing" | "bad_format" | "not_in_sku_master",
): Promise<void> {
  await client.query(
    `INSERT INTO sku_review_queue (raw_text, raw_norm, source, reason)
     VALUES ($1, normalize_sku_text($1), 'shopify', $2)
     ON CONFLICT (raw_norm, source) DO NOTHING`,
    [rawText, reason],
  );
}

function reviewReason(raw: string): "blank_or_missing" | "bad_format" | "not_in_sku_master" {
  const norm = normalizeSkuText(raw);
  if (!norm || norm === "SKU MISSING") return "blank_or_missing";
  if (!parseSkuCode(raw)) return "bad_format";
  return "not_in_sku_master";
}

async function ensureShopifyCancelReview(
  client: Sql,
  orderId: string,
  keptStatus: OrderStatus,
  mapped: MappedShopifyOrder,
): Promise<void> {
  await client.query(
    `INSERT INTO shopify_cancel_reviews (order_id, shopify_order_id, kept_status, cancelled_at)
     VALUES ($1::bigint, $2::bigint, $3::order_status, $4::timestamptz)
     ON CONFLICT (order_id) DO NOTHING`,
    [orderId, mapped.shopifyOrderId, keptStatus, mapped.cancelledAt],
  );
}

async function insertHistory(
  client: Sql,
  orderId: string,
  fromStatus: OrderStatus | null,
  toStatus: OrderStatus,
  detail: string,
): Promise<void> {
  await client.query(
    `INSERT INTO order_status_history (order_id, from_status, to_status, change_source, source_detail)
     VALUES ($1::bigint, $2::order_status, $3::order_status, 'shopify', $4)`,
    [orderId, fromStatus, toStatus, detail],
  );
}

async function keptCancelPending(
  client: Sql,
  orderId: string,
  existingPending: boolean,
  shopifyPending: boolean,
): Promise<boolean> {
  if (shopifyPending) return true;
  const last = await client.query<{ reason: string | null }>(
    `SELECT reason
     FROM audit_log
     WHERE table_name = 'orders'
       AND row_id = $1::bigint
       AND reason IN ('cancel pending set', 'cancel pending cleared')
     ORDER BY changed_at DESC, id DESC
     LIMIT 1`,
    [orderId],
  );
  if (last.rows[0]?.reason === "cancel pending set") return existingPending;
  return false;
}

async function orderDateOf(client: Sql, orderId: string): Promise<string> {
  const result = await client.query<{ order_date: string }>(
    `SELECT order_date::text AS order_date FROM orders WHERE id = $1::bigint`,
    [orderId],
  );
  return result.rows[0]?.order_date ?? "1970-01-01";
}

function sameText(left: string | null, right: string | null): boolean {
  return (left ?? null) === (right ?? null);
}

function sameMoney(left: string, right: string): boolean {
  return normalizeMoney(left) === normalizeMoney(right);
}

function normalizeMoney(value: string): string {
  return parseMoneyLoose(value) ?? value;
}

function parseMoneyLoose(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  const digits = (frac + "000").slice(0, 3);
  let cents = BigInt(whole ?? "0") * 100n + BigInt(digits.slice(0, 2));
  if (digits[2] !== undefined && digits[2] >= "5") cents += 1n;
  const rendered = cents.toString().padStart(3, "0");
  return `${rendered.slice(0, -2)}.${rendered.slice(-2)}`;
}

function minMoney(left: string, right: string): string {
  const a = moneyCents(left);
  const b = moneyCents(right);
  if (a === null || b === null) return left;
  const picked = a <= b ? left : right;
  return parseMoneyLoose(picked) ?? picked;
}

function moneyCents(value: string): bigint | null {
  const normal = parseMoneyLoose(value);
  if (!normal) return null;
  const [whole, frac] = normal.split(".");
  return BigInt(whole ?? "0") * 100n + BigInt(frac ?? "0");
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function pgErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}
