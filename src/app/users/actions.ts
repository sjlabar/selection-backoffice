"use server";

import { redirect } from "next/navigation";
import { createStaffUser, resetStaffPassword, setStaffActive, setStaffRoles } from "@/lib/auth-core";
import { withTransaction } from "@/lib/db";
import { rethrowAuth, requireActor } from "@/lib/guard";
import { ROLE_CODES } from "@/lib/permissions";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function rolesOf(formData: FormData): string[] {
  return formData
    .getAll("role")
    .filter((value): value is string => typeof value === "string")
    .filter((value) => (ROLE_CODES as readonly string[]).includes(value));
}

function fail(message: string): never {
  redirect(`/users?error=${encodeURIComponent(message)}`);
}

export async function addUser(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "manage_users");
  const password = first(formData, "temporary_password");
  const confirm = first(formData, "confirm_password");
  if (password !== confirm) fail("The temporary password and the confirmation do not match.");
  try {
    await withTransaction((client) =>
      createStaffUser(client, {
        actorId: actor.id,
        displayName: first(formData, "display_name"),
        username: first(formData, "username"),
        phone: first(formData, "phone") || null,
        roleCodes: rolesOf(formData),
        temporaryPassword: password,
      }),
    );
  } catch (error) {
    rethrowAuth(error);
    const message = error instanceof Error ? error.message.split("\n")[0] : "Could not add that user.";
    if (message.includes("users_username_key")) fail("That username is already used.");
    if (message.includes("users_phone_key")) fail("That phone is already used.");
    fail(message || "Could not add that user.");
  }
  redirect("/users?notice=added");
}

export async function saveRoles(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "manage_users");
  const userId = first(formData, "user_id");
  if (!/^\d+$/.test(userId)) fail("That user was not found.");
  try {
    await withTransaction((client) => setStaffRoles(client, { actorId: actor.id, userId, roleCodes: rolesOf(formData) }));
  } catch (error) {
    rethrowAuth(error);
    fail(error instanceof Error ? error.message.split("\n")[0] : "Could not save the roles.");
  }
  redirect("/users?notice=roles");
}

export async function saveActive(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "manage_users");
  const userId = first(formData, "user_id");
  if (!/^\d+$/.test(userId)) fail("That user was not found.");
  const active = first(formData, "active") === "1";
  try {
    await withTransaction((client) => setStaffActive(client, { actorId: actor.id, userId, active }));
  } catch (error) {
    rethrowAuth(error);
    fail(error instanceof Error ? error.message.split("\n")[0] : "Could not update that user.");
  }
  redirect("/users?notice=active");
}

export async function savePassword(formData: FormData): Promise<void> {
  const actor = await requireActor(formData, "manage_users");
  const userId = first(formData, "user_id");
  if (!/^\d+$/.test(userId)) fail("That user was not found.");
  const password = first(formData, "temporary_password");
  const confirm = first(formData, "confirm_password");
  if (password !== confirm) fail("The temporary password and the confirmation do not match.");
  try {
    await withTransaction((client) => resetStaffPassword(client, { actorId: actor.id, userId, temporaryPassword: password }));
  } catch (error) {
    rethrowAuth(error);
    fail(error instanceof Error ? error.message.split("\n")[0] : "Could not set that password.");
  }
  redirect("/users?notice=password");
}
