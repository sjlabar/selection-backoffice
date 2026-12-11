import {
  ACCOUNTANT_ACTOR_EMAIL,
  MANAGER_ACTOR_EMAIL,
  OWNER_ACTOR_EMAIL,
} from "@/lib/actors";
import { query, withTransaction } from "@/lib/db";
import type { LotListFilters, ProductionAction, ProductionDocKind } from "@/lib/production-format";
import { actingUserId } from "@/lib/request-actor";
import type { PoolClient } from "pg";

function actorId(_client: PoolClient, email: string): string {
  if (email === OWNER_ACTOR_EMAIL) return actingUserId("approve");
  if (email === MANAGER_ACTOR_EMAIL) return actingUserId("manage_production");
  if (email === ACCOUNTANT_ACTOR_EMAIL) return actingUserId("edit_production");
  throw new Error("Sign in is required.");
}

async function packActor(client: PoolClient, override = false): Promise<string> {
  await client.query("SELECT set_config('selection.pack_write', '1', true)");
  if (override) actingUserId("approve");
  return actingUserId("pack_production");
}

export type LotOption = {
  id: string;
  lot_no: string;
  design_name: string;
  status: string;
};

export type LotListRow = {
  id: string;
  lot_no: string;
  design_name: string;
  status: string;
  expected_pcs: number | null;
  meters: string;
  current_stage: string | null;
  stage_status: string | null;
  at_party: string | null;
  at_location: string | null;
  days_at_stage: number | null;
  wastage_pct: string | null;
  lines_awaiting_approval: number;
  notes: string | null;
};

export type StageRow = {
  id: string;
  stage: string;
  batch_no: number;
  status: string;
  vendor_name: string | null;
  location_name: string | null;
  unit_in: string;
  qty_sent: string | null;
  sent_date: string | null;
  unit_out: string;
  qty_received: string | null;
  received_date: string | null;
  notes: string | null;
};

export type FabricIssueRow = {
  id: string;
  purchase_no: string;
  fabric_type: string;
  meters_issued: string;
  issued_date: string | null;
};

export type ChargeRow = {
  id: string;
  cost_type: string;
  vendor_name: string;
  charge_date: string;
  amount: string;
  status: string;
  invoice_ref: string | null;
  description: string | null;
};

export type SupplierPaymentRow = {
  id: string;
  party_name: string;
  payment_date: string;
  amount: string;
  account_name: string;
  status: string;
  lot_no: string | null;
  notes: string | null;
};

export type BatchHeader = {
  id: string;
  batch_no: number;
  packed_date: string;
  status: string;
  is_history_import: boolean;
  stage_status: string;
  notes: string | null;
  pieces: number;
};

export type LotDetail = {
  id: string;
  lot_no: string;
  design_name: string;
  fabric_type: string | null;
  expected_pcs: number | null;
  status: string;
  notes: string | null;
  product_code: string | null;
  wastage_pcs: string | null;
  wastage_pct: string | null;
  stages: StageRow[];
  issues: FabricIssueRow[];
  charges: ChargeRow[];
  payments: SupplierPaymentRow[];
  batches: BatchHeader[];
};

export type FabricPurchaseRow = {
  id: string;
  purchase_no: string;
  purchase_date: string;
  supplier_name: string;
  fabric_type: string;
  design_colour: string | null;
  qty_meters: string;
  rate_per_meter: string;
  total_cost: string;
  meters_left: string | null;
  status: string;
  notes: string | null;
};

export type PayableRow = {
  party_id: string;
  party_code: string;
  name: string;
  we_owe: string;
};

export type PartyOption = { id: string; party_code: string; name: string };
export type LocationOption = { id: string; code: string; name: string };
export type SkuOption = { id: string; sku_code: string };
export type FabricOption = {
  id: string;
  purchase_no: string;
  fabric_type: string;
  meters_left: string;
};

export type PackingLineRow = {
  id: string;
  sku_code: string;
  qty_packed: number;
  cost_status: string;
  unit_cost?: string | null;
};

export type PackingBatch = BatchHeader & { lines: PackingLineRow[] };

export function listLotOptions(): Promise<LotOption[]> {
  return query<LotOption>(`
    SELECT id::text AS id, lot_no, design_name, status::text AS status
    FROM production_lots
    ORDER BY lot_no
  `);
}

export function listLots(filters: LotListFilters): Promise<LotListRow[]> {
  return query<LotListRow>(
    `
    SELECT l.id::text AS id,
           l.lot_no,
           l.design_name,
           l.status::text AS status,
           l.expected_pcs,
           coalesce(fb.meters, 0)::text AS meters,
           pos.stage AS current_stage,
           pos.stage_status,
           pos.at_party,
           pos.at_location,
           pos.days_at_stage,
           w.wastage_pct::text AS wastage_pct,
           coalesce(waiting.lines, 0)::int AS lines_awaiting_approval,
           l.notes
    FROM production_lots AS l
    LEFT JOIN (
      SELECT lot_id, sum(meters_issued) AS meters
      FROM lot_fabric_issues
      GROUP BY lot_id
    ) AS fb ON fb.lot_id = l.id
    LEFT JOIN LATERAL (
      SELECT s.stage::text AS stage,
             s.status::text AS stage_status,
             v.name AS at_party,
             loc.name AS at_location,
             CASE
               WHEN s.status = 'in_progress' THEN (current_date - s.sent_date)
             END AS days_at_stage
      FROM lot_stages AS s
      LEFT JOIN parties AS v ON v.id = s.vendor_party_id
      LEFT JOIN stock_locations AS loc ON loc.id = s.location_id
      WHERE s.lot_id = l.id
      ORDER BY (s.status = 'in_progress') DESC, s.sent_date DESC NULLS LAST, s.id DESC
      LIMIT 1
    ) AS pos ON true
    LEFT JOIN lot_wastage AS w ON w.lot_id = l.id
    LEFT JOIN (
      SELECT b.lot_id, count(*)::int AS lines
      FROM lot_packing_lines AS pl
      JOIN lot_packing_batches AS b ON b.id = pl.batch_id
      WHERE b.status = 'stocked'
        AND pl.unit_cost IS NOT NULL
        AND pl.cost_status NOT IN ('approved', 'voided')
      GROUP BY b.lot_id
    ) AS waiting ON waiting.lot_id = l.id
    WHERE ($1::boolean IS NOT TRUE OR l.id IN (SELECT lot_id FROM lot_stages_late))
      AND ($2::boolean IS NOT TRUE OR coalesce(waiting.lines, 0) > 0)
      AND (
        $3::boolean IS NOT TRUE
        OR w.wastage_pct > (SELECT value::numeric FROM app_settings WHERE key = 'lot_wastage_high_pct')
      )
      AND (
        $4::text IS NULL
        OR l.lot_no ILIKE '%' || $4 || '%'
        OR l.design_name ILIKE '%' || $4 || '%'
      )
    ORDER BY l.lot_no
    `,
    [filters.late, filters.cost, filters.wastage, filters.q],
  );
}

export async function getLot(id: string): Promise<LotDetail | null> {
  const rows = await query<Omit<LotDetail, "stages" | "issues" | "charges" | "payments" | "batches">>(
    `
    SELECT l.id::text AS id,
           l.lot_no,
           l.design_name,
           l.fabric_type,
           l.expected_pcs,
           l.status::text AS status,
           l.notes,
           p.product_code,
           w.wastage_pcs::text AS wastage_pcs,
           w.wastage_pct::text AS wastage_pct
    FROM production_lots AS l
    LEFT JOIN products AS p ON p.id = l.product_id
    LEFT JOIN lot_wastage AS w ON w.lot_id = l.id
    WHERE l.id = $1
    `,
    [id],
  );
  const lot = rows[0];
  if (!lot) return null;
  const [stages, issues, charges, payments, batches] = await Promise.all([
    query<StageRow>(
      `
      SELECT s.id::text AS id,
             s.stage::text AS stage,
             s.batch_no,
             s.status::text AS status,
             v.name AS vendor_name,
             loc.name AS location_name,
             s.unit_in::text AS unit_in,
             s.qty_sent::text AS qty_sent,
             s.sent_date::text AS sent_date,
             s.unit_out::text AS unit_out,
             s.qty_received::text AS qty_received,
             s.received_date::text AS received_date,
             s.notes
      FROM lot_stages AS s
      LEFT JOIN parties AS v ON v.id = s.vendor_party_id
      LEFT JOIN stock_locations AS loc ON loc.id = s.location_id
      WHERE s.lot_id = $1
      ORDER BY s.batch_no, s.id
      `,
      [id],
    ),
    query<FabricIssueRow>(
      `
      SELECT i.id::text AS id,
             fp.purchase_no,
             fp.fabric_type,
             i.meters_issued::text AS meters_issued,
             i.issued_date::text AS issued_date
      FROM lot_fabric_issues AS i
      JOIN fabric_purchases AS fp ON fp.id = i.fabric_purchase_id
      WHERE i.lot_id = $1
      ORDER BY i.id
      `,
      [id],
    ),
    query<ChargeRow>(
      `
      SELECT c.id::text AS id,
             c.cost_type::text AS cost_type,
             v.name AS vendor_name,
             c.charge_date::text AS charge_date,
             c.amount::text AS amount,
             c.status::text AS status,
             c.invoice_ref,
             c.description
      FROM lot_charges AS c
      JOIN parties AS v ON v.id = c.vendor_party_id
      WHERE c.lot_id = $1
      ORDER BY c.charge_date, c.id
      `,
      [id],
    ),
    query<SupplierPaymentRow>(
      `
      SELECT sp.id::text AS id,
             p.name AS party_name,
             sp.payment_date::text AS payment_date,
             sp.amount::text AS amount,
             m.name AS account_name,
             sp.status::text AS status,
             l.lot_no,
             sp.notes
      FROM supplier_payments AS sp
      JOIN parties AS p ON p.id = sp.party_id
      JOIN money_accounts AS m ON m.id = sp.paid_from_account_id
      LEFT JOIN production_lots AS l ON l.id = sp.lot_id
      WHERE sp.lot_id = $1
      ORDER BY sp.payment_date, sp.id
      `,
      [id],
    ),
    query<BatchHeader>(
      `
      SELECT b.id::text AS id,
             b.batch_no,
             b.packed_date::text AS packed_date,
             b.status::text AS status,
             b.is_history_import,
             s.status::text AS stage_status,
             b.notes,
             coalesce(sum(pl.qty_packed), 0)::int AS pieces
      FROM lot_packing_batches AS b
      JOIN lot_stages AS s ON s.id = b.packing_stage_id
      LEFT JOIN lot_packing_lines AS pl ON pl.batch_id = b.id
      WHERE b.lot_id = $1
      GROUP BY b.id, s.status
      ORDER BY b.batch_no
      `,
      [id],
    ),
  ]);
  return { ...lot, stages, issues, charges, payments, batches };
}

export function listFabricPurchases(): Promise<FabricPurchaseRow[]> {
  return query<FabricPurchaseRow>(`
    SELECT fp.id::text AS id,
           fp.purchase_no,
           fp.purchase_date::text AS purchase_date,
           p.name AS supplier_name,
           fp.fabric_type,
           fp.design_colour,
           fp.qty_meters::text AS qty_meters,
           fp.rate_per_meter::text AS rate_per_meter,
           fp.total_cost::text AS total_cost,
           bal.meters_left::text AS meters_left,
           fp.status::text AS status,
           fp.notes
    FROM fabric_purchases AS fp
    JOIN parties AS p ON p.id = fp.supplier_party_id
    LEFT JOIN fabric_purchase_balance AS bal ON bal.fabric_purchase_id = fp.id
    ORDER BY fp.purchase_date DESC, fp.id DESC
  `);
}

export function listFabricOptions(): Promise<FabricOption[]> {
  return query<FabricOption>(`
    SELECT fp.id::text AS id,
           fp.purchase_no,
           fp.fabric_type,
           bal.meters_left::text AS meters_left
    FROM fabric_purchases AS fp
    JOIN fabric_purchase_balance AS bal ON bal.fabric_purchase_id = fp.id
    WHERE fp.status = 'approved'
      AND bal.meters_left > 0
    ORDER BY fp.purchase_no
  `);
}

export function listSuppliers(): Promise<PartyOption[]> {
  return query<PartyOption>(`
    SELECT id::text AS id, party_code, name
    FROM parties
    WHERE is_supplier AND is_active
    ORDER BY name
  `);
}

export function listStageLocations(): Promise<LocationOption[]> {
  return query<LocationOption>(`
    SELECT id::text AS id, code, name
    FROM stock_locations
    WHERE is_active AND NOT is_sellable
    ORDER BY code
  `);
}

export function listActiveSkus(): Promise<SkuOption[]> {
  return query<SkuOption>(`
    SELECT id::text AS id, sku_code
    FROM skus
    WHERE status = 'active'
    ORDER BY sku_code
  `);
}

export function listPayables(): Promise<PayableRow[]> {
  return query<PayableRow>(`
    SELECT party_id::text AS party_id, party_code, name, we_owe::text AS we_owe
    FROM supplier_payables
    ORDER BY we_owe DESC, name
  `);
}

export function listSupplierPayments(): Promise<SupplierPaymentRow[]> {
  return query<SupplierPaymentRow>(`
    SELECT sp.id::text AS id,
           p.name AS party_name,
           sp.payment_date::text AS payment_date,
           sp.amount::text AS amount,
           m.name AS account_name,
           sp.status::text AS status,
           l.lot_no,
           sp.notes
    FROM supplier_payments AS sp
    JOIN parties AS p ON p.id = sp.party_id
    JOIN money_accounts AS m ON m.id = sp.paid_from_account_id
    LEFT JOIN production_lots AS l ON l.id = sp.lot_id
    ORDER BY sp.payment_date DESC, sp.id DESC
    LIMIT 100
  `);
}

export async function listPackingBatches(lotId: string, includeCost = false): Promise<PackingBatch[]> {
  const headers = await query<BatchHeader>(
    `
    SELECT b.id::text AS id,
           b.batch_no,
           b.packed_date::text AS packed_date,
           b.status::text AS status,
           b.is_history_import,
           s.status::text AS stage_status,
           b.notes,
           coalesce((SELECT sum(qty_packed) FROM lot_packing_lines WHERE batch_id = b.id), 0)::int AS pieces
    FROM lot_packing_batches AS b
    JOIN lot_stages AS s ON s.id = b.packing_stage_id
    WHERE b.lot_id = $1
    ORDER BY b.batch_no
    `,
    [lotId],
  );
  const lines = await query<PackingLineRow & { batch_id: string }>(
    `
    SELECT pl.batch_id::text AS batch_id,
           pl.id::text AS id,
           s.sku_code,
           pl.qty_packed,
           pl.cost_status::text AS cost_status,
           CASE WHEN $2::boolean THEN pl.unit_cost::text ELSE NULL END AS unit_cost
    FROM lot_packing_lines AS pl
    JOIN skus AS s ON s.id = pl.sku_id
    JOIN lot_packing_batches AS b ON b.id = pl.batch_id
    WHERE b.lot_id = $1
    ORDER BY s.sku_code
    `,
    [lotId, includeCost],
  );
  return headers.map((header) => ({
    ...header,
    lines: lines
      .filter((line) => line.batch_id === header.id)
      .map((line) => {
        const row = {
          id: line.id,
          sku_code: line.sku_code,
          qty_packed: line.qty_packed,
          cost_status: line.cost_status,
          ...(includeCost ? { unit_cost: line.unit_cost } : {}),
        };
        return row;
      }),
  }));
}

export async function saveFabricPurchase(input: {
  purchaseDate: string;
  supplierId: string;
  fabricType: string;
  designColour: string;
  qtyMeters: string;
  ratePerMeter: string;
  invoiceRef: string;
  notes: string;
  submit: boolean;
}): Promise<string> {
  return withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    const result = await client.query<{ id: string }>(
      `SELECT save_fabric_purchase(
         NULL, $1::date, $2::bigint, $3, $4, $5::numeric, $6::numeric, $7, $8, $9, $10::bigint
       )::text AS id`,
      [
        input.purchaseDate,
        input.supplierId,
        input.fabricType,
        input.designColour || null,
        input.qtyMeters,
        input.ratePerMeter,
        input.invoiceRef || null,
        input.notes || null,
        input.submit,
        actor,
      ],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("The fabric purchase was not saved.");
    return id;
  });
}

export async function saveLot(input: {
  id: string | null;
  designName: string;
  fabricType: string;
  expectedPcs: number | null;
  notes: string;
}): Promise<string> {
  return withTransaction(async (client) => {
    const actor = await actorId(client, MANAGER_ACTOR_EMAIL);
    const result = await client.query<{ id: string }>(
      `SELECT save_production_lot(
         $1::bigint, $2, NULL, $3, $4::integer, $5, $6::bigint
       )::text AS id`,
      [input.id, input.designName, input.fabricType || null, input.expectedPcs, input.notes || null, actor],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("The lot was not saved.");
    return id;
  });
}

export async function setLotStatus(id: string, status: "closed" | "cancelled", reason: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, MANAGER_ACTOR_EMAIL);
    await client.query(`SELECT set_production_lot_status($1::bigint, $2::lot_status, $3, $4::bigint)`, [
      id,
      status,
      reason || null,
      actor,
    ]);
  });
}

export async function issueFabric(input: {
  lotId: string;
  purchaseId: string;
  meters: string;
  issuedDate: string;
}): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, MANAGER_ACTOR_EMAIL);
    await client.query(
      `SELECT issue_lot_fabric($1::bigint, $2::bigint, $3::numeric, $4::date, $5::bigint)`,
      [input.lotId, input.purchaseId, input.meters, input.issuedDate || null, actor],
    );
  });
}

export async function saveStage(input: {
  lotId: string;
  stage: string;
  batchNo: number;
  vendorId: string | null;
  locationId: string | null;
  unitIn: string;
  qtySent: string | null;
  sentDate: string | null;
  unitOut: string;
  qtyReceived: string | null;
  receivedDate: string | null;
  markDone: boolean;
  notes: string;
}): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, MANAGER_ACTOR_EMAIL);
    await client.query(
      `SELECT save_lot_stage(
         $1::bigint, $2::lot_stage, $3::smallint, $4::bigint, $5::bigint,
         $6::lot_qty_unit, $7::numeric, $8::date, $9::lot_qty_unit, $10::numeric, $11::date,
         $12, $13, $14::bigint
       )`,
      [
        input.lotId,
        input.stage,
        input.batchNo,
        input.vendorId,
        input.locationId,
        input.unitIn,
        input.qtySent,
        input.sentDate,
        input.unitOut,
        input.qtyReceived,
        input.receivedDate,
        input.markDone,
        input.notes || null,
        actor,
      ],
    );
  });
}

export async function saveCharge(input: {
  lotId: string;
  stageId: string | null;
  costType: string;
  vendorId: string;
  chargeDate: string;
  amount: string;
  invoiceRef: string;
  description: string;
  submit: boolean;
}): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    await client.query(
      `SELECT save_lot_charge(
         NULL, $1::bigint, $2::bigint, $3::lot_cost_type, $4::bigint, $5::date,
         NULL, NULL, $6::numeric, $7, $8, $9, $10::bigint
       )`,
      [
        input.lotId,
        input.stageId,
        input.costType,
        input.vendorId,
        input.chargeDate,
        input.amount,
        input.invoiceRef || null,
        input.description || null,
        input.submit,
        actor,
      ],
    );
  });
}

export async function saveSupplierPayment(input: {
  partyId: string;
  paymentDate: string;
  amount: string;
  accountId: string;
  reference: string;
  lotId: string | null;
  notes: string;
  submit: boolean;
}): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    await client.query(
      `SELECT save_supplier_payment(
         NULL, $1::bigint, $2::date, $3::numeric, $4::bigint, $5, $6::bigint, $7, $8, $9::bigint
       )`,
      [
        input.partyId,
        input.paymentDate,
        input.amount,
        input.accountId,
        input.reference || null,
        input.lotId,
        input.notes || null,
        input.submit,
        actor,
      ],
    );
  });
}

export async function decideDocument(
  kind: ProductionDocKind,
  id: string,
  action: ProductionAction,
  reason: string,
): Promise<void> {
  await withTransaction(async (client) => {
    const email = action === "submit" ? ACCOUNTANT_ACTOR_EMAIL : OWNER_ACTOR_EMAIL;
    const actor = await actorId(client, email);
    await client.query(`SELECT production_decide($1, $2::bigint, $3, $4, $5::bigint)`, [
      kind,
      id,
      action,
      reason || null,
      actor,
    ]);
  });
}

export async function savePackingBatch(input: {
  lotId: string;
  batchNo: number;
  packedDate: string;
  history: boolean;
  notes: string;
}): Promise<string> {
  return withTransaction(async (client) => {
    const actor = await packActor(client);
    const result = await client.query<{ id: string }>(
      `SELECT save_packing_batch(NULL, $1::bigint, $2::smallint, $3::date, $4, $5, $6::bigint)::text AS id`,
      [input.lotId, input.batchNo, input.packedDate, input.history, input.notes || null, actor],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("The packing batch was not saved.");
    return id;
  });
}

export async function addPackingLine(batchId: string, skuId: string, qty: number): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await packActor(client);
    await client.query(`SELECT add_packing_line($1::bigint, $2::bigint, $3, $4::bigint)`, [
      batchId,
      skuId,
      qty,
      actor,
    ]);
  });
}

export async function removePackingLine(lineId: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await packActor(client);
    await client.query(`SELECT remove_packing_line($1::bigint, $2::bigint)`, [lineId, actor]);
  });
}

export async function completePacking(batchId: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await packActor(client);
    await client.query(`SELECT complete_packing_stage($1::bigint, $2::bigint)`, [batchId, actor]);
  });
}

export async function stockPacking(batchId: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await packActor(client);
    await client.query(`SELECT stock_packing_batch($1::bigint, $2::bigint)`, [batchId, actor]);
  });
}

export async function voidPacking(batchId: string, reason: string, override: boolean, overrideReason: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await packActor(client, override);
    await client.query(`SELECT void_packing_batch($1::bigint, $2, $3, $4, $5::bigint)`, [
      batchId,
      reason,
      override,
      overrideReason || null,
      actor,
    ]);
  });
}

export async function setPackingCost(lineId: string, unitCost: string, submit: boolean): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    await client.query(`SELECT set_packing_line_cost($1::bigint, $2::numeric, $3, $4::bigint)`, [
      lineId,
      unitCost,
      submit,
      actor,
    ]);
  });
}

export async function approvePackingCost(lineId: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    await client.query(`SELECT approve_packing_line_cost($1::bigint, $2::bigint)`, [lineId, actor]);
  });
}
