import { hasPermission, type Permission } from "@/lib/permissions";

export type AccessSession = {
  roles: readonly string[];
  mustChangePassword: boolean;
};

export type AccessDecision =
  | { type: "allow" }
  | { type: "redirect"; to: string }
  | { type: "forbidden" };

type RouteRule = {
  prefix: string;
  permission: Permission;
  exact?: boolean;
};

// Longest prefix wins. / is exact so it does not swallow every path.
const ROUTE_RULES: readonly RouteRule[] = [
  { prefix: "/users", permission: "manage_users" },
  { prefix: "/orders/new", permission: "edit_orders" },
  { prefix: "/orders/edit", permission: "edit_orders" },
  { prefix: "/orders/exchange", permission: "edit_orders" },
  { prefix: "/orders", permission: "view_orders" },
  { prefix: "/products/new", permission: "edit_products" },
  { prefix: "/products/skus", permission: "edit_products" },
  { prefix: "/products", permission: "view_products" },
  { prefix: "/stock", permission: "view_stock" },
  { prefix: "/dispatch/tracking", permission: "view_courier_tracking" },
  { prefix: "/dispatch", permission: "view_dispatch" },
  { prefix: "/returns", permission: "view_returns" },
  { prefix: "/payments", permission: "view_payments" },
  { prefix: "/expenses", permission: "view_expenses" },
  { prefix: "/parties", permission: "view_parties" },
  { prefix: "/production", permission: "view_production" },
  { prefix: "/reports", permission: "view_cost_and_profit" },
  { prefix: "/import/reconcile", permission: "view_cutover" },
  { prefix: "/import", permission: "view_import" },
  { prefix: "/shopify", permission: "view_shopify_sync" },
  { prefix: "/", permission: "view_home", exact: true },
];

export function permissionForPath(path: string): Permission | null {
  const pathname = path.split("?")[0] || "/";
  let match: RouteRule | null = null;
  for (const rule of ROUTE_RULES) {
    const hit = rule.exact ? pathname === rule.prefix : pathname === rule.prefix || pathname.startsWith(`${rule.prefix}/`);
    if (!hit) continue;
    if (!match || rule.prefix.length > match.prefix.length) match = rule;
  }
  return match?.permission ?? null;
}

export function safeNextPath(value: string | null | undefined): string {
  if (!value) return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "/";
  if (value.startsWith("/login") || value.startsWith("/logout")) return "/";
  if (value.includes("\\") || value.includes("\n") || value.includes("\r")) return "/";
  return value;
}

export function decideAccess(session: AccessSession | null, path: string): AccessDecision {
  const pathname = (path.split("?")[0] || "/").replace(/\/+$/, "") || "/";
  if (pathname === "/login") {
    if (!session) return { type: "allow" };
    if (session.mustChangePassword) return { type: "redirect", to: "/account/password" };
    return { type: "redirect", to: "/" };
  }
  if (!session) {
    return { type: "redirect", to: `/login?next=${encodeURIComponent(pathname)}` };
  }
  if (session.mustChangePassword && pathname !== "/account/password" && pathname !== "/logout") {
    return { type: "redirect", to: "/account/password" };
  }
  if (pathname === "/account/password" || pathname === "/logout") return { type: "allow" };
  const permission = permissionForPath(pathname);
  if (!permission || !hasPermission(session.roles, permission)) return { type: "forbidden" };
  return { type: "allow" };
}

export function responseIfDenied(session: AccessSession | null, path: string): Response | null {
  const decision = decideAccess(session, path);
  if (decision.type === "allow") return null;
  if (decision.type === "redirect") {
    return new Response(null, { status: 303, headers: { location: decision.to } });
  }
  return new Response("Forbidden\n", { status: 403 });
}
