"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { withTransaction } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { isOrderId } from "@/lib/order-format";
import { createSku, skuMasterError, updateSku } from "@/lib/sku-master";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function go(path: string, values: Record<string, string | undefined>): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`${path}${qs ? `?${qs}` : ""}`);
}

export async function createSkuAction(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "edit_products");
  let created: { skuId: string; skuCode: string; warning: string | null } | null = null;
  try {
    created = await withTransaction((client) =>
      createSku(
        client,
        { id: actor.id, canSetCost: hasPermission(actor.roles, "view_cost_and_profit") },
        {
          skuCode: first(formData, "sku_code"),
          productName: first(formData, "product_name"),
          notes: first(formData, "notes"),
          barcode: first(formData, "barcode"),
          sellingPrice: first(formData, "selling_price"),
          unitCost: first(formData, "unit_cost"),
        },
      ),
    );
  } catch (err) {
    rethrowAuth(err);
    go("/products/new", { error: skuMasterError(err) });
  }
  if (!created) go("/products/new", { error: "The SKU was not created." });
  go(`/products/skus/${created.skuId}`, {
    notice: created.warning ?? `SKU ${created.skuCode} saved. No stock was posted.`,
  });
}

export async function updateSkuAction(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "edit_products");
  const skuId = first(formData, "sku_id");
  if (!isOrderId(skuId)) redirect("/products?error=That+SKU+was+not+found.");
  const status = first(formData, "status") === "discontinued" ? "discontinued" : "active";
  try {
    await withTransaction((client) =>
      updateSku(
        client,
        { id: actor.id, canSetCost: hasPermission(actor.roles, "view_cost_and_profit") },
        {
          skuId,
          productName: first(formData, "product_name"),
          notes: first(formData, "notes"),
          barcode: first(formData, "barcode"),
          sellingPrice: first(formData, "selling_price"),
          unitCost: first(formData, "unit_cost"),
          status,
        },
      ),
    );
  } catch (err) {
    rethrowAuth(err);
    go(`/products/skus/${skuId}`, { error: skuMasterError(err) });
  }
  go(`/products/skus/${skuId}`, { notice: "SKU saved. The code was not changed." });
}
