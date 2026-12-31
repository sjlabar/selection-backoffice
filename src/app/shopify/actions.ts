"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { withTransaction } from "@/lib/db";
import { isOrderId } from "@/lib/order-format";
import { checkShopifyConnection, formatShopifyConnectionReport } from "@/lib/shopify-connection";
import { getShopifyAccessToken, shopifyCredentialError } from "@/lib/shopify-auth";
import { formatPktDateTime } from "@/lib/format";
import {
  isShopifyLiveBusy,
  isShopifyLiveSkip,
  runLiveShopifyOrderPoll,
  runLiveShopifyProductPoll,
  setShopifyCutover,
} from "@/lib/shopify-live";
import { withShopifySql } from "@/lib/shopify-live-db";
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

export async function syncShopifyOrdersNow(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_shopify_sync");
  const missing = shopifyCredentialError();
  if (missing) redirectShopify({ error: missing }, "poll");
  try {
    const result = await withShopifySql((client) =>
      runLiveShopifyOrderPoll(client, {
        trigger: "manual",
        storeDomain: process.env.SHOPIFY_STORE_DOMAIN ?? "",
        fetch: globalThis.fetch,
        isolate: true,
      }),
    );
    if (isShopifyLiveSkip(result)) redirectShopify({ error: result.reason }, "poll");
    if (isShopifyLiveBusy(result)) redirectShopify({ error: result.reason }, "poll");
    const notice = `Order poll ${result.runId} ${result.status}. Read ${result.ordersRead}, upserted ${result.ordersUpserted}, unchanged ${result.ordersUnchanged}, errors ${result.ordersError}.`;
    redirectShopify(result.status === "finished" ? { notice } : { error: result.errorSummary ?? notice }, "poll");
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof Error ? err.message.split("\n")[0] : "Could not poll Shopify orders.";
    redirectShopify({ error: message }, "poll");
  }
}

export async function syncShopifyProductsNow(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_shopify_sync");
  const missing = shopifyCredentialError();
  if (missing) redirectShopify({ error: missing }, "poll");
  try {
    const result = await withShopifySql((client) =>
      runLiveShopifyProductPoll(client, {
        storeDomain: process.env.SHOPIFY_STORE_DOMAIN ?? "",
        fetch: globalThis.fetch,
        isolate: true,
      }),
    );
    if (isShopifyLiveBusy(result)) redirectShopify({ error: result.reason }, "poll");
    const notice = `Product poll ${result.runId} ${result.status}. Products ${result.productsRead}, linked ${result.variantsLinked}, unmatched ${result.variantsUnmatched}, errors ${result.rowsError}.`;
    redirectShopify(result.status === "finished" ? { notice } : { error: result.errorSummary ?? notice }, "poll");
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof Error ? err.message.split("\n")[0] : "Could not poll Shopify products.";
    redirectShopify({ error: message }, "poll");
  }
}

export async function checkShopifyStore(formData: FormData): Promise<void> {
  await requireActor(formData, "edit_shopify_sync");
  const missing = shopifyCredentialError();
  if (missing) redirectShopify({ error: missing }, "poll");
  try {
    const access = await getShopifyAccessToken({ fetch: globalThis.fetch });
    const report = await checkShopifyConnection({
      storeDomain: process.env.SHOPIFY_STORE_DOMAIN ?? "",
      token: access.token,
      fetch: globalThis.fetch,
    });
    const text = formatShopifyConnectionReport(report);
    redirectShopify(report.ok && !report.error ? { notice: text } : { error: text }, "poll");
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof Error ? err.message.split("\n")[0] : "Could not check the Shopify connection.";
    redirectShopify({ error: message }, "poll");
  }
}

export async function saveShopifyCutover(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_shopify_sync");
  const value = first(formData, "cutover_at");
  if (!value) redirectShopify({ error: "Enter the cutover start date." }, "poll");
  try {
    const cutover = await withTransaction((client) => setShopifyCutover(client, { value, actorId: session.id }));
    redirectShopify({ notice: `Order polling starts from ${formatPktDateTime(cutover)}.` }, "poll");
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof Error ? err.message.split("\n")[0] : "Could not save the cutover start.";
    redirectShopify({ error: message }, "poll");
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
