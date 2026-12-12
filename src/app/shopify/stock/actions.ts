"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { withTransaction } from "@/lib/db";
import { setShopifyStockSyncEnabled } from "@/lib/shopify-inventory";
import { redirect } from "next/navigation";

function stockPushError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save the switch.";
  const pg = err as Error & { code?: string };
  if (pg.code === "55000") return err.message.split("\n")[0] ?? "Could not save the switch.";
  return "Could not save the switch.";
}

export async function setShopifyStockSync(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_shopify_sync");
  const raw = formData.get("enabled");
  if (raw !== "true" && raw !== "false") {
    redirect("/shopify/stock?error=Choose%20on%20or%20off.");
  }
  const enabled = raw === "true";
  try {
    await withTransaction((client) => setShopifyStockSyncEnabled(client, { enabled, actorId: session.id }));
  } catch (err) {
    rethrowAuth(err);
    redirect(`/shopify/stock?error=${encodeURIComponent(stockPushError(err))}`);
  }
  const notice = enabled ? "Stock push is on. Queued SKUs send on the next apply." : "Stock push is off.";
  redirect(`/shopify/stock?notice=${encodeURIComponent(notice)}`);
}
