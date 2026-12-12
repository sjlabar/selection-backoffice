import type { Sql } from "@/lib/shopify-order";

// Links a Shopify variant or an unmatched order line to an existing SKU.
// Never creates a product or a SKU, and never calls Shopify.

export class ShopifyMapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyMapError";
  }
}

export type ShopifyVariantLink = {
  shopifyProductId: string;
  shopifyVariantId: string;
  shopifyInventoryItemId: string | null;
  productTitle: string | null;
  variantTitle: string | null;
  skuText: string | null;
};

export type SyncVariantResult = {
  outcome: "linked" | "unchanged" | "unmatched" | "conflict";
  detail: string | null;
};

export type MapResult = {
  skuCode: string;
  orderLinesMatched: number;
  aliasSaved: boolean;
  variantsLinked: number;
  productNote: string | null;
};

type SkuRow = {
  id: string;
  sku_code: string;
  status: string;
  product_id: string;
  product_code: string;
  shopify_variant_id: string | null;
  shopify_inventory_item_id: string | null;
  shopify_product_id: string | null;
};

const MISSING_TEXT = "SKU MISSING";

export async function syncShopifyVariant(client: Sql, variant: ShopifyVariantLink): Promise<SyncVariantResult> {
  const holder = await findSkuByVariant(client, variant.shopifyVariantId);
  const matched = await findSkuByText(client, variant.skuText);

  if (holder && (!matched || matched.id === holder.id)) {
    const filled = await writeVariantLink(client, holder, variant);
    await markVariantMapped(client, variant.shopifyVariantId, holder.id, null);
    const norm = await skuNorm(client, variant.skuText);
    const lines = await rematchWaitingLines(client, holder.id, norm);
    if (lines > 0) await closeReviewQueue(client, norm, holder.id, null);
    if (!filled.changed) return { outcome: "unchanged", detail: filled.productNote };
    return { outcome: "linked", detail: filled.productNote };
  }

  if (holder && matched && matched.id !== holder.id) {
    const note = `Shopify variant ${variant.shopifyVariantId} is linked to ${holder.sku_code}, and the SKU text matches ${matched.sku_code}. The link was not moved.`;
    await rememberUnmatchedVariant(client, variant, note);
    return { outcome: "conflict", detail: note };
  }

  if (matched) {
    if (matched.shopify_variant_id && matched.shopify_variant_id !== variant.shopifyVariantId) {
      const note = `${matched.sku_code} is already linked to Shopify variant ${matched.shopify_variant_id}. Variant ${variant.shopifyVariantId} was not linked.`;
      await rememberUnmatchedVariant(client, variant, note);
      return { outcome: "conflict", detail: note };
    }
    const filled = await writeVariantLink(client, matched, variant);
    await markVariantMapped(client, variant.shopifyVariantId, matched.id, null);
    const norm = await skuNorm(client, variant.skuText);
    const lines = await rematchWaitingLines(client, matched.id, norm);
    if (lines > 0) await closeReviewQueue(client, norm, matched.id, null);
    return { outcome: "linked", detail: filled.productNote };
  }

  await rememberUnmatchedVariant(client, variant, null);
  return { outcome: "unmatched", detail: null };
}

export async function mapShopifyVariantReview(
  client: Sql,
  input: { reviewId: string; skuId: string; actorId: string },
): Promise<MapResult> {
  const review = await lockOpenVariantReview(client, input.reviewId);
  const sku = await lockSku(client, input.skuId);
  if (sku.status !== "active") throw new ShopifyMapError("That SKU is discontinued.");
  if (sku.shopify_variant_id && sku.shopify_variant_id !== review.shopifyVariantId) {
    throw new ShopifyMapError(`${sku.sku_code} is already linked to Shopify variant ${sku.shopify_variant_id}.`);
  }
  const taken = await findSkuByVariant(client, review.shopifyVariantId);
  if (taken && taken.id !== sku.id) {
    throw new ShopifyMapError(`Shopify variant ${review.shopifyVariantId} is already linked to ${taken.sku_code}.`);
  }

  const filled = await writeVariantLink(client, sku, review);
  const alias = await saveShopifyAlias(client, sku, review.skuText, input.actorId);
  const norm = await skuNorm(client, review.skuText);
  const lines = await rematchWaitingLines(client, sku.id, norm);
  await closeReviewQueue(client, norm, sku.id, input.actorId);
  const marked = await markVariantMapped(client, review.shopifyVariantId, sku.id, input.actorId);
  if (marked === 0) throw new ShopifyMapError("That variant is not waiting for a SKU.");
  await writeAudit(client, input.actorId, "skus", sku.id, "shopify variant mapped", {
    shopify_variant_id: review.shopifyVariantId,
    shopify_product_id: review.shopifyProductId,
    shopify_inventory_item_id: review.shopifyInventoryItemId,
    alias_norm: alias.saved ? norm : null,
    order_lines_matched: lines,
    review_id: input.reviewId,
  });
  return {
    skuCode: sku.sku_code,
    orderLinesMatched: lines,
    aliasSaved: alias.saved,
    variantsLinked: 1,
    productNote: filled.productNote,
  };
}

export async function mapShopifyOrderLine(
  client: Sql,
  input: { orderLineId: string; skuId: string; actorId: string },
): Promise<MapResult> {
  const line = await lockUnmatchedLine(client, input.orderLineId);
  const sku = await lockSku(client, input.skuId);
  if (sku.status !== "active") throw new ShopifyMapError("That SKU is discontinued.");
  const norm = await skuNorm(client, line.sku_text_raw);
  const alias = await saveShopifyAlias(client, sku, line.sku_text_raw, input.actorId);
  const lines =
    norm && norm !== MISSING_TEXT
      ? await rematchWaitingLines(client, sku.id, norm)
      : await assignOneLine(client, line.id, sku.id);
  await closeReviewQueue(client, norm, sku.id, input.actorId);
  const variantsLinked = norm && norm !== MISSING_TEXT ? await linkOpenReviewsForNorm(client, norm, sku, input.actorId) : 0;
  await writeAudit(client, input.actorId, "skus", sku.id, "shopify order line mapped", {
    order_line_id: line.id,
    order_id: line.order_id,
    alias_norm: alias.saved ? norm : null,
    order_lines_matched: lines,
    variants_linked: variantsLinked,
  });
  return {
    skuCode: sku.sku_code,
    orderLinesMatched: lines,
    aliasSaved: alias.saved,
    variantsLinked,
    productNote: null,
  };
}

export async function resolveShopifyCancelReview(
  client: Sql,
  input: { reviewId: string; actorId: string },
): Promise<{ orderNo: string; orderId: string }> {
  const review = await client.query<{ id: string; order_id: string; order_no: string }>(
    `SELECT r.id::text AS id, r.order_id::text AS order_id, o.order_no
     FROM shopify_cancel_reviews AS r
     JOIN orders AS o ON o.id = r.order_id
     WHERE r.id = $1::bigint AND r.status = 'open'
     FOR UPDATE OF r`,
    [input.reviewId],
  );
  const row = review.rows[0];
  if (!row) throw new ShopifyMapError("That cancel review is not open.");
  const updated = await client.query(
    `UPDATE shopify_cancel_reviews
     SET status = 'resolved', resolved_by = $2::bigint, resolved_at = now()
     WHERE id = $1::bigint AND status = 'open'`,
    [row.id, input.actorId],
  );
  if ((updated.rowCount ?? 0) === 0) throw new ShopifyMapError("That cancel review is not open.");
  await writeAudit(client, input.actorId, "orders", row.order_id, "shopify cancel review resolved", {
    shopify_cancel_review_id: row.id,
    status: "resolved",
  });
  return { orderNo: row.order_no, orderId: row.order_id };
}

async function lockOpenVariantReview(client: Sql, reviewId: string): Promise<ShopifyVariantLink & { id: string }> {
  const result = await client.query<{
    id: string;
    shopify_product_id: string;
    shopify_variant_id: string;
    shopify_inventory_item_id: string | null;
    product_title: string | null;
    variant_title: string | null;
    sku_text: string | null;
  }>(
    `SELECT
       id::text AS id,
       shopify_product_id::text AS shopify_product_id,
       shopify_variant_id::text AS shopify_variant_id,
       shopify_inventory_item_id::text AS shopify_inventory_item_id,
       product_title,
       variant_title,
       sku_text
     FROM shopify_variant_reviews
     WHERE id = $1::bigint AND status = 'open'
     FOR UPDATE`,
    [reviewId],
  );
  const row = result.rows[0];
  if (!row) throw new ShopifyMapError("That variant is not waiting for a SKU.");
  return {
    id: row.id,
    shopifyProductId: row.shopify_product_id,
    shopifyVariantId: row.shopify_variant_id,
    shopifyInventoryItemId: row.shopify_inventory_item_id,
    productTitle: row.product_title,
    variantTitle: row.variant_title,
    skuText: row.sku_text,
  };
}

async function lockUnmatchedLine(
  client: Sql,
  orderLineId: string,
): Promise<{ id: string; order_id: string; sku_text_raw: string | null }> {
  const result = await client.query<{ id: string; order_id: string; sku_text_raw: string | null; channel: string }>(
    `SELECT ol.id::text AS id, ol.order_id::text AS order_id, ol.sku_text_raw, o.channel::text AS channel
     FROM order_lines AS ol
     JOIN orders AS o ON o.id = ol.order_id
     WHERE ol.id = $1::bigint
       AND ol.sku_id IS NULL
       AND ol.removed_at IS NULL
       AND o.deleted_at IS NULL
     FOR UPDATE OF ol`,
    [orderLineId],
  );
  const row = result.rows[0];
  if (!row || row.channel !== "shopify") throw new ShopifyMapError("That order line is not an unmatched Shopify line.");
  return row;
}

async function findSkuByVariant(client: Sql, variantId: string): Promise<SkuRow | null> {
  const result = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM skus WHERE shopify_variant_id = $1::bigint`,
    [variantId],
  );
  const id = result.rows[0]?.id;
  if (!id) return null;
  return lockSku(client, id);
}

async function findSkuByText(client: Sql, skuText: string | null): Promise<SkuRow | null> {
  const norm = await skuNorm(client, skuText);
  if (!norm || norm === MISSING_TEXT) return null;
  const byCode = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM skus WHERE sku_code = $1`,
    [norm],
  );
  const codeId = byCode.rows[0]?.id;
  if (codeId) return lockSku(client, codeId);
  const byAlias = await client.query<{ id: string }>(
    `SELECT sku_id::text AS id FROM sku_aliases WHERE alias_norm = $1`,
    [norm],
  );
  const aliasId = byAlias.rows[0]?.id;
  if (!aliasId) return null;
  return lockSku(client, aliasId);
}

async function lockSku(client: Sql, skuId: string): Promise<SkuRow> {
  const result = await client.query<SkuRow>(
    `SELECT
       s.id::text AS id,
       s.sku_code,
       s.status::text AS status,
       s.product_id::text AS product_id,
       p.product_code,
       s.shopify_variant_id::text AS shopify_variant_id,
       s.shopify_inventory_item_id::text AS shopify_inventory_item_id,
       p.shopify_product_id::text AS shopify_product_id
     FROM skus AS s
     JOIN products AS p ON p.id = s.product_id
     WHERE s.id = $1::bigint
     FOR UPDATE OF s`,
    [skuId],
  );
  const row = result.rows[0];
  if (!row) throw new ShopifyMapError("That SKU does not exist.");
  return row;
}

async function writeVariantLink(
  client: Sql,
  sku: SkuRow,
  variant: ShopifyVariantLink,
): Promise<{ changed: boolean; productNote: string | null }> {
  const variantSame = sku.shopify_variant_id === variant.shopifyVariantId;
  const inventorySame =
    variant.shopifyInventoryItemId === null || sku.shopify_inventory_item_id === variant.shopifyInventoryItemId;
  let changed = false;
  if (!variantSame || !inventorySame) {
    const updated = await client.query(
      `UPDATE skus
       SET shopify_variant_id = $2::bigint,
           shopify_inventory_item_id = COALESCE($3::bigint, shopify_inventory_item_id)
       WHERE id = $1::bigint
         AND (shopify_variant_id IS NULL OR shopify_variant_id = $2::bigint)`,
      [sku.id, variant.shopifyVariantId, variant.shopifyInventoryItemId],
    );
    if ((updated.rowCount ?? 0) === 0) {
      throw new ShopifyMapError(`${sku.sku_code} is already linked to a different Shopify variant.`);
    }
    changed = true;
  }
  const product = await writeProductId(client, sku, variant.shopifyProductId);
  return { changed: changed || product.wrote, productNote: product.note };
}

async function writeProductId(
  client: Sql,
  sku: SkuRow,
  shopifyProductId: string,
): Promise<{ wrote: boolean; note: string | null }> {
  if (sku.shopify_product_id === shopifyProductId) return { wrote: false, note: null };
  if (sku.shopify_product_id) {
    return {
      wrote: false,
      note: `${sku.product_code} already has Shopify product ${sku.shopify_product_id}. Product ${shopifyProductId} was not stored.`,
    };
  }
  const other = await client.query<{ product_code: string }>(
    `SELECT product_code FROM products WHERE shopify_product_id = $1::bigint AND id <> $2::bigint`,
    [shopifyProductId, sku.product_id],
  );
  if (other.rows[0]) {
    return {
      wrote: false,
      note: `${other.rows[0].product_code} already has Shopify product ${shopifyProductId}. It was not stored on ${sku.product_code}.`,
    };
  }
  const updated = await client.query(
    `UPDATE products
     SET shopify_product_id = $2::bigint
     WHERE id = $1::bigint AND shopify_product_id IS NULL`,
    [sku.product_id, shopifyProductId],
  );
  return { wrote: (updated.rowCount ?? 0) > 0, note: null };
}

async function saveShopifyAlias(
  client: Sql,
  sku: SkuRow,
  rawText: string | null,
  actorId: string,
): Promise<{ saved: boolean }> {
  const norm = await skuNorm(client, rawText);
  if (!norm || norm === MISSING_TEXT || norm === sku.sku_code) return { saved: false };
  const canonical = await client.query<{ id: string; sku_code: string }>(
    `SELECT id::text AS id, sku_code FROM skus WHERE sku_code = $1`,
    [norm],
  );
  if (canonical.rows[0] && canonical.rows[0].id !== sku.id) {
    throw new ShopifyMapError(`That text is already the SKU ${canonical.rows[0].sku_code}.`);
  }
  if (canonical.rows[0]) return { saved: false };
  const existing = await client.query<{ sku_id: string }>(
    `SELECT sku_id::text AS sku_id FROM sku_aliases WHERE alias_norm = $1`,
    [norm],
  );
  if (existing.rows[0]?.sku_id === sku.id) return { saved: false };
  if (existing.rows[0]) throw new ShopifyMapError("That text is already an alias of a different SKU.");
  const aliasText = rawText?.trim() ?? "";
  if (aliasText === "") return { saved: false };
  await client.query(
    `INSERT INTO sku_aliases (sku_id, alias_text, alias_norm, source, approved_by)
     VALUES ($1::bigint, $2, $3, 'shopify', $4::bigint)`,
    [sku.id, aliasText, norm, actorId],
  );
  return { saved: true };
}

async function rematchWaitingLines(client: Sql, skuId: string, norm: string | null): Promise<number> {
  if (!norm || norm === MISSING_TEXT) return 0;
  const updated = await client.query(
    `UPDATE order_lines AS ol
     SET sku_id = $1::bigint,
         unit_cost_snapshot = COALESCE(
           ol.unit_cost_snapshot,
           (
             SELECT h.unit_cost
             FROM sku_cost_history AS h
             WHERE h.sku_id = $1::bigint
               AND h.effective_from <= o.order_date
             ORDER BY h.effective_from DESC
             LIMIT 1
           )
         )
     FROM orders AS o
     WHERE ol.order_id = o.id
       AND ol.sku_id IS NULL
       AND ol.removed_at IS NULL
       AND o.deleted_at IS NULL
       AND normalize_sku_text(ol.sku_text_raw) = $2`,
    [skuId, norm],
  );
  return updated.rowCount ?? 0;
}

async function assignOneLine(client: Sql, orderLineId: string, skuId: string): Promise<number> {
  const updated = await client.query(
    `UPDATE order_lines AS ol
     SET sku_id = $2::bigint,
         unit_cost_snapshot = COALESCE(
           ol.unit_cost_snapshot,
           (
             SELECT h.unit_cost
             FROM sku_cost_history AS h
             WHERE h.sku_id = $2::bigint
               AND h.effective_from <= o.order_date
             ORDER BY h.effective_from DESC
             LIMIT 1
           )
         )
     FROM orders AS o
     WHERE ol.id = $1::bigint
       AND ol.order_id = o.id
       AND ol.sku_id IS NULL
       AND ol.removed_at IS NULL`,
    [orderLineId, skuId],
  );
  return updated.rowCount ?? 0;
}

async function closeReviewQueue(client: Sql, norm: string | null, skuId: string, actorId: string | null): Promise<void> {
  if (!norm || norm === MISSING_TEXT) return;
  await client.query(
    `UPDATE sku_review_queue
     SET status = 'mapped',
         resolved_sku_id = $1::bigint,
         resolved_by = COALESCE($2::bigint, resolved_by),
         resolved_at = COALESCE(resolved_at, now())
     WHERE status = 'open'
       AND raw_norm = $3
       AND NOT EXISTS (
         SELECT 1
         FROM order_lines AS ol
         JOIN orders AS o ON o.id = ol.order_id
         WHERE ol.sku_id IS NULL
           AND ol.removed_at IS NULL
           AND o.deleted_at IS NULL
           AND normalize_sku_text(ol.sku_text_raw) = $3
       )`,
    [skuId, actorId, norm],
  );
}

async function linkOpenReviewsForNorm(client: Sql, norm: string, sku: SkuRow, actorId: string): Promise<number> {
  const reviews = await client.query<{
    id: string;
    shopify_product_id: string;
    shopify_variant_id: string;
    shopify_inventory_item_id: string | null;
    product_title: string | null;
    variant_title: string | null;
    sku_text: string | null;
  }>(
    `SELECT
       id::text AS id,
       shopify_product_id::text AS shopify_product_id,
       shopify_variant_id::text AS shopify_variant_id,
       shopify_inventory_item_id::text AS shopify_inventory_item_id,
       product_title,
       variant_title,
       sku_text
     FROM shopify_variant_reviews
     WHERE status = 'open' AND sku_norm = $1
     ORDER BY id
     FOR UPDATE`,
    [norm],
  );
  let linked = 0;
  let current = await lockSku(client, sku.id);
  for (const row of reviews.rows) {
    const variant: ShopifyVariantLink = {
      shopifyProductId: row.shopify_product_id,
      shopifyVariantId: row.shopify_variant_id,
      shopifyInventoryItemId: row.shopify_inventory_item_id,
      productTitle: row.product_title,
      variantTitle: row.variant_title,
      skuText: row.sku_text,
    };
    if (current.shopify_variant_id && current.shopify_variant_id !== variant.shopifyVariantId) {
      await rememberUnmatchedVariant(
        client,
        variant,
        `${current.sku_code} is already linked to Shopify variant ${current.shopify_variant_id}. Variant ${variant.shopifyVariantId} was not linked.`,
      );
      continue;
    }
    const taken = await findSkuByVariant(client, variant.shopifyVariantId);
    if (taken && taken.id !== current.id) {
      await rememberUnmatchedVariant(
        client,
        variant,
        `Shopify variant ${variant.shopifyVariantId} is already linked to ${taken.sku_code}.`,
      );
      continue;
    }
    await writeVariantLink(client, current, variant);
    await markVariantMapped(client, variant.shopifyVariantId, current.id, actorId);
    linked += 1;
    current = await lockSku(client, current.id);
  }
  return linked;
}

export async function rememberUnmatchedVariant(
  client: Sql,
  variant: ShopifyVariantLink,
  conflictNote: string | null,
): Promise<void> {
  const norm = await skuNorm(client, variant.skuText);
  await client.query(
    `INSERT INTO shopify_variant_reviews (
       shopify_product_id, shopify_variant_id, shopify_inventory_item_id,
       product_title, variant_title, sku_text, sku_norm, conflict_note
     ) VALUES (
       $1::bigint, $2::bigint, $3::bigint,
       $4, $5, $6, $7, $8
     )
     ON CONFLICT (shopify_variant_id) DO UPDATE SET
       shopify_product_id = EXCLUDED.shopify_product_id,
       shopify_inventory_item_id = COALESCE(EXCLUDED.shopify_inventory_item_id, shopify_variant_reviews.shopify_inventory_item_id),
       product_title = EXCLUDED.product_title,
       variant_title = EXCLUDED.variant_title,
       sku_text = EXCLUDED.sku_text,
       sku_norm = EXCLUDED.sku_norm,
       conflict_note = EXCLUDED.conflict_note,
       status = 'open',
       resolved_sku_id = NULL,
       resolved_by = NULL,
       resolved_at = NULL`,
    [
      variant.shopifyProductId,
      variant.shopifyVariantId,
      variant.shopifyInventoryItemId,
      clip(variant.productTitle, 300),
      clip(variant.variantTitle, 300),
      variant.skuText,
      norm,
      conflictNote ? clip(conflictNote, 500) : null,
    ],
  );
}

async function markVariantMapped(client: Sql, variantId: string, skuId: string, actorId: string | null): Promise<number> {
  const updated = await client.query(
    `UPDATE shopify_variant_reviews
     SET status = 'mapped',
         resolved_sku_id = $2::bigint,
         resolved_by = COALESCE($3::bigint, resolved_by),
         resolved_at = now(),
         conflict_note = NULL
     WHERE shopify_variant_id = $1::bigint`,
    [variantId, skuId, actorId],
  );
  return updated.rowCount ?? 0;
}

async function skuNorm(client: Sql, raw: string | null): Promise<string | null> {
  if (!raw || raw.trim() === "") return null;
  const result = await client.query<{ norm: string | null }>(`SELECT normalize_sku_text($1) AS norm`, [raw]);
  const norm = result.rows[0]?.norm?.trim() ?? "";
  return norm === "" ? null : norm;
}

async function writeAudit(
  client: Sql,
  actorId: string,
  table: string,
  rowId: string,
  reason: string,
  values: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (table_name, row_id, action, new_values, reason, changed_by)
     VALUES ($1, $2::bigint, 'update', $3::jsonb, $4, $5::bigint)`,
    [table, rowId, JSON.stringify(values), reason, actorId],
  );
}

function clip(value: string | null, max: number): string | null {
  if (!value) return null;
  return value.length <= max ? value : value.slice(0, max);
}
