import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { LOGIN_CSRF_COOKIE, cookieSecure } from "@/lib/auth-constants";

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function proxy(request: NextRequest) {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-selection-path", request.nextUrl.pathname);
  const existing = request.cookies.get(LOGIN_CSRF_COOKIE)?.value;
  const token = existing && existing.length >= 20 ? existing : randomToken();
  requestHeaders.set("x-login-csrf", token);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  if (!existing || existing.length < 20) {
    response.cookies.set(LOGIN_CSRF_COOKIE, token, {
      httpOnly: true,
      secure: cookieSecure(),
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60,
    });
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
