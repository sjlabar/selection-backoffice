// Staff permissions. A person can hold more than one role. Checks use the union.
// Cost and profit stay on the Owner only, even when the Owner also holds another role.
//
// Screen and action map (W1, decided with sign-in):
// | Permission            | Owner | Manager | Accountant | Warehouse | Order team |
// | view_home             | Y | Y | Y | Y | Y |
// | view_cost_and_profit  | Y |   |   |   |   |  /reports/pnl is Owner only
// | approve               | Y | Y |   |   |   |
// | manage_users          | Y |   |   |   |   |
// | set_party_opening     | Y |   |   |   |   |
// | view_orders           | Y | Y | Y |   | Y |
// | edit_orders           | Y | Y |   |   | Y |
// | view_products         | Y | Y |   | Y | Y |
// | edit_products         | Y | Y |   |   |   |  create a SKU, add a colour, edit descriptive fields
// | view_stock            | Y | Y |   | Y |   |
// | adjust_stock          | Y | Y |   | Y |   |
// | count_stock           | Y | Y |   | Y |   |
// | view_dispatch         | Y | Y |   | Y | Y |
// | book_dispatch         | Y | Y |   | Y | Y |
// | hand_over_dispatch    | Y | Y |   | Y |   |
// | view_returns          | Y | Y |   | Y |   |
// | scan_returns          | Y |   |   | Y |   |
// | view_payments         | Y | Y | Y |   |   |
// | edit_payments         | Y | Y | Y |   |   |
// | view_expenses         | Y | Y | Y |   |   |
// | edit_expenses         | Y |   | Y |   |   |
// | view_parties          | Y | Y | Y |   |   |
// | edit_parties          | Y | Y | Y |   |   |
// | manage_parties        | Y | Y |   |   |   |
// | view_production       | Y | Y | Y | Y |   |
// | edit_production       | Y | Y | Y |   |   |
// | manage_production     | Y | Y |   |   |   |
// | pack_production       | Y | Y |   | Y |   |
// | view_import           | Y | Y | Y | Y | Y |
// | run_import            | Y | Y |   |   |   |
// | view_cutover          | Y | Y |   |   |   |
// | view_shopify_sync     | Y | Y |   |   |   |
// | edit_shopify_sync     | Y | Y |   |   |   |  sync now, connection check, cutover, map a variant or line; resolve a cancel review; stock push switch
// | view_courier_tracking | Y | Y |   |   |   |  last sync, errors, unknown statuses
// | edit_courier_tracking | Y | Y |   |   |   |  tracking and booking toggles; map an unknown status
//
// Approvals (expenses, stock adjustments, opening counts, SKU cost, duplicates)
// are Owner and Manager. A person cannot approve their own row unless they hold
// Owner. That exception stays in the database functions.

export const ROLE_CODES = ["owner", "manager", "accountant", "warehouse", "order_team"] as const;

export type RoleCode = (typeof ROLE_CODES)[number];

export const PERMISSION_CODES = [
  "view_home",
  "view_cost_and_profit",
  "approve",
  "manage_users",
  "set_party_opening",
  "view_orders",
  "edit_orders",
  "view_products",
  "edit_products",
  "view_stock",
  "adjust_stock",
  "count_stock",
  "view_dispatch",
  "book_dispatch",
  "hand_over_dispatch",
  "view_returns",
  "scan_returns",
  "view_payments",
  "edit_payments",
  "view_expenses",
  "edit_expenses",
  "view_parties",
  "edit_parties",
  "manage_parties",
  "view_production",
  "edit_production",
  "manage_production",
  "pack_production",
  "view_import",
  "run_import",
  "view_cutover",
  "view_shopify_sync",
  "edit_shopify_sync",
  "view_courier_tracking",
  "edit_courier_tracking",
] as const;

export type Permission = (typeof PERMISSION_CODES)[number];

const ALL: readonly RoleCode[] = ROLE_CODES;

export const PERMISSION_ROLES: Record<Permission, readonly RoleCode[]> = {
  view_home: ALL,
  view_cost_and_profit: ["owner"],
  approve: ["owner", "manager"],
  manage_users: ["owner"],
  set_party_opening: ["owner"],
  view_orders: ["owner", "manager", "accountant", "order_team"],
  edit_orders: ["owner", "manager", "order_team"],
  view_products: ["owner", "manager", "warehouse", "order_team"],
  edit_products: ["owner", "manager"],
  view_stock: ["owner", "manager", "warehouse"],
  adjust_stock: ["owner", "manager", "warehouse"],
  count_stock: ["owner", "manager", "warehouse"],
  view_dispatch: ["owner", "manager", "warehouse", "order_team"],
  book_dispatch: ["owner", "manager", "warehouse", "order_team"],
  hand_over_dispatch: ["owner", "manager", "warehouse"],
  view_returns: ["owner", "manager", "warehouse"],
  scan_returns: ["owner", "warehouse"],
  view_payments: ["owner", "manager", "accountant"],
  edit_payments: ["owner", "manager", "accountant"],
  view_expenses: ["owner", "manager", "accountant"],
  edit_expenses: ["owner", "accountant"],
  view_parties: ["owner", "manager", "accountant"],
  edit_parties: ["owner", "manager", "accountant"],
  manage_parties: ["owner", "manager"],
  view_production: ["owner", "manager", "accountant", "warehouse"],
  edit_production: ["owner", "manager", "accountant"],
  manage_production: ["owner", "manager"],
  pack_production: ["owner", "manager", "warehouse"],
  view_import: ALL,
  run_import: ["owner", "manager"],
  view_cutover: ["owner", "manager"],
  view_shopify_sync: ["owner", "manager"],
  edit_shopify_sync: ["owner", "manager"],
  view_courier_tracking: ["owner", "manager"],
  edit_courier_tracking: ["owner", "manager"],
};

export const ROLE_GRANTS: Record<RoleCode, readonly Permission[]> = {
  owner: PERMISSION_CODES.filter((code) => PERMISSION_ROLES[code].includes("owner")),
  manager: PERMISSION_CODES.filter((code) => PERMISSION_ROLES[code].includes("manager")),
  accountant: PERMISSION_CODES.filter((code) => PERMISSION_ROLES[code].includes("accountant")),
  warehouse: PERMISSION_CODES.filter((code) => PERMISSION_ROLES[code].includes("warehouse")),
  order_team: PERMISSION_CODES.filter((code) => PERMISSION_ROLES[code].includes("order_team")),
};

export function isRoleCode(value: string): value is RoleCode {
  return (ROLE_CODES as readonly string[]).includes(value);
}

export function isPermission(value: string): value is Permission {
  return (PERMISSION_CODES as readonly string[]).includes(value);
}

export function hasPermission(roles: readonly string[], permission: Permission): boolean {
  for (const role of roles) {
    if (isRoleCode(role) && PERMISSION_ROLES[permission].includes(role)) return true;
  }
  return false;
}

export function hasRole(roles: readonly string[], role: RoleCode): boolean {
  return roles.includes(role);
}
