export const ORDER_STATUSES = [
  "placed",
  "confirmed",
  "dispatched",
  "delivered",
  "returned",
  "cancelled",
] as const;

export const ORDER_CHANNELS = [
  "shopify",
  "whatsapp",
  "instagram",
  "facebook",
  "reseller",
  "manual",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type OrderChannel = (typeof ORDER_CHANNELS)[number];

export type OrderListFilters = {
  q: string | null;
  status: OrderStatus | null;
  channel: OrderChannel | null;
  from: string | null;
  to: string | null;
};

type SearchParams = Record<string, string | string[] | undefined>;

function firstParam(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

function isOrderStatus(value: string): value is OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(value);
}

function isOrderChannel(value: string): value is OrderChannel {
  return (ORDER_CHANNELS as readonly string[]).includes(value);
}

function parseIsoDate(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return value;
}

export function parseOrderListFilters(params: SearchParams): OrderListFilters {
  const q = firstParam(params.q).trim();
  const status = firstParam(params.status);
  const channel = firstParam(params.channel);
  return {
    q: q.length > 0 ? q : null,
    status: isOrderStatus(status) ? status : null,
    channel: isOrderChannel(channel) ? channel : null,
    from: parseIsoDate(firstParam(params.from)),
    to: parseIsoDate(firstParam(params.to)),
  };
}

export function hasOrderListFilters(filters: OrderListFilters): boolean {
  return (
    filters.q !== null ||
    filters.status !== null ||
    filters.channel !== null ||
    filters.from !== null ||
    filters.to !== null
  );
}

export function orderDatesReversed(filters: OrderListFilters): boolean {
  return filters.from !== null && filters.to !== null && filters.from > filters.to;
}

export function containsPattern(raw: string): string {
  return `%${raw.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

// Partial phone search. Fewer than four digits would match too much of the list.
export function searchPhoneDigits(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  return digits.length >= 4 ? digits : null;
}

const ORDER_ID_MAX = 9223372036854775807n;

export function isOrderId(value: string): boolean {
  if (!/^[1-9][0-9]{0,18}$/.test(value)) return false;
  return BigInt(value) <= ORDER_ID_MAX;
}

export function statusLabel(status: string): string {
  switch (status) {
    case "placed":
      return "Placed";
    case "confirmed":
      return "Confirmed";
    case "dispatched":
      return "Dispatched";
    case "delivered":
      return "Delivered";
    case "returned":
      return "Returned";
    case "cancelled":
      return "Cancelled";
    default:
      return status;
  }
}

export function statusBadgeClass(status: string): string {
  if (status === "delivered" || status === "confirmed") return "badge ok";
  if (status === "dispatched" || status === "returned") return "badge warn";
  return "badge";
}

export function channelLabel(channel: string): string {
  switch (channel) {
    case "shopify":
      return "Shopify";
    case "whatsapp":
      return "WhatsApp";
    case "instagram":
      return "Instagram";
    case "facebook":
      return "Facebook";
    case "reseller":
      return "Reseller";
    case "manual":
      return "Manual";
    default:
      return channel;
  }
}

export function paymentStatusLabel(status: string): string {
  switch (status) {
    case "pending":
      return "Pending";
    case "paid":
      return "Paid";
    case "remitted":
      return "Remitted";
    default:
      return status;
  }
}

export function paymentModeLabel(mode: string): string {
  switch (mode) {
    case "cod":
      return "COD";
    case "bank_prepaid":
      return "Bank prepaid";
    default:
      return mode;
  }
}

export function changeSourceLabel(source: string): string {
  switch (source) {
    case "shopify":
      return "Shopify";
    case "courier":
      return "Courier";
    case "user":
      return "User";
    case "import":
      return "Import";
    case "returns_scan":
      return "Returns scan";
    default:
      return source;
  }
}
