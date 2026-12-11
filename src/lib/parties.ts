import { ACCOUNTANT_ACTOR_EMAIL, MANAGER_ACTOR_EMAIL, OWNER_ACTOR_EMAIL } from "@/lib/actors";
import { actingUserId } from "@/lib/request-actor";
import { query, withTransaction } from "@/lib/db";
import type { PartyBillType, PartyListFilters } from "@/lib/party-format";
import type { PoolClient } from "pg";

export type PartyListRow = {
  id: string;
  party_code: string;
  name: string;
  contact_name: string | null;
  city: string | null;
  phone_norm: string | null;
  is_buyer: boolean;
  is_supplier: boolean;
  credit_limit: string | null;
  balance: string;
  overdue: string;
  is_active: boolean;
  notes: string | null;
};

export type PartyDetail = PartyListRow & {
  address: string | null;
  payment_terms_days: number | null;
  opening_balance: string;
  opening_date: string | null;
};

export type LedgerRow = {
  entry_kind: string;
  doc_id: string | null;
  ref: string;
  entry_date: string;
  signed_amount: string;
  running_balance: string;
};

export type OpenItemRow = {
  entry_kind: string;
  doc_id: string | null;
  ref: string;
  entry_date: string;
  due_date: string | null;
  amount: string;
  open_amount: string;
  is_overdue: boolean;
  days_past_due: number;
};

export type BillListRow = {
  id: string;
  bill_no: string;
  bill_type: string;
  bill_date: string;
  party_code: string | null;
  party_name: string | null;
  walk_in_name: string | null;
  net_amount: string;
  status: string;
  review_status: string;
  notes: string | null;
};

export type BillLineRow = {
  id: string;
  line_no: number;
  sku_code: string;
  qty: number;
  rate: string;
  line_amount: string;
  below_cost_confirmed: boolean;
  to_location_code: string | null;
};

export type BillPaymentRow = {
  id: string;
  account_code: string | null;
  account_name: string | null;
  amount: string;
  is_offset: boolean;
  offset_note: string | null;
  reference: string | null;
};

export type BillDetail = BillListRow & {
  party_id: string | null;
  discount: string;
  subtotal: string;
  due_date: string | null;
  void_reason: string | null;
  edit_version: number;
  source_key: string | null;
  original_bill_no: string | null;
  lines: BillLineRow[];
  payments: BillPaymentRow[];
};

export type BillAuditRow = {
  action: string;
  reason: string | null;
  changed_at: Date;
  changed_by_name: string | null;
};

export type ImportReviewRow = {
  flagged_bill_id: string;
  flagged_bill_no: string;
  flagged_date: string;
  flagged_amount: string;
  suspected_bill_id: string;
  suspected_bill_no: string;
  suspected_amount: string;
  flagged_lines: number;
  suspected_lines: number;
};

export type DuplicateGroupRow = {
  bill_date: string;
  bill_type: string;
  net_amount: string;
  bills_count: number;
  bill_nos: string[];
};

export type TotalCheckRow = {
  bill_id: string;
  bill_no: string;
  bill_type: string;
  net_amount: string;
  lines_total: string;
  payments_total: string;
};

export type PartyOption = {
  id: string;
  party_code: string;
  name: string;
  is_buyer: boolean;
  is_supplier: boolean;
  credit_limit: string | null;
  balance: string;
};

export type LocationOption = {
  id: string;
  code: string;
  name: string;
};

type LineInput = {
  id: string | null;
  skuCode: string;
  qty: number;
  rate: string;
  belowCostConfirmed: boolean;
  rateConfirmed: boolean;
  toLocationCode: string | null;
};

type PaymentInput = {
  accountCode: string | null;
  amount: string;
  isOffset: boolean;
  offsetNote: string;
  reference: string;
};

export type SaveBillInput = {
  billId: string | null;
  billType: PartyBillType;
  billDate: string;
  partyId: string | null;
  walkInName: string;
  originalBillId: string | null;
  discount: string;
  amount: string | null;
  notes: string;
  lines: LineInput[];
  payments: PaymentInput[];
  negativeOverride: boolean;
  overrideReason: string;
};

function actorId(_client: PoolClient, email: string): string {
  if (email === OWNER_ACTOR_EMAIL) return actingUserId("set_party_opening");
  if (email === MANAGER_ACTOR_EMAIL) return actingUserId("manage_parties");
  if (email === ACCOUNTANT_ACTOR_EMAIL) return actingUserId("edit_parties");
  throw new Error("Sign in is required.");
}

export function listParties(filters: PartyListFilters): Promise<PartyListRow[]> {
  return query<PartyListRow>(
    `
    SELECT p.id::text AS id,
           p.party_code,
           p.name,
           p.contact_name,
           p.city,
           p.phone_norm,
           p.is_buyer,
           p.is_supplier,
           p.credit_limit::text AS credit_limit,
           b.balance::text AS balance,
           coalesce(o.overdue, 0)::text AS overdue,
           p.is_active,
           p.notes
    FROM parties AS p
    JOIN party_balances AS b ON b.party_id = p.id
    LEFT JOIN (
      SELECT party_id, sum(open_amount) AS overdue
      FROM party_open_items
      WHERE is_overdue
      GROUP BY party_id
    ) AS o ON o.party_id = p.id
    WHERE (
        $1::text IS NULL
        OR p.party_code ILIKE '%' || $1 || '%'
        OR p.name ILIKE '%' || $1 || '%'
        OR coalesce(p.city, '') ILIKE '%' || $1 || '%'
        OR coalesce(p.contact_name, '') ILIKE '%' || $1 || '%'
      )
      AND ($2::text IS NULL OR ($2 = 'buyer' AND p.is_buyer) OR ($2 = 'supplier' AND p.is_supplier))
    ORDER BY p.party_code
    `,
    [filters.q, filters.role],
  );
}

export function listPartyOptions(): Promise<PartyOption[]> {
  return query<PartyOption>(`
    SELECT p.id::text AS id,
           p.party_code,
           p.name,
           p.is_buyer,
           p.is_supplier,
           p.credit_limit::text AS credit_limit,
           b.balance::text AS balance
    FROM parties AS p
    JOIN party_balances AS b ON b.party_id = p.id
    WHERE p.is_active
    ORDER BY p.party_code
  `);
}

export function listReturnLocations(): Promise<LocationOption[]> {
  return query<LocationOption>(`
    SELECT id::text AS id, code, name
    FROM stock_locations
    WHERE code IN ('WH', 'DMG')
    ORDER BY code DESC
  `);
}

export async function getParty(id: string): Promise<PartyDetail | null> {
  const rows = await query<PartyDetail>(
    `
    SELECT p.id::text AS id,
           p.party_code,
           p.name,
           p.contact_name,
           p.city,
           p.phone_norm,
           p.address,
           p.is_buyer,
           p.is_supplier,
           p.credit_limit::text AS credit_limit,
           p.payment_terms_days,
           p.opening_balance::text AS opening_balance,
           p.opening_date::text AS opening_date,
           b.balance::text AS balance,
           coalesce(o.overdue, 0)::text AS overdue,
           p.is_active,
           p.notes
    FROM parties AS p
    JOIN party_balances AS b ON b.party_id = p.id
    LEFT JOIN (
      SELECT party_id, sum(open_amount) AS overdue
      FROM party_open_items
      WHERE is_overdue
      GROUP BY party_id
    ) AS o ON o.party_id = p.id
    WHERE p.id = $1
    `,
    [id],
  );
  return rows[0] ?? null;
}

export function listLedger(partyId: string): Promise<LedgerRow[]> {
  return query<LedgerRow>(
    `
    SELECT entry_kind,
           doc_id::text AS doc_id,
           ref,
           entry_date::text AS entry_date,
           signed_amount::text AS signed_amount,
           running_balance::text AS running_balance
    FROM party_ledger
    WHERE party_id = $1
    ORDER BY entry_date, entry_ts, ref
    `,
    [partyId],
  );
}

export function listOpenItems(partyId: string): Promise<OpenItemRow[]> {
  return query<OpenItemRow>(
    `
    SELECT entry_kind,
           doc_id::text AS doc_id,
           ref,
           entry_date::text AS entry_date,
           due_date::text AS due_date,
           amount::text AS amount,
           open_amount::text AS open_amount,
           is_overdue,
           days_past_due
    FROM party_open_items
    WHERE party_id = $1
      AND open_amount > 0
    ORDER BY entry_date, ref
    `,
    [partyId],
  );
}

export function listBills(partyId: string | null): Promise<BillListRow[]> {
  return query<BillListRow>(
    `
    SELECT b.id::text AS id,
           b.bill_no,
           b.bill_type::text AS bill_type,
           b.bill_date::text AS bill_date,
           p.party_code,
           p.name AS party_name,
           b.walk_in_name,
           b.net_amount::text AS net_amount,
           b.status::text AS status,
           b.review_status::text AS review_status,
           b.notes
    FROM party_bills AS b
    LEFT JOIN parties AS p ON p.id = b.party_id
    WHERE ($1::bigint IS NULL OR b.party_id = $1)
    ORDER BY b.bill_date DESC, b.id DESC
    LIMIT 200
    `,
    [partyId],
  );
}

export async function getBill(id: string): Promise<BillDetail | null> {
  const rows = await query<Omit<BillDetail, "lines" | "payments">>(
    `
    SELECT b.id::text AS id,
           b.bill_no,
           b.bill_type::text AS bill_type,
           b.bill_date::text AS bill_date,
           b.party_id::text AS party_id,
           p.party_code,
           p.name AS party_name,
           b.walk_in_name,
           b.subtotal::text AS subtotal,
           b.discount::text AS discount,
           b.net_amount::text AS net_amount,
           b.due_date::text AS due_date,
           b.status::text AS status,
           b.review_status::text AS review_status,
           b.void_reason,
           b.edit_version,
           b.source_key,
           b.notes,
           o.bill_no AS original_bill_no
    FROM party_bills AS b
    LEFT JOIN parties AS p ON p.id = b.party_id
    LEFT JOIN party_bills AS o ON o.id = b.original_bill_id
    WHERE b.id = $1
    `,
    [id],
  );
  const bill = rows[0];
  if (!bill) return null;
  const [lines, payments] = await Promise.all([
    query<BillLineRow>(
      `
      SELECT l.id::text AS id,
             l.line_no,
             s.sku_code,
             l.qty,
             l.rate::text AS rate,
             l.line_amount::text AS line_amount,
             l.below_cost_confirmed,
             loc.code AS to_location_code
      FROM party_bill_lines AS l
      JOIN skus AS s ON s.id = l.sku_id
      LEFT JOIN stock_locations AS loc ON loc.id = l.to_location_id
      WHERE l.bill_id = $1
        AND l.is_active
      ORDER BY l.line_no
      `,
      [id],
    ),
    query<BillPaymentRow>(
      `
      SELECT pay.id::text AS id,
             m.code AS account_code,
             m.name AS account_name,
             pay.amount::text AS amount,
             pay.is_offset,
             pay.offset_note,
             pay.reference
      FROM party_bill_payments AS pay
      LEFT JOIN money_accounts AS m ON m.id = pay.money_account_id
      WHERE pay.bill_id = $1
      ORDER BY pay.id
      `,
      [id],
    ),
  ]);
  return { ...bill, lines, payments };
}

export function listBillAudit(billId: string): Promise<BillAuditRow[]> {
  return query<BillAuditRow>(
    `
    SELECT a.action, a.reason, a.changed_at, u.display_name AS changed_by_name
    FROM audit_log AS a
    LEFT JOIN users AS u ON u.id = a.changed_by
    WHERE a.table_name = 'party_bills'
      AND a.row_id = $1
    ORDER BY a.changed_at, a.id
    `,
    [billId],
  );
}

export function listImportReview(): Promise<ImportReviewRow[]> {
  return query<ImportReviewRow>(`
    SELECT flagged_bill_id::text AS flagged_bill_id,
           flagged_bill_no,
           flagged_date::text AS flagged_date,
           flagged_amount::text AS flagged_amount,
           suspected_bill_id::text AS suspected_bill_id,
           suspected_bill_no,
           suspected_amount::text AS suspected_amount,
           flagged_lines::int AS flagged_lines,
           suspected_lines::int AS suspected_lines
    FROM party_bills_import_review
    ORDER BY flagged_date, flagged_bill_no
  `);
}

export function listPossibleDuplicates(): Promise<DuplicateGroupRow[]> {
  return query<DuplicateGroupRow>(`
    SELECT bill_date::text AS bill_date,
           bill_type::text AS bill_type,
           net_amount::text AS net_amount,
           bills_count::int AS bills_count,
           bill_nos
    FROM party_bills_possible_duplicates
    ORDER BY bill_date
  `);
}

export function listTotalChecks(): Promise<TotalCheckRow[]> {
  return query<TotalCheckRow>(`
    SELECT bill_id::text AS bill_id,
           bill_no,
           bill_type::text AS bill_type,
           net_amount::text AS net_amount,
           lines_total::text AS lines_total,
           payments_total::text AS payments_total
    FROM party_bills_total_check
    ORDER BY bill_no
  `);
}

export function countPartyQueues(): Promise<{ overdue: number; importReview: number; totalMismatch: number }> {
  return query<{ overdue: number; import_review: number; total_mismatch: number }>(`
    SELECT (SELECT count(*)::int FROM party_open_items WHERE is_overdue) AS overdue,
           (SELECT count(*)::int FROM party_bills_import_review) AS import_review,
           (SELECT count(*)::int FROM party_bills_total_check) AS total_mismatch
  `).then((rows) => ({
    overdue: rows[0]?.overdue ?? 0,
    importReview: rows[0]?.import_review ?? 0,
    totalMismatch: rows[0]?.total_mismatch ?? 0,
  }));
}

export type PartyWrite = {
  partyId: string | null;
  partyCode: string;
  name: string;
  contactName: string;
  phone: string;
  city: string;
  address: string;
  isBuyer: boolean;
  isSupplier: boolean;
  creditLimit: string | null;
  paymentTermsDays: number | null;
  openingBalance: string;
  openingDate: string | null;
  notes: string;
  isActive: boolean;
};

export async function saveParty(input: PartyWrite): Promise<string> {
  return withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    const saved = await client.query<{ id: string }>(
      `SELECT save_party(
         $1::bigint, $2, $3, $4, $5, $6, $7, $8, $9,
         $10::numeric, $11::integer, $12::numeric, $13::date, $14, $15, $16::bigint
       )::text AS id`,
      [
        input.partyId,
        input.partyCode,
        input.name,
        input.contactName,
        input.phone,
        input.city,
        input.address,
        input.isBuyer,
        input.isSupplier,
        input.creditLimit,
        input.paymentTermsDays,
        input.openingBalance,
        input.openingDate,
        input.notes,
        input.isActive,
        actor,
      ],
    );
    const id = saved.rows[0]?.id;
    if (!id) throw new Error("The party was not saved.");
    return id;
  });
}

export async function setPartyOpening(partyId: string, balance: string, openingDate: string | null, reason: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    await client.query(`SELECT set_party_opening($1::bigint, $2::numeric, $3::date, $4, $5::bigint)`, [
      partyId,
      balance,
      openingDate,
      reason,
      actor,
    ]);
  });
}

async function resolveLines(client: PoolClient, lines: LineInput[]): Promise<unknown[]> {
  const resolved = [];
  for (const line of lines) {
    const sku = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM skus WHERE upper(sku_code) = upper($1)`,
      [line.skuCode],
    );
    const skuId = sku.rows[0]?.id;
    if (!skuId) throw new Error(`that SKU does not exist (${line.skuCode})`);
    let locationId: string | null = null;
    if (line.toLocationCode) {
      const loc = await client.query<{ id: string }>(`SELECT id::text AS id FROM stock_locations WHERE code = $1`, [
        line.toLocationCode,
      ]);
      locationId = loc.rows[0]?.id ?? null;
      if (!locationId) throw new Error("a return goes to the warehouse or damaged");
    }
    resolved.push({
      id: line.id,
      sku_id: skuId,
      qty: line.qty,
      rate: line.rate,
      below_cost_confirmed: line.belowCostConfirmed,
      rate_confirmed: line.rateConfirmed,
      to_location_id: locationId,
    });
  }
  return resolved;
}

async function resolvePayments(client: PoolClient, payments: PaymentInput[]): Promise<unknown[]> {
  const resolved = [];
  for (const payment of payments) {
    let accountId: string | null = null;
    if (!payment.isOffset) {
      const account = await client.query<{ id: string }>(
        `SELECT id::text AS id FROM money_accounts WHERE code = $1 AND is_active`,
        [payment.accountCode],
      );
      accountId = account.rows[0]?.id ?? null;
      if (!accountId) throw new Error("pick an active money account");
    }
    resolved.push({
      money_account_id: accountId,
      amount: payment.amount,
      is_offset: payment.isOffset,
      offset_note: payment.offsetNote || null,
      reference: payment.reference || null,
    });
  }
  return resolved;
}

export async function savePartyBill(input: SaveBillInput): Promise<string> {
  return withTransaction(async (client) => {
    const actor = input.billId ? actingUserId("manage_parties") : actingUserId("edit_parties");
    if (input.negativeOverride) actingUserId("approve");
    const lines = await resolveLines(client, input.lines);
    const payments = await resolvePayments(client, input.payments);
    const saved = await client.query<{ id: string }>(
      `SELECT save_party_bill(
         $1::bigint, $2::party_bill_type, $3::date, $4::bigint, $5, $6::bigint,
         $7::numeric, $8::numeric, $9, $10::jsonb, $11::jsonb, $12::bigint,
         NULL, NULL, true, 'none', NULL, NULL, $13, $14
       )::text AS id`,
      [
        input.billId,
        input.billType,
        input.billDate,
        input.partyId,
        input.walkInName || null,
        input.originalBillId,
        input.discount,
        input.amount,
        input.notes || null,
        JSON.stringify(lines),
        JSON.stringify(payments),
        actor,
        input.negativeOverride,
        input.overrideReason || null,
      ],
    );
    const id = saved.rows[0]?.id;
    if (!id) throw new Error("The bill was not saved.");
    return id;
  });
}

export async function voidPartyBill(billId: string, reason: string, negativeOverride: boolean, overrideReason: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, MANAGER_ACTOR_EMAIL);
    await client.query(`SELECT void_party_bill($1::bigint, $2, $3::bigint, $4, $5)`, [
      billId,
      reason,
      actor,
      negativeOverride,
      overrideReason || null,
    ]);
  });
}

export async function confirmDistinctBill(billId: string, note: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, MANAGER_ACTOR_EMAIL);
    await client.query(`SELECT confirm_party_bill_distinct($1::bigint, $2, $3::bigint)`, [billId, note || null, actor]);
  });
}

export async function findBillIdByNo(billNo: string): Promise<string | null> {
  const rows = await query<{ id: string }>(`SELECT id::text AS id FROM party_bills WHERE bill_no = $1`, [billNo]);
  return rows[0]?.id ?? null;
}
