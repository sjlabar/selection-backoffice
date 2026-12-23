import "server-only";
import type { PoolClient } from "pg";
import { query, withTransaction } from "@/lib/db";
import { actingUserId } from "@/lib/request-actor";
import type { Permission } from "@/lib/permissions";

export type CourierOption = {
  id: string;
  code: string;
  name: string;
  cn_pattern: string | null;
};

export type AccountOption = {
  id: string;
  courier_id: string;
  courier_code: string;
  courier_name: string;
  account_no: string;
  account_name: string | null;
  account_type: string;
  pickup_city: string | null;
  booking_api_enabled: boolean;
};

export type BookableOrder = {
  id: string;
  order_no: string;
  payment_mode: string;
  customer_name: string | null;
  ship_city: string | null;
  cod_amount: string;
  cancel_pending: boolean;
  notes: string | null;
};

export type BookedParcel = {
  shipment_id: string;
  cn: string | null;
  cn_pending: boolean;
  delivery_method: string;
  hand_delivered_note: string | null;
  courier: string | null;
  courier_code: string | null;
  courier_id: string | null;
  booking_source: string;
  booked_at: Date;
  waiting_seconds: number;
  order_nos: string[];
  cod_amount: string;
  destination_city: string | null;
  pieces: number;
  weight_grams: number | null;
  loadsheet_id: string | null;
  example: boolean;
};

export type LoadsheetSummary = {
  id: string;
  loadsheet_no: string;
  status: string;
  courier_id: string;
  courier_name: string;
  account_no: string | null;
  account_name: string | null;
  courier_challan_no: string | null;
  courier_slip_url: string | null;
  handed_over_to: string | null;
  pickup_at: Date | null;
  created_at: Date;
};

export type LoadsheetParcel = {
  shipment_id: string;
  loadsheet_id: string;
  cn: string | null;
  cn_pending: boolean;
  order_nos: string[];
  consignee: string | null;
  destination_city: string | null;
  pieces: number;
  weight_grams: number | null;
  cod_amount: string;
};

export type CnPendingRow = {
  shipment_id: string;
  courier_id: string;
  courier: string;
  cn_pattern: string | null;
  shipment_status: string;
  order_nos: string[];
  example: boolean;
};

export type DispatchBoard = {
  couriers: CourierOption[];
  accounts: AccountOption[];
  bookable: BookableOrder[];
  booked: BookedParcel[];
  openSheets: LoadsheetSummary[];
  handedOver: LoadsheetSummary[];
  parcelsBySheet: Map<string, LoadsheetParcel[]>;
  cnPending: CnPendingRow[];
};

export type DispatchResult = { ok: true } | { ok: false; error: string };

type PgError = Error & { code?: string; constraint?: string };

function pgError(err: unknown): PgError | null {
  if (!(err instanceof Error)) return null;
  return err as PgError;
}

export function dispatchError(err: unknown): string {
  if (!(err instanceof Error)) return "Could not save. Check the form and try again.";
  if (err.message.includes("placeholder user")) return err.message;
  const pg = pgError(err);
  const first = err.message.split("\n")[0] ?? "";
  if (pg?.constraint === "shipments_courier_cn_key" || first.includes("shipments_courier_cn_key")) {
    return "This CN is already used for this courier.";
  }
  if (pg?.code === "55000") return first;
  return "Could not save. Check the form and try again.";
}

function actorId(permission: Permission = "book_dispatch"): string {
  return actingUserId(permission);
}

function actorIdOn(_client: PoolClient, permission: Permission = "book_dispatch"): string {
  return actingUserId(permission);
}

export async function cnPatternMismatch(courierId: string, cnRaw: string): Promise<boolean> {
  const rows = await query<{ mismatch: boolean }>(
    `
    SELECT (normalize_cn($2) !~ canon.cn_pattern) IS TRUE AS mismatch
    FROM couriers AS c
    JOIN couriers AS canon ON canon.id = canonical_courier_id(c.id)
    WHERE c.id = $1::bigint
      AND canon.cn_pattern IS NOT NULL
      AND c.is_active
    `,
    [courierId, cnRaw],
  );
  return rows[0]?.mismatch === true;
}

async function duplicateCnMessage(courierId: string, cnRaw: string): Promise<string> {
  const rows = await query<{ order_nos: string | null }>(
    `
    SELECT string_agg(o.order_no, ', ' ORDER BY o.order_no) AS order_nos
    FROM shipments AS s
    LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    LEFT JOIN orders AS o ON o.id = so.order_id
    WHERE canonical_courier_id(s.courier_id) = canonical_courier_id($1::bigint)
      AND s.cn = normalize_cn($2)
    `,
    [courierId, cnRaw],
  );
  const orderNos = rows[0]?.order_nos;
  if (orderNos) return `This CN is already used for this courier (${orderNos}).`;
  return "This CN is already used for this courier.";
}

function isUniqueCn(err: unknown): boolean {
  const pg = pgError(err);
  return pg?.constraint === "shipments_courier_cn_key" || (pg?.message.includes("shipments_courier_cn_key") ?? false);
}

export async function getDispatchBoard(): Promise<DispatchBoard> {
  const [couriers, accounts, bookable, booked, sheets, cnPending] = await Promise.all([
    query<CourierOption>(`
      SELECT id::text, code, name, cn_pattern
      FROM couriers
      WHERE is_active
        AND alias_of_id IS NULL
      ORDER BY name
    `),
    query<AccountOption>(`
      SELECT
        a.id::text,
        a.courier_id::text,
        c.code AS courier_code,
        c.name AS courier_name,
        a.account_no,
        a.account_name,
        a.account_type::text AS account_type,
        a.pickup_city,
        a.booking_api_enabled
      FROM courier_accounts AS a
      JOIN couriers AS c ON c.id = a.courier_id
      WHERE a.is_active AND c.is_active
      ORDER BY c.name, a.account_no
    `),
    query<BookableOrder>(`
      SELECT
        o.id::text,
        o.order_no,
        o.payment_mode::text AS payment_mode,
        COALESCE(c.name, o.ship_name) AS customer_name,
        COALESCE(o.ship_city, c.city) AS ship_city,
        o.cod_amount::text,
        o.cancel_pending,
        o.notes
      FROM orders AS o
      LEFT JOIN customers AS c ON c.id = o.customer_id
      WHERE o.deleted_at IS NULL
        AND o.status = 'confirmed'
        AND NOT EXISTS (
          SELECT 1 FROM shipment_orders AS so
          WHERE so.order_id = o.id AND so.is_active
        )
      ORDER BY o.order_date, o.id
    `),
    query<BookedParcel>(`
      SELECT
        s.id::text AS shipment_id,
        s.cn,
        s.cn_pending,
        s.delivery_method::text AS delivery_method,
        s.hand_delivered_note,
        c.name AS courier,
        c.code AS courier_code,
        s.courier_id::text AS courier_id,
        s.booking_source::text AS booking_source,
        s.booked_at,
        floor(extract(epoch FROM (now() - s.booked_at)))::int AS waiting_seconds,
        coalesce(array_agg(o.order_no ORDER BY o.order_no) FILTER (WHERE o.id IS NOT NULL), '{}') AS order_nos,
        s.cod_amount::text,
        s.destination_city,
        s.pieces,
        s.weight_grams,
        s.loadsheet_id::text AS loadsheet_id,
        coalesce(bool_or(o.notes LIKE 'EXAMPLE:%'), false) AS example
      FROM shipments AS s
      LEFT JOIN couriers AS c ON c.id = s.courier_id
      LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      LEFT JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
      WHERE s.status = 'booked'
        AND s.loadsheet_id IS NULL
      GROUP BY s.id, c.name, c.code
      ORDER BY s.booked_at, s.id
    `),
    query<LoadsheetSummary>(`
      SELECT
        l.id::text,
        l.loadsheet_no,
        l.status::text AS status,
        l.courier_id::text,
        c.name AS courier_name,
        a.account_no,
        a.account_name,
        l.courier_challan_no,
        l.courier_slip_url,
        l.handed_over_to,
        l.pickup_at,
        l.created_at
      FROM loadsheets AS l
      JOIN couriers AS c ON c.id = l.courier_id
      LEFT JOIN courier_accounts AS a ON a.id = l.courier_account_id
      WHERE l.status IN ('open', 'handed_over')
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT 40
    `),
    query<CnPendingRow>(`
      SELECT
        s.id::text AS shipment_id,
        s.courier_id::text,
        c.name AS courier,
        c.cn_pattern,
        s.status::text AS shipment_status,
        array_agg(o.order_no ORDER BY o.order_no) AS order_nos,
        coalesce(bool_or(o.notes LIKE 'EXAMPLE:%'), false) AS example
      FROM shipments AS s
      JOIN couriers AS c ON c.id = s.courier_id
      JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
      JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
      WHERE s.cn_pending
        AND s.status <> 'cancelled'
      GROUP BY s.id, c.id
      ORDER BY s.booked_at, s.id
    `),
  ]);

  const openSheets = sheets.filter((sheet) => sheet.status === "open");
  const handedOver = sheets.filter((sheet) => sheet.status === "handed_over");
  const sheetIds = sheets.map((sheet) => sheet.id);
  const parcelRows =
    sheetIds.length === 0
      ? []
      : await query<LoadsheetParcel>(
          `
          SELECT
            s.id::text AS shipment_id,
            s.loadsheet_id::text,
            s.cn,
            s.cn_pending,
            coalesce(array_agg(o.order_no ORDER BY o.order_no) FILTER (WHERE o.id IS NOT NULL), '{}') AS order_nos,
            min(COALESCE(o.ship_name, cust.name)) AS consignee,
            s.destination_city,
            s.pieces,
            s.weight_grams,
            s.cod_amount::text
          FROM shipments AS s
          LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
          LEFT JOIN orders AS o ON o.id = so.order_id
          LEFT JOIN customers AS cust ON cust.id = o.customer_id
          WHERE s.loadsheet_id = ANY ($1::bigint[])
          GROUP BY s.id
          ORDER BY s.id
          `,
          [sheetIds],
        );
  const parcelsBySheet = new Map<string, LoadsheetParcel[]>();
  for (const parcel of parcelRows) {
    const list = parcelsBySheet.get(parcel.loadsheet_id) ?? [];
    list.push(parcel);
    parcelsBySheet.set(parcel.loadsheet_id, list);
  }

  return {
    couriers,
    accounts,
    bookable,
    booked,
    openSheets,
    handedOver,
    parcelsBySheet,
    cnPending,
  };
}

export async function getLoadsheet(id: string): Promise<{
  sheet: LoadsheetSummary;
  parcels: LoadsheetParcel[];
} | null> {
  const sheets = await query<LoadsheetSummary>(
    `
    SELECT
      l.id::text,
      l.loadsheet_no,
      l.status::text AS status,
      l.courier_id::text,
      c.name AS courier_name,
      a.account_no,
      a.account_name,
      l.courier_challan_no,
      l.courier_slip_url,
      l.handed_over_to,
      l.pickup_at,
      l.created_at
    FROM loadsheets AS l
    JOIN couriers AS c ON c.id = l.courier_id
    LEFT JOIN courier_accounts AS a ON a.id = l.courier_account_id
    WHERE l.id = $1::bigint
    `,
    [id],
  );
  const sheet = sheets[0];
  if (!sheet) return null;
  const parcels = await query<LoadsheetParcel>(
    `
    SELECT
      s.id::text AS shipment_id,
      s.loadsheet_id::text,
      s.cn,
      s.cn_pending,
      coalesce(array_agg(o.order_no ORDER BY o.order_no) FILTER (WHERE o.id IS NOT NULL), '{}') AS order_nos,
      min(COALESCE(o.ship_name, cust.name)) AS consignee,
      s.destination_city,
      s.pieces,
      s.weight_grams,
      s.cod_amount::text
    FROM shipments AS s
    LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id AND so.is_active
    LEFT JOIN orders AS o ON o.id = so.order_id
    LEFT JOIN customers AS cust ON cust.id = o.customer_id
    WHERE s.loadsheet_id = $1::bigint
    GROUP BY s.id
    ORDER BY min(o.order_no), s.id
    `,
    [id],
  );
  return { sheet, parcels };
}

export type ShipmentLabel = {
  shipment_id: string;
  cn: string;
  booking_source: string;
  label_url: string | null;
  courier_name: string;
  account_no: string | null;
  pieces: number;
  weight_grams: number | null;
  cod_amount: string;
  destination_city: string | null;
  booked_at: Date;
  status: string;
  order_nos: string[];
  consignee: string | null;
  phone: string | null;
  address: string | null;
};

export async function getShipmentLabel(id: string): Promise<ShipmentLabel | null> {
  const rows = await query<ShipmentLabel>(
    `
    SELECT
      s.id::text AS shipment_id,
      s.cn,
      s.booking_source::text AS booking_source,
      s.label_url,
      c.name AS courier_name,
      a.account_no,
      s.pieces,
      s.weight_grams,
      s.cod_amount::text AS cod_amount,
      s.destination_city,
      s.booked_at,
      s.status::text AS status,
      coalesce(array_agg(o.order_no ORDER BY o.order_no) FILTER (WHERE o.id IS NOT NULL), '{}') AS order_nos,
      min(COALESCE(NULLIF(btrim(o.ship_name), ''), cust.name)) AS consignee,
      min(COALESCE(NULLIF(btrim(o.ship_phone), ''), cust.phone_norm)) AS phone,
      min(COALESCE(NULLIF(btrim(o.ship_address), ''), cust.address)) AS address
    FROM shipments AS s
    JOIN couriers AS c ON c.id = s.courier_id
    LEFT JOIN courier_accounts AS a ON a.id = s.courier_account_id
    LEFT JOIN shipment_orders AS so ON so.shipment_id = s.id
    LEFT JOIN orders AS o ON o.id = so.order_id
    LEFT JOIN customers AS cust ON cust.id = o.customer_id
    WHERE s.id = $1::bigint
      AND s.delivery_method = 'courier'
      AND s.cn IS NOT NULL
    GROUP BY s.id, c.name, a.account_no
    `,
    [id],
  );
  return rows[0] ?? null;
}

export async function bookParcel(input: {
  orderIds: string[];
  deliveryMethod: "courier" | "hand_delivered";
  courierId: string | null;
  accountId: string | null;
  cnRaw: string | null;
  cnPending: boolean;
  handNote: string | null;
}): Promise<DispatchResult> {
  try {
    const actor = await actorId();
    await query(
      `
      SELECT book_shipment(
        $1::bigint[],
        $2::delivery_method,
        $3::bigint,
        $4::bigint,
        $5,
        $6,
        $7,
        $8::bigint
      )
      `,
      [
        input.orderIds,
        input.deliveryMethod,
        input.courierId,
        input.accountId,
        input.cnRaw,
        input.cnPending,
        input.handNote,
        actor,
      ],
    );
    return { ok: true };
  } catch (error) {
    if (isUniqueCn(error) && input.courierId && input.cnRaw) {
      return { ok: false, error: await duplicateCnMessage(input.courierId, input.cnRaw) };
    }
    return { ok: false, error: dispatchError(error) };
  }
}

export async function addPendingCn(shipmentId: string, cnRaw: string): Promise<DispatchResult> {
  try {
    const actor = await actorId();
    await query(`SELECT add_shipment_cn($1::bigint, $2, $3::bigint)`, [shipmentId, cnRaw, actor]);
    return { ok: true };
  } catch (error) {
    if (isUniqueCn(error)) {
      const rows = await query<{ courier_id: string }>(
        `SELECT courier_id::text FROM shipments WHERE id = $1::bigint`,
        [shipmentId],
      );
      const courierId = rows[0]?.courier_id;
      if (courierId) return { ok: false, error: await duplicateCnMessage(courierId, cnRaw) };
    }
    return { ok: false, error: dispatchError(error) };
  }
}

export async function courierHasAccounts(courierId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `SELECT id::text FROM courier_accounts
     WHERE canonical_courier_id(courier_id) = canonical_courier_id($1::bigint) AND is_active
     LIMIT 1`,
    [courierId],
  );
  return rows.length > 0;
}

export async function createLoadsheetWithParcels(input: {
  courierId: string;
  accountId: string | null;
  challan: string | null;
  shipmentIds: string[];
}): Promise<DispatchResult> {
  try {
    await withTransaction(async (client) => {
      const actor = await actorIdOn(client);
      const created = await client.query<{ id: string }>(
        `SELECT create_loadsheet($1::bigint, $2::bigint, $3::bigint, NULL, $4)::text AS id`,
        [input.courierId, input.accountId, actor, input.challan],
      );
      const id = created.rows[0]?.id;
      if (!id) throw new Error("Could not save. Check the form and try again.");
      await client.query(`SELECT add_shipments_to_loadsheet($1::bigint, $2::bigint[], $3::bigint)`, [
        id,
        input.shipmentIds,
        actor,
      ]);
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: dispatchError(error) };
  }
}

export async function addParcelsToLoadsheet(
  loadsheetId: string,
  shipmentIds: string[],
): Promise<DispatchResult> {
  try {
    const actor = await actorId();
    await query(`SELECT add_shipments_to_loadsheet($1::bigint, $2::bigint[], $3::bigint)`, [
      loadsheetId,
      shipmentIds,
      actor,
    ]);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: dispatchError(error) };
  }
}

export async function handOverSheet(input: {
  loadsheetId: string;
  handedTo: string;
  pickupAt: string | null;
  negativeOverride: boolean;
  overrideReason: string | null;
}): Promise<DispatchResult> {
  try {
    const actor = actorId("hand_over_dispatch");
    if (input.negativeOverride) actingUserId("approve");
    const overrideBy = input.negativeOverride ? actor : null;
    await query(
      `
      SELECT hand_over_loadsheet(
        $1::bigint,
        $2,
        CASE WHEN $3::text IS NULL THEN NULL ELSE $3::timestamp AT TIME ZONE 'Asia/Karachi' END,
        $4::bigint,
        $5::boolean,
        $6,
        $7::bigint
      )
      `,
      [
        input.loadsheetId,
        input.handedTo,
        input.pickupAt,
        actor,
        input.negativeOverride,
        input.overrideReason,
        overrideBy,
      ],
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, error: dispatchError(error) };
  }
}

export async function handOverByHand(input: {
  shipmentId: string;
  negativeOverride: boolean;
  overrideReason: string | null;
}): Promise<DispatchResult> {
  try {
    const actor = actorId("hand_over_dispatch");
    if (input.negativeOverride) actingUserId("approve");
    const overrideBy = input.negativeOverride ? actor : null;
    await query(
      `SELECT hand_over_hand_delivery($1::bigint, NULL, $2::bigint, $3::boolean, $4, $5::bigint)`,
      [input.shipmentId, actor, input.negativeOverride, input.overrideReason, overrideBy],
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, error: dispatchError(error) };
  }
}
