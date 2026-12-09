"use server";

import { redirect } from "next/navigation";
import { MANAGER_ACTOR_EMAIL, OWNER_ACTOR_EMAIL, WAREHOUSE_ACTOR_EMAIL } from "@/lib/actors";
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

async function userId(email: string): Promise<string> {
  const rows = await query<{ id: string }>(`SELECT id::text FROM users WHERE email = $1`, [email]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`The placeholder user ${email} is missing. Run migrations.`);
  return id;
}

function back(params: Record<string, string>): never {
  const search = new URLSearchParams(params);
  redirect(`/stock/adjustments?${search.toString()}`);
}

export async function requestAdjustment(formData: FormData): Promise<void> {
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
    const actor = await userId(WAREHOUSE_ACTOR_EMAIL);
    await query(
      `SELECT request_stock_adjustment($1::bigint, $2::bigint, $3::int, $4, $5::bigint)`,
      [skuId, locationId, qty, reason, actor],
    );
  } catch (error) {
    back({ error: stockError(error) });
  }
  back({ notice: "Adjustment requested. It does not change stock until it is approved." });
}

export async function decideAdjustment(formData: FormData): Promise<void> {
  const movementId = first(formData, "movement_id");
  const decision = first(formData, "decision");
  const asRole = first(formData, "as_role");
  const negativeOverride = formData.get("negative_override") === "1";

  if (!isOrderId(movementId)) {
    back({ error: "That adjustment was not found." });
  }
  if (decision !== "approved" && decision !== "rejected") {
    back({ error: "Choose approve or reject." });
  }

  const email = asRole === "owner" ? OWNER_ACTOR_EMAIL : MANAGER_ACTOR_EMAIL;

  try {
    const actor = await userId(email);
    await query(`SELECT decide_stock_adjustment($1::bigint, $2, $3::bigint, $4::boolean)`, [
      movementId,
      decision,
      actor,
      decision === "approved" && negativeOverride,
    ]);
  } catch (error) {
    back({ error: stockError(error) });
  }

  back({
    notice:
      decision === "approved"
        ? "Adjustment approved. Stock now includes it."
        : "Adjustment rejected. Stock is unchanged.",
  });
}
