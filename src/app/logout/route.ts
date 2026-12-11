import { NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth-constants";
import { csrfMatches, revokeToken } from "@/lib/auth-core";
import { withTransaction } from "@/lib/db";
import { readCookie, sessionCookieOptions, sessionFromRequest } from "@/lib/session";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  const form = await request.formData();
  const session = await sessionFromRequest(request);
  const token = readCookie(request.headers.get("cookie") ?? "", SESSION_COOKIE);
  if (!session || !token || !csrfMatches(form.get("csrf"), session.csrfToken)) {
    return new Response("Forbidden\n", { status: 403 });
  }
  await withTransaction((client) => revokeToken(client, token));
  const response = NextResponse.redirect(new URL("/login", request.url), 303);
  response.cookies.set(SESSION_COOKIE, "", sessionCookieOptions(0));
  return response;
}
