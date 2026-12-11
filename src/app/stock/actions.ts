"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { query } from "@/lib/db";
import { isOrderId } from "@/lib/order-format";
import { parseStockQty } from "@/lib/stock-format";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function stockError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
  if (err.message.includes("placeholder user")) return err.message;
  const pg = err as Error & { code?: string };
  const firstLine = err.message.split("\n")[0] ?? "";
  if (pg.code === "55000") return firstLine;
  return "Could not save. Check the form and try again.";
}

function back(params: Record<string, string>): never {
  const search = new URLSearchParams(params);
  redirect(`/stock/adjustments?${search.toString()}`);
}

export async function requestAdjustment(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "adjust_stock");
  const skuId = first(formData, "sku_id");
  const locationId = first(formData, "location_id");
  const qty = parseStockQty(first(formData, "qty"));
  const reason = first(formData, "reason");

  if (!isOrderId(skuId) || !isOrderId(locationId)) {
    back({ error: "Pick a SKU and a location." });
  }
  if (qty === null) {
    back({ error: "Quantity must be a whole number other than zero." });
  }
  if (reason.length === 0) {
    back({ error: "An adjustment needs a reason." });
  }

  try {
    await query(
      `SELECT request_stock_adjustment($1::bigint, $2::bigint, $3::int, $4, $5::bigint)`,
      [skuId, locationId, qty, reason, actor.id],
    );
  } catch (error) {
    rethrowAuth(error);
    back({ error: stockError(error) });
  }
  back({ notice: "Adjustment requested. It does not change stock until it is approved." });
}

export async function decideAdjustment(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "approve");
  const movementId = first(formData, "movement_id");
  const decision = first(formData, "decision");
  const negativeOverride = formData.get("negative_override") === "1";

  if (!isOrderId(movementId)) {
    back({ error: "That adjustment was not found." });
  }
  if (decision !== "approved" && decision !== "rejected") {
    back({ error: "Choose approve or reject." });
  }

  try {
    await query(`SELECT decide_stock_adjustment($1::bigint, $2, $3::bigint, $4::boolean)`, [
      movementId,
      decision,
      actor.id,
      decision === "approved" && negativeOverride,
    ]);
  } catch (error) {
    rethrowAuth(error);
    back({ error: stockError(error) });
  }

  back({
    notice:
      decision === "approved"
        ? "Adjustment approved. Stock now includes it."
        : "Adjustment rejected. Stock is unchanged.",
  });
}
