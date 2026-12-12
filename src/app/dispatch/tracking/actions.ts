"use server";

import { rethrowAuth, requireActor } from "@/lib/guard";
import { setBookingApiEnabled } from "@/lib/courier-booking";
import { mapUnknownCourierStatus, setCourierApiEnabled } from "@/lib/courier-sync";
import { withTransaction } from "@/lib/db";
import { isOrderId } from "@/lib/order-format";
import { redirect } from "next/navigation";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function redirectTracking(values: Record<string, string | undefined>, hash: string): never {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  const qs = params.toString();
  redirect(`/dispatch/tracking${qs ? `?${qs}` : ""}#${hash}`);
}

export async function setAccountTracking(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_courier_tracking");
  const accountId = first(formData, "account_id");
  const enabled = first(formData, "enabled") === "true";
  const credentialRef = first(formData, "credential_ref");
  if (!isOrderId(accountId)) redirectTracking({ error: "Pick a courier account." }, "accounts");
  try {
    await withTransaction((client) =>
      setCourierApiEnabled(client, {
        accountId,
        enabled,
        credentialRef: credentialRef || null,
        actorId: session.id,
      }),
    );
    redirectTracking(
      { notice: enabled ? "Tracking is on for that account." : "Tracking is off for that account." },
      "accounts",
    );
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof Error ? err.message : "Could not update that account.";
    redirectTracking({ error: message }, "accounts");
  }
}

export async function setAccountBooking(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_courier_tracking");
  const accountId = first(formData, "account_id");
  const enabled = first(formData, "enabled") === "true";
  const credentialRef = first(formData, "credential_ref");
  if (!isOrderId(accountId)) redirectTracking({ error: "Pick a courier account." }, "booking");
  try {
    await withTransaction((client) =>
      setBookingApiEnabled(client, {
        accountId,
        enabled,
        credentialRef: credentialRef || null,
        actorId: session.id,
      }),
    );
    redirectTracking(
      { notice: enabled ? "Booking API is on for that account." : "Booking API is off for that account." },
      "booking",
    );
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof Error ? err.message : "Could not update that account.";
    redirectTracking({ error: message }, "booking");
  }
}

export async function mapUnknownStatus(formData: FormData): Promise<void> {
  const session = await requireActor(formData, "edit_courier_tracking");
  const reviewId = first(formData, "review_id");
  const mappedStatus = first(formData, "mapped_status");
  if (!isOrderId(reviewId)) redirectTracking({ error: "Pick an unknown status." }, "unknown");
  try {
    const warning = await withTransaction((client) =>
      mapUnknownCourierStatus(client, { reviewId, mappedStatus, actorId: session.id }),
    );
    redirectTracking(
      {
        notice: warning
          ? `Mapped. ${warning.split("\n")[0]}`
          : "Mapped. Later syncs will use that status.",
      },
      "unknown",
    );
  } catch (err) {
    rethrowAuth(err);
    const message = err instanceof Error ? err.message : "Could not map that status.";
    redirectTracking({ error: message }, "unknown");
  }
}
