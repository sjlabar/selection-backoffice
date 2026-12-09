"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { NAV_ITEMS } from "@/lib/nav";

export function AppNav() {
  const pathname = usePathname();
  const activeHref = NAV_ITEMS.filter(
    (item) => pathname === item.href || (item.href !== "/" && pathname.startsWith(`${item.href}/`)),
  ).sort((a, b) => b.href.length - a.href.length)[0]?.href;

  useEffect(() => {
    document
      .querySelector<HTMLAnchorElement>('.nav a[aria-current="page"]')
      ?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [pathname]);

  return (
    <nav className="nav" aria-label="Main">
      <p className="nav-brand">Selection.pk</p>
      <p className="nav-kicker">Back office</p>
      <ul>
        {NAV_ITEMS.map((item) => (
          <li key={item.href}>
            <Link
              href={item.href}
              aria-current={item.href === activeHref ? "page" : undefined}
              title={item.screen}
            >
              <span>{item.label}</span>
              {item.ready ? null : <span className="nav-later">Later</span>}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
