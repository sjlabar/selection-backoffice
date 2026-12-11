import "server-only";
import { forbidden, redirect, unstable_rethrow } from "next/navigation";
import { decideAccess, responseIfDenied } from "@/lib/access";
import { csrfMatches } from "@/lib/auth-core";
import { hasPermission, type Permission } from "@/lib/permissions";
import { AuthError, enterActor } from "@/lib/request-actor";
import { getSession, sessionFromRequest, type SessionUser } from "@/lib/session";

export function rethrowAuth(err: unknown): void {
  unstable_rethrow(err);
  if (err instanceof AuthError) {
    if (err.status === 403) forbidden();
    redirect("/login");
  }
}

export async function requireActor(formData: FormData, permission: Permission): Promise<SessionUser> {
  const session = await getSession();
  if (!session) redirect("/login");
  if (session.mustChangePassword) redirect("/account/password");
  if (!csrfMatches(formData.get("csrf"), session.csrfToken)) forbidden();
  if (!hasPermission(session.roles, permission)) forbidden();
  enterActor({ id: session.id, roles: session.roles });
  return session;
}

export async function requireActorAll(formData: FormData, permissions: readonly Permission[]): Promise<SessionUser> {
  const session = await requireActor(formData, permissions[0] ?? "view_home");
  for (const permission of permissions.slice(1)) {
    if (!hasPermission(session.roles, permission)) forbidden();
  }
  return session;
}

export async function denyRequest(request: Request): Promise<Response | null> {
  let session: SessionUser | null = null;
  try {
    session = await sessionFromRequest(request);
  } catch {
    session = null;
  }
  return responseIfDenied(session, new URL(request.url).pathname);
}

export async function enforcePage(pathname: string): Promise<SessionUser | null> {
  const session = await getSession();
  const decision = decideAccess(session, pathname);
  if (decision.type === "redirect") redirect(decision.to);
  if (decision.type === "forbidden") forbidden();
  if (session) enterActor({ id: session.id, roles: session.roles });
  return session;
}
