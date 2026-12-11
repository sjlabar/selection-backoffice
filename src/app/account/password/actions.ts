"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE } from "@/lib/auth-constants";
import { changePassword, csrfMatches } from "@/lib/auth-core";
import { withTransaction } from "@/lib/db";
import { getSession } from "@/lib/session";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

export async function changeOwnPassword(formData: FormData): Promise<void> {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!csrfMatches(formData.get("csrf"), session.csrfToken)) redirect("/account/password?error=form");
  const next = first(formData, "next_password");
  const confirm = first(formData, "confirm_password");
  if (next !== confirm) redirect("/account/password?error=match");
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const problem = await withTransaction((client) =>
    changePassword(client, session.id, session.username, first(formData, "current_password"), next, token),
  );
  if (problem) redirect(`/account/password?error=${encodeURIComponent(problem)}`);
  redirect("/?notice=password");
}
