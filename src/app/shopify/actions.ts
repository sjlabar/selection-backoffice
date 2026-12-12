"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { withTransaction } from "@/lib/db";
import { isOrderId } from "@/lib/order-format";
import {
  ShopifyMapError,
  mapShopifyOrderLine,
  mapShopifyVariantReview,
  resolveShopifyCancelReview,
} from "@/lib/shopify-mapping";
import { redirect } from "next/navigation";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function redirectShopify(values: Record<string, string | undefined>, hash: string): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`/shopify${qs ? `?${qs}` : ""}#${hash}`);
}

function mapNotice(result: {
  skuCode: string;
  orderLinesMatched: number;
  aliasSaved: boolean;
  variantsLinked: number;
  productNote: string | null;
}): string {
  const parts = [`Linked to ${result.skuCode}.`];
  if (result.aliasSaved) parts.push("The Shopify text was saved as an alias.");
  if (result.orderLinesMatched > 0) {
    parts.push(
      result.orderLinesMatched === 1
        ? "1 waiting order line was matched."
        : `${result.orderLinesMatched} waiting order lines were matched.`,
    );
  }
  if (result.variantsLinked > 1) parts.push(`${result.variantsLinked} variants were linked.`);
  if (result.productNote) parts.push(result.productNote);
  return parts.join(" ");
}

export async function linkShopifyVariant(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_shopify_sync");
  const reviewId = first(formData, "review_id");
  const skuId = first(formData, "sku_id");
  if (!isOrderId(reviewId) || !isOrderId(skuId)) {
    redirectShopify({ error: "Pick a variant and a SKU." }, "variants");
  }
  try {
    const result = await withTransaction((client) =>
      mapShopifyVariantReview(client, { reviewId, skuId, actorId: session.id }),
    );
    redirectShopify({ notice: mapNotice(result) }, "variants");
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof ShopifyMapError ? err.message : "Could not link that SKU.";
    redirectShopify({ error: message }, "variants");
  }
}

export async function linkShopifyLine(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_shopify_sync");
  const orderLineId = first(formData, "order_line_id");
  const skuId = first(formData, "sku_id");
  if (!isOrderId(orderLineId) || !isOrderId(skuId)) {
    redirectShopify({ error: "Pick a line and a SKU." }, "lines");
  }
  try {
    const result = await withTransaction((client) =>
      mapShopifyOrderLine(client, { orderLineId, skuId, actorId: session.id }),
    );
    redirectShopify({ notice: mapNotice(result) }, "lines");
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof ShopifyMapError ? err.message : "Could not link that SKU.";
    redirectShopify({ error: message }, "lines");
  }
}

export async function resolveCancelReview(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_shopify_sync");
  const reviewId = first(formData, "review_id");
  if (!isOrderId(reviewId)) {
    redirectShopify({ error: "That cancel review is not valid." }, "cancels");
  }
  try {
    const result = await withTransaction((client) =>
      resolveShopifyCancelReview(client, { reviewId, actorId: session.id }),
    );
    redirectShopify(
      { notice: `${result.orderNo} is marked resolved. The order status was not changed.` },
      "cancels",
    );
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof ShopifyMapError ? err.message : "Could not resolve that review.";
    redirectShopify({ error: message }, "cancels");
  }
}
