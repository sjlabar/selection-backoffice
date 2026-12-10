"use server";

import { redirect } from "next/navigation";
import { MANAGER_ACTOR_EMAIL, OWNER_ACTOR_EMAIL, WAREHOUSE_ACTOR_EMAIL } from "@/lib/actors";
import { withTransaction, query } from "@/lib/db";
import { isOrderId } from "@/lib/order-format";
import { OpeningStockError, addDraftLine, approveCountSession, createDraftSession, submitCountSession } from "@/lib/opening-stock";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function stockError(err: unknown): string {
  if (err instanceof OpeningStockError) return err.message;
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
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

function back(sessionId: string, params: Record<string, string>): never {
  const search = new URLSearchParams(params);
  redirect(`/stock/counts/${sessionId}?${search.toString()}`);
}

export async function startCount(formData: FormData): Promise<void> {
  const notes = first(formData, "notes");
  let id = "";
  try {
    const actor = await userId(WAREHOUSE_ACTOR_EMAIL);
    id = await withTransaction((client) => createDraftSession(client, { actorId: actor, notes }));
  } catch (error) {
    const search = new URLSearchParams({ error: stockError(error) });
    redirect(`/stock/counts?${search.toString()}`);
  }
  redirect(`/stock/counts/${id}`);
}

export async function saveCountLine(formData: FormData): Promise<void> {
  const sessionId = first(formData, "session_id");
  const skuText = first(formData, "sku_text");
  const locationCode = first(formData, "location_code");
  const qtyText = first(formData, "qty");
  if (!isOrderId(sessionId)) redirect("/stock/counts?error=That+count+was+not+found.");
  if (!/^[A-Z0-9]+(-[A-Z0-9]+)*$/.test(locationCode)) {
    back(sessionId, { error: "Pick a location." });
  }
  try {
    await withTransaction((client) => addDraftLine(client, { sessionId, skuText, locationCode, qtyText }));
  } catch (error) {
    back(sessionId, { error: stockError(error) });
  }
  back(sessionId, { notice: "Count line saved. Stock is unchanged until the count is approved." });
}

export async function submitCount(formData: FormData): Promise<void> {
  const sessionId = first(formData, "session_id");
  if (!isOrderId(sessionId)) redirect("/stock/counts?error=That+count+was+not+found.");
  try {
    const actor = await userId(WAREHOUSE_ACTOR_EMAIL);
    await withTransaction((client) => submitCountSession(client, { sessionId, actorId: actor }));
  } catch (error) {
    back(sessionId, { error: stockError(error) });
  }
  back(sessionId, {
    notice: "Count submitted. Stock is still unchanged. A manager or the owner approves it.",
  });
}

export async function approveCount(formData: FormData): Promise<void> {
  const sessionId = first(formData, "session_id");
  const asRole = first(formData, "as_role");
  if (!isOrderId(sessionId)) redirect("/stock/counts?error=That+count+was+not+found.");
  const email = asRole === "owner" ? OWNER_ACTOR_EMAIL : MANAGER_ACTOR_EMAIL;
  try {
    const actor = await userId(email);
    await withTransaction((client) => approveCountSession(client, { sessionId, actorId: actor }));
  } catch (error) {
    back(sessionId, { error: stockError(error) });
  }
  back(sessionId, {
    notice: "Count approved. Opening balances are posted. Differences are pending adjustments.",
  });
}
