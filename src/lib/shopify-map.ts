// Shopify REST webhook body and Admin GraphQL order node → one shape.
// Amounts are shop currency. Selection.pk is PKR. A different currency is kept
// on the raw status so the order is not dropped.

export class ShopifyOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyOrderError";
  }
}

export type MappedShopifyLine = {
  shopifyLineItemId: string;
  variantId: string | null;
  sku: string | null;
  title: string | null;
  quantity: number;
  removed: boolean;
  unitPrice: string;
  lineDiscount: string;
};

export type MappedShopifyOrder = {
  shopifyOrderId: string;
  orderNo: string;
  createdAt: string;
  updatedAt: string | null;
  cancelledAt: string | null;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  tags: string[];
  note: string | null;
  currency: string | null;
  totalPrice: string;
  totalDiscounts: string;
  totalOutstanding: string | null;
  gateways: string[];
  customer: {
    shopifyCustomerId: string | null;
    name: string | null;
    phone: string | null;
  };
  shipping: {
    name: string | null;
    phone: string | null;
    city: string | null;
    address: string | null;
  };
  lines: MappedShopifyLine[];
  linesComplete: boolean;
};

const BIGINT_MAX = 9223372036854775807n;

export function parseShopifyId(value: unknown): string | null {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    return String(value);
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const gid = /^gid:\/\/shopify\/[A-Za-z]+\/([1-9][0-9]*)$/.exec(trimmed);
  const digits = gid ? gid[1] : trimmed;
  if (!digits || !/^[1-9][0-9]*$/.test(digits)) return null;
  const parsed = BigInt(digits);
  if (parsed <= 0n || parsed > BIGINT_MAX) return null;
  return digits;
}

export function parseMoney(value: unknown): string | null {
  const text = typeof value === "number" && Number.isFinite(value) ? value.toFixed(4) : typeof value === "string" ? value.trim() : "";
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  if (whole.length > 10) return null;
  const digits = (frac + "000").slice(0, 3);
  let cents = BigInt(whole) * 100n + BigInt(digits.slice(0, 2));
  if (digits[2] !== undefined && digits[2] >= "5") cents += 1n;
  if (cents > 999999999999n) return null;
  const rendered = cents.toString().padStart(3, "0");
  return `${rendered.slice(0, -2)}.${rendered.slice(-2)}`;
}

export function tagsHaveCancelPending(tags: readonly string[]): boolean {
  return tags.some((tag) => tag.trim().toLowerCase().startsWith("cancel pending"));
}

export function shopifyPaymentMode(gateways: readonly string[]): "cod" | "bank_prepaid" {
  if (gateways.length === 0) return "cod";
  if (gateways.some((gateway) => /cod|cash on delivery/i.test(gateway))) return "cod";
  return "bank_prepaid";
}

export function shopifyPaymentStatus(financial: string | null): "pending" | "paid" {
  const key = (financial ?? "").trim().toLowerCase().replaceAll(" ", "_");
  if (key === "paid" || key === "partially_paid" || key === "partially_refunded") return "paid";
  return "pending";
}

export function shopifyStatusRaw(input: {
  cancelled: boolean;
  fulfillment: string | null;
  currency: string | null;
}): string {
  let base = "Unfulfilled";
  if (input.cancelled) {
    base = "Cancelled";
  } else {
    const fulfillment = (input.fulfillment ?? "").trim().toLowerCase().replaceAll(" ", "_");
    if (fulfillment === "fulfilled") base = "Fulfilled";
    else if (fulfillment === "partial" || fulfillment === "partially_fulfilled") base = "Partial";
    else if (fulfillment === "restocked") base = "Restocked";
  }
  const currency = input.currency?.trim().toUpperCase() ?? "";
  if (currency && currency !== "PKR") return `${base} ${currency}`;
  return base;
}

export function prepaidAdvance(sale: string, outstanding: string | null, financial: string | null): string {
  if (outstanding !== null) {
    const saleCents = moneyCents(sale);
    const dueCents = moneyCents(outstanding);
    const advance = saleCents > dueCents ? saleCents - dueCents : 0n;
    return formatCents(advance);
  }
  if (shopifyPaymentStatus(financial) === "paid") return sale;
  return "0.00";
}

function moneyCents(value: string): bigint {
  const [whole, frac = "00"] = value.split(".");
  return BigInt(whole ?? "0") * 100n + BigInt((frac + "00").slice(0, 2));
}

function formatCents(cents: bigint): string {
  const rendered = cents.toString().padStart(3, "0");
  return `${rendered.slice(0, -2)}.${rendered.slice(-2)}`;
}

export function mapRestOrder(payload: unknown, linesComplete = true): MappedShopifyOrder {
  const order = asRecord(payload);
  if (!order) throw new ShopifyOrderError("Shopify payload is not an order object.");
  const shopifyOrderId = parseShopifyId(order.admin_graphql_api_id) ?? parseShopifyId(order.id);
  if (!shopifyOrderId) throw new ShopifyOrderError("Shopify order id is missing.");
  const customer = asRecord(order.customer);
  const shipping = asRecord(order.shipping_address);
  const billing = asRecord(order.billing_address);
  const lineItems = order.line_items;
  if (!Array.isArray(lineItems)) throw new ShopifyOrderError("Shopify order has no line_items array.");
  return {
    shopifyOrderId,
    orderNo: orderNo(order.name, order.order_number),
    createdAt: requireTimestamp(order.created_at, "created_at"),
    updatedAt: optionalTimestamp(order.updated_at),
    cancelledAt: optionalTimestamp(order.cancelled_at),
    financialStatus: optionalText(order.financial_status),
    fulfillmentStatus: optionalText(order.fulfillment_status),
    tags: splitTags(order.tags),
    note: optionalText(order.note),
    currency: optionalText(order.currency)?.toUpperCase() ?? null,
    totalPrice: requireMoney(order.current_total_price ?? order.total_price, "total"),
    totalDiscounts: requireMoney(order.current_total_discounts ?? order.total_discounts ?? "0", "discount"),
    totalOutstanding: optionalMoney(order.total_outstanding),
    gateways: gatewaysFrom(order),
    customer: {
      shopifyCustomerId: customer ? (parseShopifyId(customer.admin_graphql_api_id) ?? parseShopifyId(customer.id)) : null,
      name: joinName(customer?.first_name, customer?.last_name) ?? optionalText(shipping?.name),
      phone: optionalText(customer?.phone),
    },
    shipping: {
      name: optionalText(shipping?.name) ?? joinName(shipping?.first_name, shipping?.last_name),
      phone: optionalText(shipping?.phone) ?? optionalText(customer?.phone) ?? optionalText(billing?.phone) ?? optionalText(order.phone),
      city: optionalText(shipping?.city) ?? optionalText(billing?.city),
      address: joinAddress(shipping?.address1, shipping?.address2),
    },
    lines: lineItems.map((item, index) => mapRestLine(item, index)),
    linesComplete,
  };
}

export function mapGraphqlOrder(node: unknown, linesComplete = true): MappedShopifyOrder {
  const order = asRecord(node);
  if (!order) throw new ShopifyOrderError("Shopify order node is missing.");
  const shopifyOrderId = parseShopifyId(order.id) ?? parseShopifyId(order.legacyResourceId);
  if (!shopifyOrderId) throw new ShopifyOrderError("Shopify order id is missing.");
  const customer = asRecord(order.customer);
  const shipping = asRecord(order.shippingAddress);
  const connection = asRecord(order.lineItems);
  const nodes = connection?.nodes;
  if (!Array.isArray(nodes)) throw new ShopifyOrderError("Shopify order has no line items.");
  const page = asRecord(connection?.pageInfo);
  const complete = linesComplete && page?.hasNextPage !== true;
  return {
    shopifyOrderId,
    orderNo: orderNo(order.name, null),
    createdAt: requireTimestamp(order.createdAt, "createdAt"),
    updatedAt: optionalTimestamp(order.updatedAt),
    cancelledAt: optionalTimestamp(order.cancelledAt),
    financialStatus: optionalText(order.displayFinancialStatus),
    fulfillmentStatus: optionalText(order.displayFulfillmentStatus),
    tags: splitTags(order.tags),
    note: optionalText(order.note),
    currency: moneyCurrency(order.currentTotalPriceSet) ?? moneyCurrency(order.totalPriceSet) ?? optionalText(order.currencyCode),
    totalPrice: requireMoney(moneyAmount(order.currentTotalPriceSet) ?? moneyAmount(order.totalPriceSet), "total"),
    totalDiscounts: requireMoney(moneyAmount(order.currentTotalDiscountsSet) ?? "0", "discount"),
    totalOutstanding: optionalMoney(moneyAmount(order.totalOutstandingSet)),
    gateways: splitTags(order.paymentGatewayNames),
    customer: {
      shopifyCustomerId: customer ? (parseShopifyId(customer.id) ?? parseShopifyId(customer.legacyResourceId)) : null,
      name: optionalText(customer?.displayName) ?? joinName(customer?.firstName, customer?.lastName),
      phone: customerPhone(customer),
    },
    shipping: {
      name: optionalText(shipping?.name),
      phone: optionalText(shipping?.phone) ?? customerPhone(customer) ?? optionalText(order.phone),
      city: optionalText(shipping?.city),
      address: joinAddress(shipping?.address1, shipping?.address2),
    },
    lines: nodes.map((item, index) => mapGraphqlLine(item, index)),
    linesComplete: complete,
  };
}

function mapRestLine(value: unknown, index: number): MappedShopifyLine {
  const line = asRecord(value);
  if (!line) throw new ShopifyOrderError(`Line ${index + 1} is not an object.`);
  const shopifyLineItemId = parseShopifyId(line.admin_graphql_api_id) ?? parseShopifyId(line.id);
  if (!shopifyLineItemId) throw new ShopifyOrderError(`Line ${index + 1} has no id.`);
  const ordered = positiveInt(line.quantity);
  const current = line.current_quantity === undefined || line.current_quantity === null ? ordered : positiveInt(line.current_quantity);
  if (ordered === null || ordered < 1 || ordered > 1_000_000) {
    throw new ShopifyOrderError(`Line ${index + 1} has no quantity.`);
  }
  return {
    shopifyLineItemId,
    variantId: parseShopifyId(line.variant_id),
    sku: optionalText(line.sku),
    title: optionalText(line.title) ?? optionalText(line.name),
    quantity: ordered,
    removed: current === 0,
    unitPrice: requireMoney(line.price ?? "0", `line ${index + 1} price`),
    lineDiscount: requireMoney(line.total_discount ?? "0", `line ${index + 1} discount`),
  };
}

function mapGraphqlLine(value: unknown, index: number): MappedShopifyLine {
  const line = asRecord(value);
  if (!line) throw new ShopifyOrderError(`Line ${index + 1} is not an object.`);
  const shopifyLineItemId = parseShopifyId(line.id);
  if (!shopifyLineItemId) throw new ShopifyOrderError(`Line ${index + 1} has no id.`);
  const variant = asRecord(line.variant);
  const ordered = positiveInt(line.quantity);
  const current = positiveInt(line.currentQuantity);
  if (ordered === null || ordered < 1 || ordered > 1_000_000) {
    throw new ShopifyOrderError(`Line ${index + 1} has no quantity.`);
  }
  return {
    shopifyLineItemId,
    variantId: variant ? (parseShopifyId(variant.id) ?? parseShopifyId(variant.legacyResourceId)) : null,
    sku: optionalText(line.sku) ?? (variant ? optionalText(variant.sku) : null),
    title: optionalText(line.title) ?? optionalText(line.name),
    quantity: ordered,
    removed: current === 0,
    unitPrice: requireMoney(moneyAmount(line.originalUnitPriceSet) ?? "0", `line ${index + 1} price`),
    lineDiscount: requireMoney(moneyAmount(line.totalDiscountSet) ?? "0", `line ${index + 1} discount`),
  };
}

function orderNo(name: unknown, orderNumber: unknown): string {
  if (typeof name === "string") {
    const trimmed = name.trim();
    if (/^#[A-Za-z0-9][A-Za-z0-9-]{0,30}$/.test(trimmed)) return trimmed;
  }
  if (typeof orderNumber === "number" && Number.isSafeInteger(orderNumber) && orderNumber > 0) return `#${orderNumber}`;
  if (typeof orderNumber === "string" && /^[1-9][0-9]{0,18}$/.test(orderNumber)) return `#${orderNumber}`;
  throw new ShopifyOrderError("Shopify order name is missing.");
}

function requireMoney(value: unknown, label: string): string {
  const money = parseMoney(value);
  if (!money) throw new ShopifyOrderError(`Shopify ${label} is not an amount.`);
  return money;
}

function optionalMoney(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return parseMoney(value);
}

function requireTimestamp(value: unknown, label: string): string {
  const text = optionalTimestamp(value);
  if (!text) throw new ShopifyOrderError(`Shopify ${label} is missing.`);
  return text;
}

function optionalTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function customerPhone(customer: Record<string, unknown> | null): string | null {
  if (!customer) return null;
  const nested = asRecord(customer.defaultPhoneNumber);
  return optionalText(nested?.phoneNumber) ?? optionalText(customer.phone);
}

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function joinName(first: unknown, last: unknown): string | null {
  const parts = [optionalText(first), optionalText(last)].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" ") : null;
}

function joinAddress(line1: unknown, line2: unknown): string | null {
  const parts = [optionalText(line1), optionalText(line2)].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(", ") : null;
}

function splitTags(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item.trim() : "")).filter((item) => item !== "");
  }
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function gatewaysFrom(order: Record<string, unknown>): string[] {
  const names = splitTags(order.payment_gateway_names);
  if (names.length > 0) return names;
  const gateway = optionalText(order.gateway);
  return gateway ? [gateway] : [];
}

function moneyAmount(value: unknown): string | null {
  const bag = asRecord(value);
  const shop = asRecord(bag?.shopMoney);
  const amount = shop?.amount;
  return typeof amount === "string" || typeof amount === "number" ? String(amount) : null;
}

function moneyCurrency(value: unknown): string | null {
  const bag = asRecord(value);
  const shop = asRecord(bag?.shopMoney);
  return optionalText(shop?.currencyCode)?.toUpperCase() ?? null;
}

function positiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
