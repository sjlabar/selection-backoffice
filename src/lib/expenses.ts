import { ACCOUNTANT_ACTOR_EMAIL, OWNER_ACTOR_EMAIL } from "@/lib/actors";
import { query, withTransaction } from "@/lib/db";
import type { ExpenseListFilters } from "@/lib/expense-format";
import type { PoolClient } from "pg";

export type MoneyAccountOption = {
  id: string;
  code: string;
  name: string;
  account_type: string;
};

export type ExpenseCategoryOption = {
  code: string;
  name: string;
  pnl_group: string;
  is_production: boolean;
  is_auto_only: boolean;
  is_active: boolean;
};

export type ExpenseListRow = {
  id: string;
  expense_no: string;
  expense_date: string;
  category_code: string;
  category_name: string;
  pnl_group: string;
  amount: string;
  status: string;
  source: string;
  vendor_name: string | null;
  description: string | null;
  notes: string | null;
  paid_from_code: string | null;
  paid_from_name: string | null;
  entered_by_name: string | null;
  production_lot_id: string | null;
};

export type ExpenseDetail = ExpenseListRow & {
  production_lot_no: string | null;
  payment_reference: string | null;
  rejection_reason: string | null;
  void_reason: string | null;
  parent_expense_id: string | null;
  parent_expense_no: string | null;
  reverses_expense_id: string | null;
  reverses_expense_no: string | null;
  settlement_id: string | null;
  recurring_period: string | null;
  auto_approved: boolean;
};

export type ExpenseAuditRow = {
  action: string;
  reason: string | null;
  changed_at: Date;
  changed_by_name: string | null;
  old_values: unknown;
  new_values: unknown;
};

export type ExpenseAttachmentRow = {
  id: string;
  file_name: string;
  receipt_ref: string | null;
  mime_type: string | null;
  uploaded_at: Date;
};

export type PendingExpenseRow = {
  id: string;
  expense_no: string;
  expense_date: string;
  category: string;
  amount: string;
  source: string;
  entered_by_name: string | null;
  days_waiting: number | null;
  notes: string | null;
};

export type DraftExpenseRow = {
  id: string;
  expense_no: string;
  expense_date: string;
  category: string;
  amount: string;
  source: string;
  recurring_period: string | null;
  notes: string | null;
};

export type DuplicateExpenseRow = {
  expense_date: string;
  category_name: string;
  amount: string;
  vendor: string;
  rows_count: number;
  expense_nos: string[];
};

export type ProductionExtraRow = {
  id: string;
  expense_no: string;
  expense_date: string;
  category: string;
  signed_amount: string;
  vendor_name: string | null;
};

export type MonthlyCategoryRow = {
  month: string;
  category_code: string;
  category_name: string;
  pnl_group: string;
  rows_count: number;
  amount: string;
};

export type MonthlyPnlRow = {
  month: string;
  advertising: string | null;
  ads_tax_charges: string | null;
  courier_non_cod: string | null;
  staff: string | null;
  premises_utilities: string | null;
  packing_material: string | null;
  transport: string | null;
  office_misc: string | null;
  software_subscriptions: string | null;
  production_extra: string | null;
  operating_expenses_total: string | null;
  production_lot_cost: string | null;
};

export type RecurringTemplateRow = {
  id: string;
  name: string;
  category_name: string;
  default_amount: string | null;
  paid_from_name: string | null;
  due_day: number | null;
  start_month: string;
  is_active: boolean;
};

export type LinkedExpenseRow = {
  id: string;
  expense_no: string;
  status: string;
  amount: string;
};

async function actorId(client: PoolClient, email: string): Promise<string> {
  const found = await client.query<{ id: string }>(`SELECT id::text AS id FROM users WHERE email = $1`, [
    email,
  ]);
  const id = found.rows[0]?.id;
  if (!id) throw new Error("The placeholder user is missing. Run migrations.");
  return id;
}

export function listMoneyAccounts(): Promise<MoneyAccountOption[]> {
  return query<MoneyAccountOption>(`
    SELECT id::text AS id, code, name, account_type::text AS account_type
    FROM money_accounts
    WHERE is_active
    ORDER BY code
  `);
}

export function listExpenseCategories(activeOnly = true): Promise<ExpenseCategoryOption[]> {
  return query<ExpenseCategoryOption>(
    `
    SELECT code, name, pnl_group::text AS pnl_group, is_production, is_auto_only, is_active
    FROM expense_categories
    WHERE NOT $1::boolean OR is_active
    ORDER BY sort_order, code
  `,
    [activeOnly],
  );
}

export function listExpenses(filters: ExpenseListFilters): Promise<ExpenseListRow[]> {
  const month = filters.month === null ? null : `${filters.month}-01`;
  return query<ExpenseListRow>(
    `
    SELECT e.id::text AS id,
           e.expense_no,
           e.expense_date::text AS expense_date,
           c.code AS category_code,
           c.name AS category_name,
           c.pnl_group::text AS pnl_group,
           e.amount::text AS amount,
           e.status::text AS status,
           e.source::text AS source,
           e.vendor_name,
           e.description,
           e.notes,
           m.code AS paid_from_code,
           m.name AS paid_from_name,
           u.display_name AS entered_by_name,
           e.production_lot_id::text AS production_lot_id
    FROM expenses AS e
    JOIN expense_categories AS c ON c.id = e.category_id
    LEFT JOIN money_accounts AS m ON m.id = e.paid_from_account_id
    LEFT JOIN users AS u ON u.id = e.entered_by
    WHERE ($1::text IS NULL OR e.status::text = $1)
      AND ($2::text IS NULL OR c.code = $2)
      AND ($3::date IS NULL OR date_trunc('month', e.expense_date)::date = $3::date)
      AND (
        $4::text IS NULL
        OR e.expense_no ILIKE '%' || $4 || '%'
        OR coalesce(e.vendor_name, '') ILIKE '%' || $4 || '%'
        OR coalesce(e.description, '') ILIKE '%' || $4 || '%'
      )
    ORDER BY e.expense_date DESC, e.id DESC
    LIMIT 300
  `,
    [filters.status, filters.category, month, filters.q],
  );
}

export async function getExpense(id: string): Promise<ExpenseDetail | null> {
  const rows = await query<ExpenseDetail>(
    `
    SELECT e.id::text AS id,
           e.expense_no,
           e.expense_date::text AS expense_date,
           c.code AS category_code,
           c.name AS category_name,
           c.pnl_group::text AS pnl_group,
           e.amount::text AS amount,
           e.status::text AS status,
           e.source::text AS source,
           e.vendor_name,
           e.description,
           e.notes,
           m.code AS paid_from_code,
           m.name AS paid_from_name,
           u.display_name AS entered_by_name,
           e.production_lot_id::text AS production_lot_id,
           lot.lot_no AS production_lot_no,
           e.payment_reference,
           e.rejection_reason,
           e.void_reason,
           e.parent_expense_id::text AS parent_expense_id,
           p.expense_no AS parent_expense_no,
           e.reverses_expense_id::text AS reverses_expense_id,
           r.expense_no AS reverses_expense_no,
           e.settlement_id::text AS settlement_id,
           e.recurring_period::text AS recurring_period,
           e.auto_approved
    FROM expenses AS e
    JOIN expense_categories AS c ON c.id = e.category_id
    LEFT JOIN money_accounts AS m ON m.id = e.paid_from_account_id
    LEFT JOIN users AS u ON u.id = e.entered_by
    LEFT JOIN expenses AS p ON p.id = e.parent_expense_id
    LEFT JOIN expenses AS r ON r.id = e.reverses_expense_id
    LEFT JOIN production_lots AS lot ON lot.id = e.production_lot_id
    WHERE e.id = $1
  `,
    [id],
  );
  return rows[0] ?? null;
}

export function listExpenseAudit(id: string): Promise<ExpenseAuditRow[]> {
  return query<ExpenseAuditRow>(
    `
    SELECT a.action, a.reason, a.changed_at, u.display_name AS changed_by_name, a.old_values, a.new_values
    FROM audit_log AS a
    LEFT JOIN users AS u ON u.id = a.changed_by
    WHERE a.table_name = 'expenses' AND a.row_id = $1
    ORDER BY a.changed_at, a.id
  `,
    [id],
  );
}

export function listExpenseAttachments(id: string): Promise<ExpenseAttachmentRow[]> {
  return query<ExpenseAttachmentRow>(
    `
    SELECT id::text AS id, file_name, receipt_ref, mime_type, uploaded_at
    FROM expense_attachments
    WHERE expense_id = $1
    ORDER BY uploaded_at, id
  `,
    [id],
  );
}

export function listPendingExpenses(): Promise<PendingExpenseRow[]> {
  return query<PendingExpenseRow>(`
    SELECT e.id::text AS id,
           e.expense_no,
           e.expense_date::text AS expense_date,
           p.category,
           p.amount::text AS amount,
           p.source::text AS source,
           u.display_name AS entered_by_name,
           p.days_waiting::int AS days_waiting,
           e.notes
    FROM expenses_pending_approval AS p
    JOIN expenses AS e ON e.id = p.id
    LEFT JOIN users AS u ON u.id = p.entered_by
    ORDER BY p.submitted_at NULLS LAST, e.id
  `);
}

export function listDraftExpenses(): Promise<DraftExpenseRow[]> {
  return query<DraftExpenseRow>(`
    SELECT e.id::text AS id,
           d.expense_no,
           d.expense_date::text AS expense_date,
           d.category,
           d.amount::text AS amount,
           d.source::text AS source,
           d.recurring_period::text AS recurring_period,
           e.notes
    FROM expenses_drafts_pending AS d
    JOIN expenses AS e ON e.id = d.id
    ORDER BY d.expense_date, d.id
  `);
}

export function listDuplicateExpenses(): Promise<DuplicateExpenseRow[]> {
  return query<DuplicateExpenseRow>(`
    SELECT d.expense_date::text AS expense_date,
           c.name AS category_name,
           d.amount::text AS amount,
           d.vendor,
           d.rows_count::int AS rows_count,
           d.expense_nos
    FROM expenses_possible_duplicates AS d
    JOIN expense_categories AS c ON c.id = d.category_id
    ORDER BY d.expense_date DESC, c.name
  `);
}

export function listProductionExtra(): Promise<ProductionExtraRow[]> {
  return query<ProductionExtraRow>(`
    SELECT id::text AS id,
           expense_no,
           expense_date::text AS expense_date,
           category,
           signed_amount::text AS signed_amount,
           vendor_name
    FROM expenses_production_extra_no_lot
    ORDER BY expense_date DESC, id DESC
  `);
}

export function listMonthlyByCategory(month: string | null): Promise<MonthlyCategoryRow[]> {
  const monthDate = month === null ? null : `${month}-01`;
  return query<MonthlyCategoryRow>(
    `
    SELECT month::text AS month,
           category_code,
           category_name,
           pnl_group,
           rows_count::int AS rows_count,
           amount::text AS amount
    FROM expenses_monthly_by_category
    WHERE $1::date IS NULL OR month = $1::date
    ORDER BY month DESC, category_code
  `,
    [monthDate],
  );
}

export function listMonthlyPnl(): Promise<MonthlyPnlRow[]> {
  return query<MonthlyPnlRow>(`
    SELECT month::text AS month,
           advertising::text AS advertising,
           ads_tax_charges::text AS ads_tax_charges,
           courier_non_cod::text AS courier_non_cod,
           staff::text AS staff,
           premises_utilities::text AS premises_utilities,
           packing_material::text AS packing_material,
           transport::text AS transport,
           office_misc::text AS office_misc,
           software_subscriptions::text AS software_subscriptions,
           production_extra::text AS production_extra,
           operating_expenses_total::text AS operating_expenses_total,
           production_lot_cost::text AS production_lot_cost
    FROM expenses_monthly_pnl
    ORDER BY month DESC
  `);
}

export function listRecurringTemplates(): Promise<RecurringTemplateRow[]> {
  return query<RecurringTemplateRow>(`
    SELECT t.id::text AS id,
           t.name,
           c.name AS category_name,
           t.default_amount::text AS default_amount,
           m.name AS paid_from_name,
           t.due_day::int AS due_day,
           t.start_month::text AS start_month,
           t.is_active
    FROM recurring_expense_templates AS t
    JOIN expense_categories AS c ON c.id = t.category_id
    LEFT JOIN money_accounts AS m ON m.id = t.paid_from_account_id
    ORDER BY t.is_active DESC, t.name
  `);
}

export function sadapayTaxRate(): Promise<string> {
  return query<{ value: string }>(`SELECT value FROM app_settings WHERE key = 'sadapay_tax_rate'`).then(
    (rows) => rows[0]?.value ?? "0.09",
  );
}

export function linkedSettlementExpense(settlementId: string): Promise<LinkedExpenseRow | null> {
  return query<LinkedExpenseRow>(
    `
    SELECT id::text AS id, expense_no, status::text AS status, amount::text AS amount
    FROM expenses
    WHERE settlement_id = $1 AND source = 'courier_settlement' AND status <> 'voided'
    ORDER BY id DESC
    LIMIT 1
  `,
    [settlementId],
  ).then((rows) => rows[0] ?? null);
}

type ExpenseWrite = {
  expenseDate: string;
  categoryCode: string;
  amount: string;
  paidFromCode: string;
  paymentReference: string;
  vendorName: string;
  description: string;
  notes: string;
  productionLotId: string | null;
  settlementId: string | null;
  submit: boolean;
};

export async function saveExpense(input: ExpenseWrite): Promise<string> {
  return withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    const result = await client.query<{ id: string }>(
      `SELECT save_expense(
         $1::date, $2, $3::numeric, $4, $5, $6, $7, $8, $9::bigint, $10::bigint, $11, $12::bigint
       )::text AS id`,
      [
        input.expenseDate,
        input.categoryCode,
        input.amount,
        input.paidFromCode || null,
        input.paymentReference || null,
        input.vendorName || null,
        input.description || null,
        input.notes || null,
        input.productionLotId,
        input.settlementId,
        input.submit,
        actor,
      ],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("The expense was not saved.");
    return id;
  });
}

export async function editExpense(id: string, input: Omit<ExpenseWrite, "settlementId" | "submit">): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    await client.query(
      `SELECT edit_expense(
         $1::bigint, $2::date, $3, $4::numeric, $5, $6, $7, $8, $9, $10::bigint, $11::bigint
       )`,
      [
        id,
        input.expenseDate,
        input.categoryCode,
        input.amount,
        input.paidFromCode || null,
        input.paymentReference || null,
        input.vendorName || null,
        input.description || null,
        input.notes || null,
        input.productionLotId,
        actor,
      ],
    );
  });
}

export async function submitExpense(id: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    await client.query(`SELECT submit_expense($1::bigint, $2::bigint)`, [id, actor]);
  });
}

export async function approveExpenses(ids: string[]): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    for (const id of ids) {
      await client.query(`SELECT approve_expense($1::bigint, $2::bigint)`, [id, actor]);
    }
  });
}

export async function sendBackExpense(id: string, reason: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    await client.query(`SELECT send_back_expense($1::bigint, $2, $3::bigint)`, [id, reason, actor]);
  });
}

export async function voidExpense(id: string, reason: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    await client.query(`SELECT void_expense($1::bigint, $2, $3::bigint)`, [id, reason, actor]);
  });
}

export async function restoreExpense(id: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    await client.query(`SELECT restore_expense($1::bigint, $2::bigint)`, [id, actor]);
  });
}

export async function reverseExpense(id: string, expenseDate: string, reason: string): Promise<string> {
  return withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    const result = await client.query<{ id: string }>(
      `SELECT reverse_expense($1::bigint, $2::date, $3, $4::bigint)::text AS id`,
      [id, expenseDate, reason, actor],
    );
    const created = result.rows[0]?.id;
    if (!created) throw new Error("The reversal was not saved.");
    return created;
  });
}

export async function addExpenseAttachment(input: {
  expenseId: string;
  fileName: string;
  receiptRef: string;
  mimeType: string;
  sha256: string;
}): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    await client.query(
      `SELECT add_expense_attachment($1::bigint, $2, $3, $4, $5, $6::bigint)`,
      [input.expenseId, input.fileName, input.receiptRef, input.mimeType, input.sha256, actor],
    );
  });
}

export async function recordMetaDailySpend(input: {
  spendDate: string;
  adAccountId: string;
  amount: string;
  notes: string;
}): Promise<string> {
  return withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    const result = await client.query<{ id: string }>(
      `SELECT record_meta_daily_spend($1::date, $2, $3::numeric, $4, $5::bigint)::text AS id`,
      [input.spendDate, input.adAccountId, input.amount, input.notes || null, actor],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("The Meta spend was not saved.");
    return id;
  });
}

export async function saveRecurringTemplate(input: {
  name: string;
  categoryCode: string;
  amount: string | null;
  paidFromCode: string;
  vendorName: string;
  dueDay: number | null;
  startMonth: string;
}): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    await client.query(
      `SELECT save_recurring_template($1, $2, $3::numeric, $4, $5, $6::integer, $7::date, $8::bigint)`,
      [
        input.name,
        input.categoryCode,
        input.amount,
        input.paidFromCode || null,
        input.vendorName || null,
        input.dueDay,
        input.startMonth,
        actor,
      ],
    );
  });
}

export async function generateRecurringDrafts(month: string): Promise<number> {
  return withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    const result = await client.query<{ count: number }>(
      `SELECT generate_recurring_drafts($1::date, $2::bigint)::int AS count`,
      [month, actor],
    );
    return result.rows[0]?.count ?? 0;
  });
}

export async function deactivateRecurringTemplate(id: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    await client.query(`SELECT deactivate_recurring_template($1::bigint, $2::bigint)`, [id, actor]);
  });
}

export async function postCourierNoncodExpense(input: {
  settlementId: string;
  amount: string;
  paidFromCode: string;
  notes: string;
}): Promise<string> {
  return withTransaction(async (client) => {
    const actor = await actorId(client, ACCOUNTANT_ACTOR_EMAIL);
    const result = await client.query<{ id: string }>(
      `SELECT post_courier_noncod_expense($1::bigint, $2::numeric, $3, $4, $5::bigint)::text AS id`,
      [input.settlementId, input.amount, input.paidFromCode || null, input.notes || null, actor],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("The expense was not saved.");
    return id;
  });
}

export async function renameExpenseCategory(code: string, name: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    await client.query(`SELECT rename_expense_category($1, $2, $3::bigint)`, [code, name, actor]);
  });
}

export async function addExpenseCategory(code: string, name: string, pnlGroup: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    await client.query(`SELECT add_expense_category($1, $2, $3::expense_pnl_group, $4::bigint)`, [
      code,
      name,
      pnlGroup,
      actor,
    ]);
  });
}

export async function deactivateExpenseCategory(code: string): Promise<void> {
  await withTransaction(async (client) => {
    const actor = await actorId(client, OWNER_ACTOR_EMAIL);
    await client.query(`SELECT deactivate_expense_category($1, $2::bigint)`, [code, actor]);
  });
}
