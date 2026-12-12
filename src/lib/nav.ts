import { hasPermission, type Permission } from "@/lib/permissions";

export type NavItem = {
  href: string;
  label: string;
  ready: boolean;
  screen: string;
  permission: Permission;
};

// Top-level screens from the Phase 0 wireframes (11), plus Users.
export const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "Home", ready: true, screen: "Home / queues", permission: "view_home" },
  { href: "/orders", label: "Orders", ready: true, screen: "Order list and detail", permission: "view_orders" },
  { href: "/orders/new", label: "New order", ready: false, screen: "Manual order entry", permission: "edit_orders" },
  { href: "/products", label: "Products", ready: true, screen: "Products and SKUs", permission: "view_products" },
  { href: "/stock", label: "Stock", ready: true, screen: "Stock and movements", permission: "view_stock" },
  { href: "/dispatch", label: "Dispatch", ready: true, screen: "Dispatch and booking", permission: "view_dispatch" },
  {
    href: "/dispatch/tracking",
    label: "Tracking",
    ready: true,
    screen: "Courier tracking sync",
    permission: "view_courier_tracking",
  },
  { href: "/returns", label: "Returns", ready: true, screen: "Returns scan", permission: "view_returns" },
  { href: "/payments", label: "Payments", ready: true, screen: "Courier payments", permission: "view_payments" },
  { href: "/expenses", label: "Expenses", ready: true, screen: "Expenses", permission: "view_expenses" },
  { href: "/parties", label: "Parties", ready: true, screen: "Party bills and ledger", permission: "view_parties" },
  { href: "/production", label: "Production", ready: true, screen: "Production lots", permission: "view_production" },
  { href: "/reports/pnl", label: "Profit and loss", ready: true, screen: "Monthly profit and loss", permission: "view_cost_and_profit" },
  { href: "/import", label: "Import", ready: true, screen: "Import runs", permission: "view_import" },
  { href: "/shopify", label: "Shopify", ready: true, screen: "Shopify order sync", permission: "view_shopify_sync" },
  { href: "/users", label: "Users", ready: true, screen: "Staff sign-in", permission: "manage_users" },
];

export function visibleNav(roles: readonly string[]): NavItem[] {
  return NAV_ITEMS.filter((item) => hasPermission(roles, item.permission));
}

export type HomeTile = {
  label: string;
  href: string;
  permission: Permission;
  live?:
    | "openReviews"
    | "bookedWaiting"
    | "cnPending"
    | "openingReview"
    | "negativeStock"
    | "adjustmentsPending"
    | "syncFailed"
    | "courierNotReceived"
    | "notFoundOpen"
    | "openImportReviews"
    | "unmatchedSettlements"
    | "deliveredNotPaid"
    | "paidNotDelivered"
    | "codMismatch"
    | "bankDifference"
    | "remittedBankOpen"
    | "expensesPending"
    | "expenseDrafts"
    | "productionExtra"
    | "expenseDuplicates"
    | "partiesOverdue"
    | "partiesImportReview"
    | "partiesTotalMismatch"
    | "lotsLate"
    | "costsWaiting"
    | "wastageHigh"
    | "unknownCourierStatuses";
};

export type HomeGroup = {
  title: string;
  tiles: readonly HomeTile[];
};

// Queue names from wireframe 1.
export const HOME_GROUPS: readonly HomeGroup[] = [
  {
    title: "Orders and dispatch",
    tiles: [
      { label: "Booked, not picked up", href: "/dispatch#booked", live: "bookedWaiting", permission: "view_dispatch" },
      { label: "CN pending (prepaid)", href: "/dispatch#cn-pending", live: "cnPending", permission: "view_dispatch" },
      { label: "Fulfilled on Shopify, CN missing", href: "/orders", permission: "view_orders" },
      { label: "Cancel pending", href: "/orders", permission: "view_orders" },
      {
        label: "Unknown courier statuses",
        href: "/dispatch/tracking#unknown",
        live: "unknownCourierStatuses",
        permission: "view_courier_tracking",
      },
    ],
  },
  {
    title: "Returns",
    tiles: [
      {
        label: "Returned (courier), not received",
        href: "/returns#pending",
        live: "courierNotReceived",
        permission: "view_returns",
      },
      { label: "Not-found scans open", href: "/returns#not-found", live: "notFoundOpen", permission: "view_returns" },
    ],
  },
  {
    title: "Stock",
    tiles: [
      { label: "Opening stock review", href: "/stock#opening", live: "openingReview", permission: "view_stock" },
      { label: "Negative / zero sellable", href: "/stock?low=1", live: "negativeStock", permission: "view_stock" },
      { label: "Adjustments pending", href: "/stock/adjustments", live: "adjustmentsPending", permission: "view_stock" },
    ],
  },
  {
    title: "Courier payments",
    tiles: [
      {
        label: "Unmatched settlement lines",
        href: "/payments#unmatched",
        live: "unmatchedSettlements",
        permission: "view_payments",
      },
      { label: "Delivered, not paid", href: "/payments/pending", live: "deliveredNotPaid", permission: "view_payments" },
      {
        label: "Paid, not delivered",
        href: "/payments#paid-not-delivered",
        live: "paidNotDelivered",
        permission: "view_payments",
      },
      { label: "COD mismatch", href: "/payments#cod-mismatch", live: "codMismatch", permission: "view_payments" },
      { label: "Bank difference flagged", href: "/payments#bank", live: "bankDifference", permission: "view_payments" },
      {
        label: "Remitted, bank not matched",
        href: "/payments#remitted-open",
        live: "remittedBankOpen",
        permission: "view_payments",
      },
    ],
  },
  {
    title: "Expenses",
    tiles: [
      { label: "Pending approval", href: "/expenses/approval#pending", live: "expensesPending", permission: "view_expenses" },
      { label: "Drafts pending", href: "/expenses/approval#drafts", live: "expenseDrafts", permission: "view_expenses" },
      {
        label: "Production extra, no lot",
        href: "/expenses/approval#production-extra",
        live: "productionExtra",
        permission: "view_expenses",
      },
      {
        label: "Possible duplicates",
        href: "/expenses/approval#duplicates",
        live: "expenseDuplicates",
        permission: "view_expenses",
      },
    ],
  },
  {
    title: "Parties",
    tiles: [
      { label: "Overdue (15 d)", href: "/parties/review#overdue", live: "partiesOverdue", permission: "view_parties" },
      {
        label: "Import duplicate review",
        href: "/parties/review#import-duplicates",
        live: "partiesImportReview",
        permission: "view_parties",
      },
      { label: "Bill total mismatch", href: "/parties/review#totals", live: "partiesTotalMismatch", permission: "view_parties" },
    ],
  },
  {
    title: "SKU / products",
    tiles: [
      { label: "SKU review queue", href: "/products", live: "openReviews", permission: "view_products" },
      { label: "Shopify sync failed", href: "/shopify/stock", live: "syncFailed", permission: "view_shopify_sync" },
    ],
  },
  {
    title: "Production",
    tiles: [
      { label: "Lots late at a stage", href: "/production?late=1", live: "lotsLate", permission: "view_production" },
      {
        label: "Typed SKU cost awaiting approval",
        href: "/production?cost=1",
        live: "costsWaiting",
        permission: "view_cost_and_profit",
      },
      { label: "Wastage HIGH", href: "/production?wastage=1", live: "wastageHigh", permission: "view_production" },
    ],
  },
  {
    title: "Reports",
    tiles: [
      { label: "Monthly profit and loss", href: "/reports/pnl", permission: "view_cost_and_profit" },
    ],
  },
  {
    title: "Import",
    tiles: [
      { label: "Open review items", href: "/import", live: "openImportReviews", permission: "view_import" },
      { label: "Cutover reconcile", href: "/import/reconcile", permission: "view_cutover" },
      { label: "Last import run", href: "/import", permission: "view_import" },
      { label: "Shopify order sync", href: "/shopify", permission: "view_shopify_sync" },
    ],
  },
];

export function visibleHomeGroups(roles: readonly string[]): HomeGroup[] {
  return HOME_GROUPS.map((group) => ({
    ...group,
    tiles: group.tiles.filter((tile) => hasPermission(roles, tile.permission)),
  })).filter((group) => group.tiles.length > 0);
}
