import { normalizeCn } from "@/lib/cn";
import { canonicalCourierCode } from "@/lib/courier-sheet";
import { bookingAdapter } from "@/lib/couriers/index";
import { readCourierCredentials } from "@/lib/couriers/credentials";
import { redactSecrets } from "@/lib/couriers/http";
import type { BookShipmentInput, CourierCallLog, TrackContext } from "@/lib/couriers/types";
import type { SqlClient } from "@/lib/courier-sync";
import { isOrderId } from "@/lib/order-format";
import { normalizePkPhone } from "@/lib/phone";

export type ApiBookMode = "one" | "each";

export type ApiBookingOrder = {
  id: string;
  orderNo: string;
  paymentMode: "cod" | "bank_prepaid";
  codAmount: string;
  saleAmount: string;
  advanceReceived: string;
  name: string;
  phone: string;
  city: string;
  address: string;
};

export type ApiBookingPreview = {
  accountId: string;
  courierId: string;
  courierCode: string;
  courierName: string;
  accountNo: string;
  orders: ApiBookingOrder[];
  totalCod: string;
};

export type ApiBookInput = {
  orderIds: string[];
  accountId: string;
  mode: ApiBookMode;
  pieces: number;
  weightGrams: number;
  actorId: string;
  expectedCod: Record<string, string>;
};

export type ApiBookedParcel = {
  shipmentId: string;
  cn: string;
  orderNos: string[];
};

export type ApiBookFailure = {
  orderNos: string[];
  error: string;
};

export type ApiBookOutcome = {
  booked: ApiBookedParcel[];
  failed: ApiBookFailure[];
};

export type BookingCallContext = {
  fetch: typeof fetch;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxAttempts?: number;
  backoffMs?: number;
  gapMs?: number;
};

type OrderRow = {
  id: string;
  order_no: string;
  status: string;
  payment_mode: string;
  cod_amount: string;
  sale_amount: string;
  advance_received: string;
  name: string | null;
  phone: string | null;
  city: string | null;
  address: string | null;
  active_shipment: boolean;
};

type AccountRow = {
  id: string;
  courier_id: string;
  courier_code: string;
  courier_name: string;
  account_no: string;
  booking_api_enabled: boolean;
  api_credential_ref: string | null;
  is_active: boolean;
};

const REF_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

function text(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

export function moneyText(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  return `${whole}.${(frac + "00").slice(0, 2)}`;
}

function cents(amount: string): number {
  const [whole, frac] = amount.split(".");
  return Number(whole) * 100 + Number(frac);
}

function fromCents(value: number): string {
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

function pgError(err: unknown): { code?: string; constraint?: string; message: string } {
  if (!(err instanceof Error)) return { message: "Could not save the booking." };
  const extra = err as Error & { code?: string; constraint?: string };
  return { code: extra.code, constraint: extra.constraint, message: err.message.split("\n")[0] ?? err.message };
}

function callContext(options: BookingCallContext): TrackContext {
  return {
    fetch: options.fetch,
    sleep: options.sleep ?? (async () => {}),
    timeoutMs: options.timeoutMs ?? 15_000,
    maxAttempts: options.maxAttempts ?? 3,
    backoffMs: options.backoffMs ?? 500,
    gapMs: options.gapMs ?? 400,
    env: options.env ?? process.env,
    callLabel: "booking",
  };
}

async function loadAccount(client: SqlClient, accountId: string): Promise<AccountRow | null> {
  const result = await client.query(
    `
    SELECT
      a.id::text AS id,
      a.courier_id::text AS courier_id,
      c.code AS courier_code,
      c.name AS courier_name,
      a.account_no,
      a.booking_api_enabled,
      a.api_credential_ref,
      a.is_active
    FROM courier_accounts AS a
    JOIN couriers AS c ON c.id = a.courier_id
    WHERE a.id = $1::bigint
    `,
    [accountId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: text(row.id),
    courier_id: text(row.courier_id),
    courier_code: text(row.courier_code),
    courier_name: text(row.courier_name),
    account_no: text(row.account_no),
    booking_api_enabled: row.booking_api_enabled === true,
    api_credential_ref: row.api_credential_ref == null ? null : text(row.api_credential_ref),
    is_active: row.is_active === true,
  };
}

async function loadOrders(client: SqlClient, orderIds: string[]): Promise<OrderRow[]> {
  const result = await client.query(
    `
    SELECT
      o.id::text AS id,
      o.order_no,
      o.status::text AS status,
      o.payment_mode::text AS payment_mode,
      o.cod_amount::text AS cod_amount,
      o.sale_amount::text AS sale_amount,
      o.advance_received::text AS advance_received,
      COALESCE(NULLIF(btrim(o.ship_name), ''), NULLIF(btrim(c.name), '')) AS name,
      COALESCE(NULLIF(btrim(o.ship_phone), ''), c.phone_norm) AS phone,
      COALESCE(NULLIF(btrim(o.ship_city), ''), NULLIF(btrim(c.city), '')) AS city,
      COALESCE(NULLIF(btrim(o.ship_address), ''), NULLIF(btrim(c.address), '')) AS address,
      EXISTS (
        SELECT 1 FROM shipment_orders AS so
        WHERE so.order_id = o.id AND so.is_active
      ) AS active_shipment
    FROM orders AS o
    LEFT JOIN customers AS c ON c.id = o.customer_id
    WHERE o.id = ANY ($1::bigint[])
      AND o.deleted_at IS NULL
    ORDER BY o.order_no
    FOR UPDATE OF o
    `,
    [orderIds],
  );
  return result.rows.map((row) => ({
    id: text(row.id),
    order_no: text(row.order_no),
    status: text(row.status),
    payment_mode: text(row.payment_mode),
    cod_amount: text(row.cod_amount),
    sale_amount: text(row.sale_amount),
    advance_received: text(row.advance_received),
    name: row.name == null ? null : text(row.name),
    phone: row.phone == null ? null : text(row.phone),
    city: row.city == null ? null : text(row.city),
    address: row.address == null ? null : text(row.address),
    active_shipment: row.active_shipment === true,
  }));
}

function toPreviewOrder(row: OrderRow): { ok: true; order: ApiBookingOrder } | { ok: false; error: string } {
  if (row.status !== "confirmed") return { ok: false, error: `${row.order_no} is not confirmed.` };
  if (row.active_shipment) return { ok: false, error: `${row.order_no} already has an active shipment.` };
  if (row.payment_mode !== "cod" && row.payment_mode !== "bank_prepaid") {
    return { ok: false, error: `${row.order_no} has no payment mode.` };
  }
  const cod = moneyText(row.cod_amount);
  const sale = moneyText(row.sale_amount);
  const advance = moneyText(row.advance_received);
  if (!cod || !sale || !advance) return { ok: false, error: `${row.order_no} has no COD amount.` };
  const name = row.name?.trim() ?? "";
  const city = row.city?.trim() ?? "";
  const address = row.address?.trim() ?? "";
  const phone = normalizePkPhone(row.phone ?? "");
  if (!name) return { ok: false, error: `${row.order_no} needs a consignee name.` };
  if (!phone) return { ok: false, error: `${row.order_no} needs a mobile in 03XXXXXXXXX form.` };
  if (!city) return { ok: false, error: `${row.order_no} needs a city.` };
  if (!address) return { ok: false, error: `${row.order_no} needs a shipping address.` };
  return {
    ok: true,
    order: {
      id: row.id,
      orderNo: row.order_no,
      paymentMode: row.payment_mode,
      codAmount: cod,
      saleAmount: sale,
      advanceReceived: advance,
      name,
      phone,
      city,
      address,
    },
  };
}

export async function loadApiBookingPreview(
  client: SqlClient,
  orderIds: string[],
  accountId: string,
  mode: ApiBookMode,
): Promise<{ ok: true; preview: ApiBookingPreview } | { ok: false; error: string }> {
  if (!isOrderId(accountId)) return { ok: false, error: "Pick a courier account." };
  if (orderIds.length === 0 || orderIds.some((id) => !isOrderId(id))) {
    return { ok: false, error: "Pick a confirmed order." };
  }
  if (new Set(orderIds).size !== orderIds.length) return { ok: false, error: "The same order was picked twice." };
  const account = await loadAccount(client, accountId);
  if (!account || !account.is_active) return { ok: false, error: "Pick a courier account." };
  if (!account.booking_api_enabled) {
    return { ok: false, error: "Booking API is off for this account. Type the CN." };
  }
  const rows = await loadOrders(client, orderIds);
  if (rows.length !== orderIds.length) return { ok: false, error: "Pick a confirmed order." };
  const orders: ApiBookingOrder[] = [];
  for (const row of rows) {
    const built = toPreviewOrder(row);
    if (!built.ok) return built;
    orders.push(built.order);
  }
  if (mode === "one" && orders.length > 1) {
    const first = orders[0];
    const mismatch = orders.some(
      (order) =>
        order.phone !== first?.phone ||
        order.city.toLowerCase() !== first?.city.toLowerCase() ||
        order.address.toLowerCase() !== first?.address.toLowerCase(),
    );
    if (mismatch) {
      return {
        ok: false,
        error: "These orders do not share a phone, city, and address. Book one CN each.",
      };
    }
  }
  const total = fromCents(orders.reduce((sum, order) => sum + cents(order.codAmount), 0));
  return {
    ok: true,
    preview: {
      accountId: account.id,
      courierId: account.courier_id,
      courierCode: account.courier_code,
      courierName: account.courier_name,
      accountNo: account.account_no,
      orders,
      totalCod: total,
    },
  };
}

async function writeCall(
  client: SqlClient,
  input: {
    accountId: string;
    shipmentId: string | null;
    action: "book" | "cancel" | "loadsheet";
    log: CourierCallLog;
    ok: boolean;
    actorId: string;
    secrets: readonly string[];
  },
): Promise<void> {
  await client.query(
    `
    INSERT INTO courier_api_calls (
      courier_account_id, shipment_id, action, request_summary, response_summary,
      http_status, ok, called_by
    ) VALUES (
      $1::bigint, $2::bigint, $3, $4, $5, $6, $7, $8::bigint
    )
    `,
    [
      input.accountId,
      input.shipmentId,
      input.action,
      redactSecrets(input.log.requestSummary, input.secrets),
      redactSecrets(input.log.responseSummary, input.secrets),
      input.log.httpStatus,
      input.ok,
      input.actorId,
    ],
  );
}

async function duplicateMessage(client: SqlClient, courierId: string, cn: string): Promise<string> {
  const rows = await client.query(
    `
    SELECT string_agg(o.order_no, ', ' ORDER BY o.order_no) AS order_nos
    FROM shipments AS s
    LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    LEFT JOIN orders AS o ON o.id = so.order_id
    WHERE canonical_courier_id(s.courier_id) = canonical_courier_id($1::bigint)
      AND s.cn = normalize_cn($2)
    `,
    [courierId, cn],
  );
  const orderNos = text(rows.rows[0]?.order_nos);
  if (orderNos) return `This CN is already used for this courier (${orderNos}).`;
  return "This CN is already used for this courier.";
}

function sameCod(order: ApiBookingOrder, expected: Record<string, string>): string | null {
  const shown = moneyText(expected[order.id] ?? "");
  if (!shown || shown !== order.codAmount) {
    return `${order.orderNo} COD changed. Review it again before booking.`;
  }
  return null;
}

async function saveApiShipment(
  client: SqlClient,
  input: {
    orderIds: string[];
    courierId: string;
    accountId: string;
    cn: string;
    bookingRef: string | null;
    labelUrl: string | null;
    pieces: number;
    weightGrams: number;
    city: string;
    actorId: string;
  },
): Promise<{ ok: true; shipmentId: string } | { ok: false; error: string }> {
  await client.query("SAVEPOINT api_book");
  try {
    const inserted = await client.query(
      `
      SELECT book_api_shipment(
        $1::bigint[], $2::bigint, $3::bigint, $4::text, $5::bigint, $6::text, $7::text,
        $8::smallint, $9::integer, $10::text
      )::text AS id
      `,
      [
        input.orderIds,
        input.courierId,
        input.accountId,
        input.cn,
        input.actorId,
        input.bookingRef,
        input.labelUrl,
        input.pieces,
        input.weightGrams,
        input.city,
      ],
    );
    await client.query("RELEASE SAVEPOINT api_book");
    const shipmentId = text(inserted.rows[0]?.id);
    if (!shipmentId) return { ok: false, error: "Could not save the booking." };
    return { ok: true, shipmentId };
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT api_book");
    await client.query("RELEASE SAVEPOINT api_book");
    const pg = pgError(error);
    if (pg.constraint === "shipments_courier_cn_key" || pg.message.includes("shipments_courier_cn_key")) {
      const duplicate = await duplicateMessage(client, input.courierId, input.cn);
      return { ok: false, error: `The courier booked ${input.cn}, but it was not saved. ${duplicate}` };
    }
    if (pg.code === "55000") {
      return { ok: false, error: `The courier booked ${input.cn}, but it was not saved. ${pg.message}` };
    }
    return { ok: false, error: `The courier booked ${input.cn}, but it was not saved.` };
  }
}

async function bookGroup(
  client: SqlClient,
  account: AccountRow,
  orders: ApiBookingOrder[],
  input: ApiBookInput,
  ctx: TrackContext,
): Promise<{ booked: ApiBookedParcel | null; failed: ApiBookFailure | null }> {
  const orderNos = orders.map((order) => order.orderNo);
  for (const order of orders) {
    const mismatch = sameCod(order, input.expectedCod);
    if (mismatch) return { booked: null, failed: { orderNos, error: mismatch } };
  }
  const fresh = await loadOrders(client, orders.map((order) => order.id));
  if (fresh.length !== orders.length) {
    return { booked: null, failed: { orderNos, error: "Pick a confirmed order." } };
  }
  const rebuilt: ApiBookingOrder[] = [];
  for (const row of fresh) {
    const built = toPreviewOrder(row);
    if (!built.ok) return { booked: null, failed: { orderNos, error: built.error } };
    const mismatch = sameCod(built.order, input.expectedCod);
    if (mismatch) return { booked: null, failed: { orderNos, error: mismatch } };
    rebuilt.push(built.order);
  }
  const adapter = bookingAdapter(account.courier_code);
  if (!adapter) {
    return {
      booked: null,
      failed: { orderNos, error: `${account.courier_name} has no booking API. Type the CN.` },
    };
  }
  const credentials = readCourierCredentials(
    canonicalCourierCode(account.courier_code),
    account.api_credential_ref ?? "",
    ctx.env,
  );
  if (!credentials.ok) {
    const names = credentials.missing.length > 0 ? credentials.missing.join(", ") : "the credential prefix";
    return { booked: null, failed: { orderNos, error: `${names} is not set.` } };
  }
  const total = fromCents(rebuilt.reduce((sum, order) => sum + cents(order.codAmount), 0));
  const first = rebuilt[0];
  if (!first) return { booked: null, failed: { orderNos, error: "Pick a confirmed order." } };
  const payload: BookShipmentInput = {
    orderRef: rebuilt.map((order) => order.orderNo).join(", "),
    pieces: input.pieces,
    weightGrams: input.weightGrams,
    codAmount: total,
    consigneeName: first.name,
    consigneePhone: first.phone,
    consigneeAddress: first.address,
    consigneeCity: first.city,
    consigneeEmail: null,
    remarks: null,
    paymentMode: rebuilt.every((order) => order.paymentMode === "bank_prepaid") ? "bank_prepaid" : "cod",
    accountNo: account.account_no,
  };
  const result = await adapter.bookShipment(payload, credentials.secrets, ctx);
  if (!result.ok) {
    if (result.log) {
      await writeCall(client, {
        accountId: account.id,
        shipmentId: null,
        action: "book",
        log: result.log,
        ok: false,
        actorId: input.actorId,
        secrets: credentials.secrets.secretValues,
      });
    }
    return {
      booked: null,
      failed: { orderNos, error: redactSecrets(result.error, credentials.secrets.secretValues) },
    };
  }
  const cn = normalizeCn(result.cn);
  if (!cn) {
    if (result.log) {
      await writeCall(client, {
        accountId: account.id,
        shipmentId: null,
        action: "book",
        log: { ...result.log, responseSummary: "The courier response had no CN." },
        ok: false,
        actorId: input.actorId,
        secrets: credentials.secrets.secretValues,
      });
    }
    return { booked: null, failed: { orderNos, error: "The courier did not return a CN." } };
  }
  const saved = await saveApiShipment(client, {
    orderIds: rebuilt.map((order) => order.id),
    courierId: account.courier_id,
    accountId: account.id,
    cn,
    bookingRef: result.courierBookingRef,
    labelUrl: result.labelUrl,
    pieces: input.pieces,
    weightGrams: input.weightGrams,
    city: first.city,
    actorId: input.actorId,
  });
  await writeCall(client, {
    accountId: account.id,
    shipmentId: saved.ok ? saved.shipmentId : null,
    action: "book",
    log: saved.ok ? result.log : { ...result.log, responseSummary: saved.error },
    ok: saved.ok,
    actorId: input.actorId,
    secrets: credentials.secrets.secretValues,
  });
  if (!saved.ok) return { booked: null, failed: { orderNos, error: saved.error } };
  return { booked: { shipmentId: saved.shipmentId, cn, orderNos }, failed: null };
}

export async function bookOrdersViaApi(
  client: SqlClient,
  input: ApiBookInput,
  options: BookingCallContext,
): Promise<ApiBookOutcome> {
  const preview = await loadApiBookingPreview(client, input.orderIds, input.accountId, input.mode);
  if (!preview.ok) return { booked: [], failed: [{ orderNos: [], error: preview.error }] };
  if (input.pieces < 1 || input.pieces > 50 || input.weightGrams < 1 || input.weightGrams > 100_000) {
    return { booked: [], failed: [{ orderNos: [], error: "Pieces or weight is not valid." }] };
  }
  const account = await loadAccount(client, input.accountId);
  if (!account) return { booked: [], failed: [{ orderNos: [], error: "Pick a courier account." }] };
  const ctx = callContext(options);
  const groups = input.mode === "each" ? preview.preview.orders.map((order) => [order]) : [preview.preview.orders];
  const booked: ApiBookedParcel[] = [];
  const failed: ApiBookFailure[] = [];
  for (const group of groups) {
    const result = await bookGroup(client, account, group, input, ctx);
    if (result.booked) booked.push(result.booked);
    if (result.failed) failed.push(result.failed);
  }
  return { booked, failed };
}

export async function cancelApiBooking(
  client: SqlClient,
  input: { shipmentId: string; actorId: string },
  options: BookingCallContext,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isOrderId(input.shipmentId)) return { ok: false, error: "That parcel was not found." };
  const found = await client.query(
    `
    SELECT
      s.id::text AS id,
      s.cn,
      s.status::text AS status,
      s.booking_source::text AS booking_source,
      a.id::text AS account_id,
      a.booking_api_enabled,
      a.api_credential_ref,
      c.code AS courier_code,
      c.name AS courier_name
    FROM shipments AS s
    JOIN courier_accounts AS a ON a.id = s.courier_account_id
    JOIN couriers AS c ON c.id = s.courier_id
    WHERE s.id = $1::bigint
    FOR UPDATE OF s
    `,
    [input.shipmentId],
  );
  const row = found.rows[0];
  if (!row) return { ok: false, error: "That parcel was not found." };
  if (text(row.booking_source) !== "api" || text(row.status) !== "booked") {
    return { ok: false, error: "Only a booked API parcel can be cancelled." };
  }
  if (row.booking_api_enabled !== true) {
    return { ok: false, error: "Booking API is off for this account." };
  }
  const adapter = bookingAdapter(text(row.courier_code));
  if (!adapter) return { ok: false, error: `${text(row.courier_name)} has no booking API.` };
  const ctx = callContext(options);
  const cancelCode = canonicalCourierCode(text(row.courier_code));
  if (!adapter.supportsCancel && cancelCode === "tcs" && !ctx.env.TCS_CANCEL_URL?.trim()) {
    return { ok: false, error: "TCS cancel is not called until TCS_CANCEL_URL is set." };
  }
  if (!adapter.supportsCancel && cancelCode !== "tcs") {
    return { ok: false, error: `${text(row.courier_name)} cancel is not available. The booking stays.` };
  }
  const credentials = readCourierCredentials(cancelCode, text(row.api_credential_ref), ctx.env);
  if (!credentials.ok) {
    return { ok: false, error: `${credentials.missing.join(", ") || "the credential prefix"} is not set.` };
  }
  const result = await adapter.cancelBooking(text(row.cn), credentials.secrets, ctx);
  if (!result.ok) {
    if (result.log) {
      await writeCall(client, {
        accountId: text(row.account_id),
        shipmentId: input.shipmentId,
        action: "cancel",
        log: result.log,
        ok: false,
        actorId: input.actorId,
        secrets: credentials.secrets.secretValues,
      });
    }
    return { ok: false, error: redactSecrets(result.error, credentials.secrets.secretValues) };
  }
  let savedError: string | null = null;
  await client.query("SAVEPOINT api_cancel");
  try {
    await client.query(`SELECT cancel_booked_shipment($1::bigint, $2::bigint)`, [input.shipmentId, input.actorId]);
    await client.query("RELEASE SAVEPOINT api_cancel");
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT api_cancel");
    await client.query("RELEASE SAVEPOINT api_cancel");
    const pg = pgError(error);
    savedError =
      pg.code === "55000"
        ? `The courier cancelled ${text(row.cn)}, but it was not saved. ${pg.message}`
        : `The courier cancelled ${text(row.cn)}, but it was not saved.`;
  }
  if (result.log) {
    await writeCall(client, {
      accountId: text(row.account_id),
      shipmentId: input.shipmentId,
      action: "cancel",
      log: savedError ? { ...result.log, responseSummary: savedError } : result.log,
      ok: savedError === null,
      actorId: input.actorId,
      secrets: credentials.secrets.secretValues,
    });
  }
  if (savedError) return { ok: false, error: savedError };
  return { ok: true };
}

export async function generateApiLoadsheet(
  client: SqlClient,
  input: { shipmentIds: string[]; actorId: string },
  options: BookingCallContext,
): Promise<{ ok: true; loadsheetId: string } | { ok: false; error: string }> {
  if (input.shipmentIds.length === 0 || input.shipmentIds.some((id) => !isOrderId(id))) {
    return { ok: false, error: "Pick a booked parcel." };
  }
  const found = await client.query(
    `
    SELECT
      s.id::text AS id,
      s.cn,
      s.status::text AS status,
      s.courier_id::text AS courier_id,
      a.id::text AS account_id,
      a.booking_api_enabled,
      a.api_credential_ref,
      c.code AS courier_code,
      c.name AS courier_name
    FROM shipments AS s
    JOIN courier_accounts AS a ON a.id = s.courier_account_id
    JOIN couriers AS c ON c.id = s.courier_id
    WHERE s.id = ANY ($1::bigint[])
    FOR UPDATE OF s
    `,
    [input.shipmentIds],
  );
  if (found.rows.length !== input.shipmentIds.length) return { ok: false, error: "Pick a booked parcel." };
  const accountIds = new Set(found.rows.map((row) => text(row.account_id)));
  if (accountIds.size !== 1) return { ok: false, error: "Select parcels for one courier account." };
  const first = found.rows[0];
  if (!first || first.booking_api_enabled !== true) {
    return { ok: false, error: "Booking API is off for this account. Use the manual loadsheet." };
  }
  if (found.rows.some((row) => text(row.status) !== "booked" || !text(row.cn))) {
    return { ok: false, error: "Only booked parcels with a CN can go on a loadsheet." };
  }
  const adapter = bookingAdapter(text(first.courier_code));
  if (!adapter) return { ok: false, error: `${text(first.courier_name)} has no booking API.` };
  const ctx = callContext(options);
  const code = canonicalCourierCode(text(first.courier_code));
  const configured =
    (code === "trax" && Boolean(ctx.env.TRAX_LOADSHEET_URL?.trim())) ||
    (code === "tcs" && Boolean(ctx.env.TCS_LOADSHEET_URL?.trim()));
  if (!adapter.supportsLoadsheet && !configured) {
    return { ok: false, error: `${text(first.courier_name)} loadsheet is not available. Use the manual loadsheet.` };
  }
  const credentials = readCourierCredentials(code, text(first.api_credential_ref), ctx.env);
  if (!credentials.ok) {
    return { ok: false, error: `${credentials.missing.join(", ") || "the credential prefix"} is not set.` };
  }
  const cns = found.rows.map((row) => text(row.cn));
  const result = await adapter.generateLoadsheet(cns, credentials.secrets, ctx);
  if (!result.ok) {
    if (result.log) {
      await writeCall(client, {
        accountId: text(first.account_id),
        shipmentId: null,
        action: "loadsheet",
        log: result.log,
        ok: false,
        actorId: input.actorId,
        secrets: credentials.secrets.secretValues,
      });
    }
    return { ok: false, error: redactSecrets(result.error, credentials.secrets.secretValues) };
  }
  await client.query("SAVEPOINT api_sheet");
  try {
    const created = await client.query(
      `SELECT create_loadsheet($1::bigint, $2::bigint, $3::bigint, NULL::text, $4::text)::text AS id`,
      [text(first.courier_id), text(first.account_id), input.actorId, result.challanNo],
    );
    const loadsheetId = text(created.rows[0]?.id);
    if (!loadsheetId) throw new Error("Could not save the loadsheet.");
    await client.query(`SELECT add_shipments_to_loadsheet($1::bigint, $2::bigint[], $3::bigint)`, [
      loadsheetId,
      input.shipmentIds,
      input.actorId,
    ]);
    if (result.slipUrl) {
      await client.query(`UPDATE loadsheets SET courier_slip_url = $2 WHERE id = $1::bigint`, [
        loadsheetId,
        result.slipUrl,
      ]);
    }
    await client.query("RELEASE SAVEPOINT api_sheet");
    await writeCall(client, {
      accountId: text(first.account_id),
      shipmentId: null,
      action: "loadsheet",
      log: result.log,
      ok: true,
      actorId: input.actorId,
      secrets: credentials.secrets.secretValues,
    });
    return { ok: true, loadsheetId };
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT api_sheet");
    await client.query("RELEASE SAVEPOINT api_sheet");
    const pg = pgError(error);
    const detail = pg.code === "55000" ? pg.message : "Could not save the loadsheet.";
    const challan = result.challanNo ? ` Courier challan ${result.challanNo}.` : "";
    await writeCall(client, {
      accountId: text(first.account_id),
      shipmentId: null,
      action: "loadsheet",
      log: { ...result.log, responseSummary: `${detail}${challan}` },
      ok: false,
      actorId: input.actorId,
      secrets: credentials.secrets.secretValues,
    });
    return { ok: false, error: `The courier generated a loadsheet, but it was not saved. ${detail}${challan}` };
  }
}

export async function setBookingApiEnabled(
  client: SqlClient,
  input: { accountId: string; enabled: boolean; credentialRef: string | null; actorId: string },
): Promise<void> {
  const current = await client.query(
    `
    SELECT booking_api_enabled, api_enabled, api_credential_ref
    FROM courier_accounts
    WHERE id = $1::bigint
    FOR UPDATE
    `,
    [input.accountId],
  );
  const row = current.rows[0];
  if (!row) throw new Error("That courier account does not exist.");
  const existingRef = row.api_credential_ref == null ? "" : text(row.api_credential_ref);
  const typed = (input.credentialRef ?? "").trim();
  const nextRef = typed || existingRef;
  if (input.enabled && !nextRef) {
    throw new Error("Name the environment variable prefix before turning booking on.");
  }
  if (nextRef && !REF_NAME.test(nextRef)) {
    throw new Error("The credential prefix is uppercase letters, digits, and underscores.");
  }
  await client.query(
    `
    UPDATE courier_accounts
    SET
      booking_api_enabled = $2,
      api_credential_ref = NULLIF($3, '')
    WHERE id = $1::bigint
    `,
    [input.accountId, input.enabled, nextRef],
  );
  await client.query(
    `
    INSERT INTO audit_log (table_name, row_id, action, old_values, new_values, reason, changed_by)
    VALUES ('courier_accounts', $1::bigint, 'update', $2::jsonb, $3::jsonb, $4, $5::bigint)
    `,
    [
      input.accountId,
      JSON.stringify({
        booking_api_enabled: row.booking_api_enabled === true,
        api_enabled: row.api_enabled === true,
        api_credential_ref: existingRef || null,
      }),
      JSON.stringify({
        booking_api_enabled: input.enabled,
        api_enabled: row.api_enabled === true,
        api_credential_ref: nextRef || null,
      }),
      input.enabled ? "Booking API turned on." : "Booking API turned off.",
      input.actorId,
    ],
  );
}
