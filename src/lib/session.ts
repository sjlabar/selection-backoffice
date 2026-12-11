import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import type { PoolClient } from "pg";
import { SESSION_COOKIE, cookieSecure } from "@/lib/auth-constants";
import { sessionByToken, type LoadedSession } from "@/lib/auth-core";
import { getPool } from "@/lib/db";

export type SessionUser = LoadedSession;

async function withClient<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    return await fn(client);
  } finally {
    client.release();
  }
}

export const getSession = cache(async (): Promise<SessionUser | null> => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return withClient((db) => sessionByToken(db, token));
});

export async function sessionFromRequest(request: Request): Promise<SessionUser | null> {
  const token = readCookie(request.headers.get("cookie") ?? "", SESSION_COOKIE);
  if (!token) return null;
  return withClient((db) => sessionByToken(db, token));
}

export function readCookie(header: string, name: string): string | null {
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) !== name) continue;
    return decodeURIComponent(trimmed.slice(eq + 1));
  }
  return null;
}

export function sessionCookieOptions(maxAge: number): {
  httpOnly: true;
  secure: boolean;
  sameSite: "lax";
  path: string;
  maxAge: number;
} {
  return {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: "lax",
    path: "/",
    maxAge,
  };
}
