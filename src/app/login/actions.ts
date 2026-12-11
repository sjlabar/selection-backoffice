"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { safeNextPath } from "@/lib/access";
import { LOGIN_CSRF_COOKIE, SESSION_COOKIE, SESSION_TTL_HOURS } from "@/lib/auth-constants";
import { authenticate, csrfMatches, issueSession } from "@/lib/auth-core";
import { withTransaction } from "@/lib/db";
import { sessionCookieOptions } from "@/lib/session";

function first(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

export async function signIn(formData: FormData): Promise<void> {
  const jar = await cookies();
  const next = safeNextPath(first(formData, "next"));
  if (!csrfMatches(formData.get("csrf"), jar.get(LOGIN_CSRF_COOKIE)?.value)) {
    redirect("/login?error=form");
  }
  const identifier = first(formData, "identifier");
  const password = first(formData, "password");
  if (!identifier || !password) redirect(`/login?error=invalid&next=${encodeURIComponent(next)}`);

  const outcome = await withTransaction(async (client) => {
    const result = await authenticate(client, identifier, password);
    if (!result.ok) return result;
    const issued = await issueSession(client, result.userId);
    return { ok: true as const, mustChangePassword: result.mustChangePassword, ...issued };
  });

  if (!outcome.ok) {
    redirect(`/login?error=${outcome.error}&next=${encodeURIComponent(next)}`);
  }

  jar.set(SESSION_COOKIE, outcome.token, sessionCookieOptions(SESSION_TTL_HOURS * 60 * 60));
  if (outcome.mustChangePassword) redirect("/account/password");
  redirect(next);
}
