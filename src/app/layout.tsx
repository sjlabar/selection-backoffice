import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { forbidden, redirect } from "next/navigation";
import { AppNav } from "@/components/app-nav";
import { decideAccess } from "@/lib/access";
import { safeDbError } from "@/lib/db";
import { visibleNav } from "@/lib/nav";
import { getSession, type SessionUser } from "@/lib/session";
import "./globals.css";

import { CsrfField } from "@/components/csrf-field";
export const metadata: Metadata = {
  title: {
    default: "Selection.pk",
    template: "%s · Selection.pk",
  },
  description: "Selection.pk back office. Currency PKR, timezone Asia/Karachi.",
};

function roleLine(session: SessionUser): string {
  const names: Record<string, string> = {
    owner: "Owner",
    manager: "Manager",
    accountant: "Accountant",
    warehouse: "Warehouse",
    order_team: "Order team",
  };
  return session.roles.map((role) => names[role] ?? role).join(", ");
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const path = (await headers()).get("x-selection-path") ?? "/";
  let session: SessionUser | null = null;
  let dbError: string | null = null;
  try {
    session = await getSession();
  } catch (err) {
    dbError = safeDbError(err);
  }
  if (!dbError) {
    const decision = decideAccess(session, path);
    if (decision.type === "redirect") redirect(decision.to);
    if (decision.type === "forbidden") forbidden();
  }

  const nav = session && !session.mustChangePassword ? visibleNav(session.roles) : [];

  return (
    <html lang="en">
      <body>
        <div className="shell">
          <AppNav items={nav} />
          <div className="content">
            <header className="topbar">
              <p>Selection.pk back office</p>
              {session ? (
                <p className="meta">
                  {session.displayName} · {roleLine(session)} · PKR · Asia/Karachi
                  {session.mustChangePassword ? null : (
                    <>
                      {" "}
                      · <Link href="/account/password">Password</Link>
                    </>
                  )}
                </p>
              ) : (
                <p className="meta">PKR · Asia/Karachi</p>
              )}
              {session ? (
                <form action="/logout" method="post">
                  <CsrfField />
                  <button type="submit">Sign out</button>
                </form>
              ) : null}
            </header>
            {dbError ? <p className="error">{dbError}</p> : null}
            <main>{children}</main>
          </div>
        </div>
      </body>
    </html>
  );
}
