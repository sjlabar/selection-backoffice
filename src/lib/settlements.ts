import "server-only";
import { ACCOUNTANT_ACTOR_EMAIL } from "@/lib/actors";
import { query, withTransaction } from "@/lib/db";
import { chargeTotal } from "@/lib/settlement-format";
import { lineNet, toPaisa, type Amounts } from "@/lib/settlement-sheet";

export type CourierTotal = {
  courier: string;
  statements: number;
  net: string;
  cod: string;
  pending_parcels: number;
  pending_cod: string;
  late_parcels: number;
};

export type StatementListRow = {
  id: string;
  statement_ref: string;
  statement_date: string | null;
  status: string;
  net_payable: string;
  gross_cod: string;
  courier: string;
  account_no: string;
  account_name: string | null;
  line_count: number;
  unmatched: number;
  notes: string | null;
  bank_matched_at: Date | null;
};

export type StatementDetail = {
  id: string;
  statement_ref: string;
  statement_date: string | null;
  period_from: string | null;
  period_to: string | null;
  status: string;
  courier: string;
  account_no: string;
  account_name: string | null;
  account_type: string;
  gross_cod: string;
  total_charges: string;
  total_taxes: string;
  total_adjustments: string;
  net_payable: string;
  computed_net: string;
  expected_bank: string;
  bank_received: string;
  bank_difference: string;
  bank_check: string;
  notes: string | null;
  received_confirmed_at: Date | null;
  bank_matched_at: Date | null;
};

export type StatementLineRow = {
  id: string;
  line_no: number | null;
  cn_norm: string;
  order_ref_raw: string | null;
  line_type: string;
  match_status: string;
  cod_collected: string;
  expected_cod: string | null;
  charges: string;
  net: string;
  is_void: boolean;
  order_nos: string[];
  cod_mismatch: boolean;
};

export type AdjustmentRow = {
  component: string;
  amount: string;
  note: string | null;
};

export type BankLinkRow = {
  received_date: string;
  bank_name: string | null;
  money_account_name: string | null;
  amount: string;
  bank_reference: string | null;
  status: string;
  amount_applied: string;
};

export type PendingParcel = {
  shipment_id: string;
  cn: string | null;
  courier: string | null;
  delivered_at: Date | null;
  order_date: string | null;
  aging_from_order_date: boolean;
  days_waiting: number | null;
  is_late: boolean | null;
  cod_amount: string;
  order_nos: string[];
  bucket: string;
};

export type QueueRow = {
  id: string;
  cn_norm: string;
  courier: string;
  statement_ref: string;
  order_ref_raw: string | null;
  reason: string;
  cod_collected: string;
};

export type CodMismatchRow = {
  settlement_line_id: string;
  statement_ref: string;
  courier: string;
  cn_norm: string;
  expected_cod: string;
  cod_collected: string;
  cod_difference: string;
};

export type PaidNotDeliveredRow = {
  settlement_line_id: string;
  statement_ref: string;
  courier: string;
  cn_norm: string;
  cod_collected: string;
  shipment_status: string;
};

export type BankFlagRow = {
  settlement_id: string;
  statement_ref: string;
  net_payable: string;
  expected_bank_amount: string;
  bank_received: string;
  bank_difference: string;
};

export type RemittedOpenRow = {
  order_id: string;
  order_no: string;
  statement_ref: string | null;
  payment_display: string;
};

export type DuplicateReviewRow = {
  id: string;
  source_key: string;
  issue_code: string;
  detail: string | null;
};

export async function listCourierTotals(): Promise<CourierTotal[]> {
  const totals = await query<{
    courier: string;
    statements: number;
    net: string;
    cod: string;
  }>(`
    SELECT c.name AS courier,
           count(st.id)::int AS statements,
           coalesce(sum(st.net_payable), 0)::text AS net,
           coalesce(sum(st.gross_cod_collected), 0)::text AS cod
    FROM couriers AS c
    LEFT JOIN courier_settlements AS st
      ON st.courier_id = c.id AND st.status <> 'voided'
    GROUP BY c.id
    ORDER BY c.name
  `);
  const pending = await query<{ courier: string; parcels: number; cod: string; late: number }>(`
    SELECT coalesce(courier, 'No courier') AS courier,
           count(*)::int AS parcels,
           coalesce(sum(cod_amount), 0)::text AS cod,
           count(*) FILTER (WHERE is_late)::int AS late
    FROM settlements_delivered_not_paid
    GROUP BY 1
  `);
  const byCourier = new Map(pending.map((row) => [row.courier, row]));
  return totals.map((row) => {
    const extra = byCourier.get(row.courier);
    return {
      ...row,
      pending_parcels: extra?.parcels ?? 0,
      pending_cod: extra?.cod ?? "0.00",
      late_parcels: extra?.late ?? 0,
    };
  });
}

export function listStatements(): Promise<StatementListRow[]> {
  return query<StatementListRow>(`
    SELECT st.id::text AS id,
           st.statement_ref,
           st.statement_date::text AS statement_date,
           st.status::text AS status,
           st.net_payable::text AS net_payable,
           st.gross_cod_collected::text AS gross_cod,
           c.name AS courier,
           a.account_no,
           a.account_name,
           (
             SELECT count(*)::int
             FROM settlement_lines AS l
             WHERE l.settlement_id = st.id AND NOT l.is_void
           ) AS line_count,
           (
             SELECT count(*)::int
             FROM settlement_lines AS l
             WHERE l.settlement_id = st.id AND NOT l.is_void AND l.match_status <> 'matched'
           ) AS unmatched,
           st.notes,
           st.bank_matched_at
    FROM courier_settlements AS st
    JOIN couriers AS c ON c.id = st.courier_id
    JOIN courier_accounts AS a ON a.id = st.courier_account_id
    WHERE st.status <> 'voided'
    ORDER BY st.statement_date DESC NULLS LAST, st.id DESC
  `);
}

export async function getStatement(id: string): Promise<StatementDetail | null> {
  const rows = await query<StatementDetail>(`
    SELECT st.id::text AS id,
           st.statement_ref,
           st.statement_date::text AS statement_date,
           st.period_from::text AS period_from,
           st.period_to::text AS period_to,
           st.status::text AS status,
           c.name AS courier,
           a.account_no,
           a.account_name,
           a.account_type::text AS account_type,
           st.gross_cod_collected::text AS gross_cod,
           st.total_charges::text AS total_charges,
           st.total_taxes::text AS total_taxes,
           st.total_adjustments::text AS total_adjustments,
           st.net_payable::text AS net_payable,
           b.computed_net::text AS computed_net,
           d.expected_bank_amount::text AS expected_bank,
           d.bank_received::text AS bank_received,
           d.bank_difference::text AS bank_difference,
           d.bank_check,
           st.notes,
           st.received_confirmed_at,
           st.bank_matched_at
    FROM courier_settlements AS st
    JOIN couriers AS c ON c.id = st.courier_id
    JOIN courier_accounts AS a ON a.id = st.courier_account_id
    JOIN settlement_statement_balance AS b ON b.settlement_id = st.id
    JOIN settlement_bank_difference AS d ON d.settlement_id = st.id
    WHERE st.id = $1
  `, [id]);
  return rows[0] ?? null;
}

export async function listStatementLines(id: string): Promise<StatementLineRow[]> {
  const rows = await query<{
    id: string;
    line_no: number | null;
    cn_norm: string;
    order_ref_raw: string | null;
    line_type: string;
    match_status: string;
    cod_collected: string;
    expected_cod: string | null;
    delivery_charge: string;
    fuel_surcharge: string;
    gst: string;
    wht_income_tax: string;
    wht_sales_tax: string;
    cod_fee: string;
    return_charge: string;
    other_adjustment: string;
    net_amount: string | null;
    is_void: boolean;
    order_nos: string[] | null;
  }>(`
    SELECT l.id::text AS id,
           l.line_no,
           l.cn_norm,
           l.order_ref_raw,
           l.line_type::text AS line_type,
           l.match_status::text AS match_status,
           l.cod_collected::text AS cod_collected,
           l.expected_cod::text AS expected_cod,
           l.delivery_charge::text AS delivery_charge,
           l.fuel_surcharge::text AS fuel_surcharge,
           l.gst::text AS gst,
           l.wht_income_tax::text AS wht_income_tax,
           l.wht_sales_tax::text AS wht_sales_tax,
           l.cod_fee::text AS cod_fee,
           l.return_charge::text AS return_charge,
           l.other_adjustment::text AS other_adjustment,
           l.net_amount::text AS net_amount,
           l.is_void,
           array_remove(array_agg(DISTINCT o.order_no), NULL) AS order_nos
    FROM settlement_lines AS l
    LEFT JOIN shipment_orders AS so ON so.shipment_id = l.shipment_id AND so.is_active
    LEFT JOIN orders AS o ON o.id = so.order_id AND o.deleted_at IS NULL
    WHERE l.settlement_id = $1
    GROUP BY l.id
    ORDER BY l.is_void, l.line_no NULLS LAST, l.id
  `, [id]);
  return rows.map((row) => {
    const amounts: Amounts = {
      cod: row.cod_collected,
      delivery: row.delivery_charge,
      fuel: row.fuel_surcharge,
      gst: row.gst,
      whtIncome: row.wht_income_tax,
      whtSales: row.wht_sales_tax,
      codFee: row.cod_fee,
      returnCharge: row.return_charge,
      other: row.other_adjustment,
      net: row.net_amount,
    };
    const mismatch =
      row.line_type === "cod_payment" &&
      !row.is_void &&
      row.expected_cod !== null &&
      Math.abs(toPaisa(row.cod_collected) - toPaisa(row.expected_cod)) > 100;
    return {
      id: row.id,
      line_no: row.line_no,
      cn_norm: row.cn_norm,
      order_ref_raw: row.order_ref_raw,
      line_type: row.line_type,
      match_status: row.match_status,
      cod_collected: row.cod_collected,
      expected_cod: row.expected_cod,
      charges: chargeTotal(amounts),
      net: row.net_amount ?? lineNet(amounts),
      is_void: row.is_void,
      order_nos: row.order_nos ?? [],
      cod_mismatch: mismatch,
    };
  });
}

export function listAdjustments(id: string): Promise<AdjustmentRow[]> {
  return query<AdjustmentRow>(`
    SELECT component::text AS component, amount::text AS amount, note
    FROM settlement_adjustments
    WHERE settlement_id = $1
    ORDER BY id
  `, [id]);
}

export function listBankLinks(id: string): Promise<BankLinkRow[]> {
  return query<BankLinkRow>(`
    SELECT br.received_date::text AS received_date,
           br.bank_name,
           m.name AS money_account_name,
           br.amount::text AS amount,
           br.bank_reference,
           br.status::text AS status,
           bl.amount_applied::text AS amount_applied
    FROM settlement_bank_links AS bl
    JOIN bank_receipts AS br ON br.id = bl.bank_receipt_id
    LEFT JOIN money_accounts AS m ON m.id = br.money_account_id
    WHERE bl.settlement_id = $1
    ORDER BY br.received_date, bl.id
  `, [id]);
}

export function listPendingParcels(): Promise<PendingParcel[]> {
  return query<PendingParcel>(`
    SELECT shipment_id::text AS shipment_id,
           cn,
           courier,
           delivered_at,
           order_date::text AS order_date,
           aging_from_order_date,
           days_waiting,
           is_late,
           cod_amount::text AS cod_amount,
           order_nos,
           CASE
             WHEN days_waiting IS NULL THEN 'No date'
             WHEN days_waiting <= 10 THEN '0–10 days'
             WHEN days_waiting <= 20 THEN '11–20 days'
             WHEN days_waiting <= 30 THEN '21–30 days'
             ELSE '31+ days'
           END AS bucket
    FROM settlements_delivered_not_paid
    ORDER BY days_waiting DESC NULLS LAST, cn
  `);
}

export function listUnmatched(): Promise<QueueRow[]> {
  return query<QueueRow>(`
    SELECT q.id::text AS id,
           q.cn_norm,
           c.name AS courier,
           st.statement_ref,
           q.order_ref_raw,
           q.reason,
           l.cod_collected::text AS cod_collected
    FROM settlement_unmatched_queue AS q
    JOIN couriers AS c ON c.id = q.courier_id
    JOIN settlement_lines AS l ON l.id = q.settlement_line_id
    JOIN courier_settlements AS st ON st.id = l.settlement_id
    WHERE q.status = 'unmatched'
    ORDER BY q.id DESC
    LIMIT 200
  `);
}

export function listCodMismatches(): Promise<CodMismatchRow[]> {
  return query<CodMismatchRow>(`
    SELECT settlement_line_id::text AS settlement_line_id,
           statement_ref,
           courier,
           cn_norm,
           expected_cod::text AS expected_cod,
           cod_collected::text AS cod_collected,
           cod_difference::text AS cod_difference
    FROM settlement_cod_mismatch
    ORDER BY statement_ref, cn_norm
    LIMIT 200
  `);
}

export function listPaidNotDelivered(): Promise<PaidNotDeliveredRow[]> {
  return query<PaidNotDeliveredRow>(`
    SELECT settlement_line_id::text AS settlement_line_id,
           statement_ref,
           courier,
           cn_norm,
           cod_collected::text AS cod_collected,
           shipment_status::text AS shipment_status
    FROM settlements_paid_not_delivered
    ORDER BY statement_ref, cn_norm
    LIMIT 200
  `);
}

export function listBankFlags(): Promise<BankFlagRow[]> {
  return query<BankFlagRow>(`
    SELECT settlement_id::text AS settlement_id,
           statement_ref,
           net_payable::text AS net_payable,
           expected_bank_amount::text AS expected_bank_amount,
           bank_received::text AS bank_received,
           bank_difference::text AS bank_difference
    FROM settlement_bank_difference
    WHERE bank_check = 'bank_difference_flagged'
    ORDER BY statement_ref
    LIMIT 200
  `);
}

export function listRemittedOpen(): Promise<RemittedOpenRow[]> {
  return query<RemittedOpenRow>(`
    SELECT order_id::text AS order_id,
           order_no,
           statement_ref,
           payment_display
    FROM orders_remitted_bank_not_matched
    ORDER BY order_no
    LIMIT 200
  `);
}

export function listDuplicateReviews(): Promise<DuplicateReviewRow[]> {
  return query<DuplicateReviewRow>(`
    SELECT id::text AS id, source_key, issue_code, detail
    FROM import_review_items
    WHERE area = 'courier_payments'
      AND status = 'open'
      AND issue_code IN ('duplicate_cod_paid', 'duplicate_line_in_file')
    ORDER BY id DESC
    LIMIT 200
  `);
}

async function accountantId(client: {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: { id: string }[] }>;
}): Promise<string> {
  const rows = await client.query(`SELECT id::text AS id FROM users WHERE email = $1`, [ACCOUNTANT_ACTOR_EMAIL]);
  const id = rows.rows[0]?.id;
  if (!id) throw new Error("The accountant placeholder user is missing. Run migrations.");
  return id;
}

export async function markReceived(settlementId: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await accountantId(client);
    await client.query(`SELECT mark_settlement_received($1::bigint, $2::bigint)`, [settlementId, actor]);
  });
}

export async function linkBankReceipt(input: {
  settlementId: string;
  bankName: string;
  receivedDate: string;
  amount: string;
  reference: string;
  description: string;
  amountApplied: string;
  moneyAccountId: string;
}): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await accountantId(client);
    await client.query(
      `SELECT link_settlement_bank_receipt(
         $1::bigint, $2, $3::date, $4::numeric, $5, $6, $7::numeric, $8::bigint, $9::bigint
       )`,
      [
        input.settlementId,
        input.bankName,
        input.receivedDate,
        input.amount,
        input.reference || null,
        input.description,
        input.amountApplied,
        actor,
        input.moneyAccountId,
      ],
    );
  });
}
