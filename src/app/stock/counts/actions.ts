"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { redirect } from "next/navigation";
import { withTransaction } from "@/lib/db";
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

function back(sessionId: string, params: Record<string, string>): never {
  const search = new URLSearchParams(params);
  redirect(`/stock/counts/${sessionId}?${search.toString()}`);
}

export async function startCount(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "count_stock");
  const notes = first(formData, "notes");
  let id = "";
  try {
    id = await withTransaction((client) => createDraftSession(client, { actorId: actor.id, notes }));
  } catch (error) {
    rethrowAuth(error);
    const search = new URLSearchParams({ error: stockError(error) });
    redirect(`/stock/counts?${search.toString()}`);
  }
  redirect(`/stock/counts/${id}`);
}

export async function saveCountLine(formData: FormData): Promise<void> {
  await requireActor(formData, "count_stock");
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
    rethrowAuth(error);
    back(sessionId, { error: stockError(error) });
  }
  back(sessionId, { notice: "Count line saved. Stock is unchanged until the count is approved." });
}

export async function submitCount(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "count_stock");
  const sessionId = first(formData, "session_id");
  if (!isOrderId(sessionId)) redirect("/stock/counts?error=That+count+was+not+found.");
  try {
    await withTransaction((client) => submitCountSession(client, { sessionId, actorId: actor.id }));
  } catch (error) {
    rethrowAuth(error);
    back(sessionId, { error: stockError(error) });
  }
  back(sessionId, {
    notice: "Count submitted. Stock is still unchanged. A manager or the owner approves it.",
  });
}

export async function approveCount(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "approve");
  const sessionId = first(formData, "session_id");
  if (!isOrderId(sessionId)) redirect("/stock/counts?error=That+count+was+not+found.");
  try {
    await withTransaction((client) => approveCountSession(client, { sessionId, actorId: actor.id }));
  } catch (error) {
    rethrowAuth(error);
    back(sessionId, { error: stockError(error) });
  }
  back(sessionId, {
    notice: "Count approved. Opening balances are posted. Differences are pending adjustments.",
  });
}
