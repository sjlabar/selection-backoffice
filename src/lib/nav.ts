export type NavItem = {
  href: string;
  label: string;
  ready: boolean;
  screen: string;
};

// Top-level screens from the Phase 0 wireframes (11).
// Products, Orders, Dispatch, Stock, Returns, Payments, Expenses, Parties, Production, and Import are working.
export const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "Home", ready: true, screen: "Home / queues" },
  { href: "/orders", label: "Orders", ready: true, screen: "Order list and detail" },
  { href: "/orders/new", label: "New order", ready: false, screen: "Manual order entry" },
  { href: "/products", label: "Products", ready: true, screen: "Products and SKUs" },
  { href: "/stock", label: "Stock", ready: true, screen: "Stock and movements" },
  { href: "/dispatch", label: "Dispatch", ready: true, screen: "Dispatch and booking" },
  { href: "/returns", label: "Returns", ready: true, screen: "Returns scan" },
  { href: "/payments", label: "Payments", ready: true, screen: "Courier payments" },
  { href: "/expenses", label: "Expenses", ready: true, screen: "Expenses" },
  { href: "/parties", label: "Parties", ready: true, screen: "Party bills and ledger" },
  { href: "/production", label: "Production", ready: true, screen: "Production lots" },
  { href: "/import", label: "Import", ready: true, screen: "Import runs" },
];

export type HomeTile = {
  label: string;
  href: string;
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
    | "wastageHigh";
};

export type HomeGroup = {
  title: string;
  tiles: readonly HomeTile[];
};

// Queue names from wireframe 1. Only the SKU review queue has a table in this step.
export const HOME_GROUPS: readonly HomeGroup[] = [
  {
    title: "Orders and dispatch",
    tiles: [
      { label: "Booked, not picked up", href: "/dispatch#booked", live: "bookedWaiting" },
      { label: "CN pending (prepaid)", href: "/dispatch#cn-pending", live: "cnPending" },
      { label: "Fulfilled on Shopify, CN missing", href: "/orders" },
      { label: "Cancel pending", href: "/orders" },
    ],
  },
  {
    title: "Returns",
    tiles: [
      { label: "Returned (courier), not received", href: "/returns#pending", live: "courierNotReceived" },
      { label: "Not-found scans open", href: "/returns#not-found", live: "notFoundOpen" },
    ],
  },
  {
    title: "Stock",
    tiles: [
      { label: "Opening stock review", href: "/stock#opening", live: "openingReview" },
      { label: "Negative / zero sellable", href: "/stock?low=1", live: "negativeStock" },
      { label: "Adjustments pending", href: "/stock/adjustments", live: "adjustmentsPending" },
    ],
  },
  {
    title: "Courier payments",
    tiles: [
      { label: "Unmatched settlement lines", href: "/payments#unmatched", live: "unmatchedSettlements" },
      { label: "Delivered, not paid", href: "/payments/pending", live: "deliveredNotPaid" },
      { label: "Paid, not delivered", href: "/payments#paid-not-delivered", live: "paidNotDelivered" },
      { label: "COD mismatch", href: "/payments#cod-mismatch", live: "codMismatch" },
      { label: "Bank difference flagged", href: "/payments#bank", live: "bankDifference" },
      { label: "Remitted, bank not matched", href: "/payments#remitted-open", live: "remittedBankOpen" },
    ],
  },
  {
    title: "Expenses",
    tiles: [
      { label: "Pending approval", href: "/expenses/approval#pending", live: "expensesPending" },
      { label: "Drafts pending", href: "/expenses/approval#drafts", live: "expenseDrafts" },
      { label: "Production extra, no lot", href: "/expenses/approval#production-extra", live: "productionExtra" },
      { label: "Possible duplicates", href: "/expenses/approval#duplicates", live: "expenseDuplicates" },
    ],
  },
  {
    title: "Parties",
    tiles: [
      { label: "Overdue (15 d)", href: "/parties/review#overdue", live: "partiesOverdue" },
      { label: "Import duplicate review", href: "/parties/review#import-duplicates", live: "partiesImportReview" },
      { label: "Bill total mismatch", href: "/parties/review#totals", live: "partiesTotalMismatch" },
    ],
  },
  {
    title: "SKU / products",
    tiles: [
      { label: "SKU review queue", href: "/products", live: "openReviews" },
      { label: "Shopify sync failed", href: "/stock#shopify", live: "syncFailed" },
    ],
  },
  {
    title: "Production",
    tiles: [
      { label: "Lots late at a stage", href: "/production?late=1", live: "lotsLate" },
      { label: "Typed SKU cost awaiting approval", href: "/production?cost=1", live: "costsWaiting" },
      { label: "Wastage HIGH", href: "/production?wastage=1", live: "wastageHigh" },
    ],
  },
  {
    title: "Import",
    tiles: [
      { label: "Open review items", href: "/import", live: "openImportReviews" },
      { label: "Cutover reconcile", href: "/import/reconcile" },
      { label: "Last import run", href: "/import" },
    ],
  },
];
