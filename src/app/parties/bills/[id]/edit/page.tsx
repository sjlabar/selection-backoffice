import Link from "next/link";
import { notFound } from "next/navigation";
import { updateBill } from "@/app/parties/actions";
import { BillForm, type BillAccountChoice, type BillPartyChoice } from "@/app/parties/bill-form";
import { safeDbError } from "@/lib/db";
import { getSession } from "@/lib/session";
import { listMoneyAccounts } from "@/lib/expenses";
import { isOrderId } from "@/lib/order-format";
import { getBill, listPartyOptions, type BillDetail } from "@/lib/parties";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Edit bill" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function EditBillPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  if (!isOrderId(id)) notFound();
  const error = one((await searchParams).error);

  let bill: BillDetail | null = null;
  let parties: BillPartyChoice[] = [];
  let accounts: BillAccountChoice[] = [];
  let loadError: string | null = null;
  try {
    bill = await getBill(id);
    if (bill && bill.status === "active") {
      const [partyRows, accountRows] = await Promise.all([listPartyOptions(), listMoneyAccounts()]);
      parties = partyRows.map((row) => ({
        id: row.id,
        code: row.party_code,
        name: row.name,
        balance: Number(row.balance),
        limit: row.credit_limit === null ? null : Number(row.credit_limit),
        isBuyer: row.is_buyer,
      }));
      accounts = accountRows.map((row) => ({ code: row.code, name: row.name }));
    }
  } catch (err) {
    loadError = safeDbError(err);
  }
  if (!loadError && (!bill || bill.status !== "active")) notFound();
  if (!bill) {
    return (
      <div className="stack">
        <p className="error">{loadError}</p>
      </div>
    );
  }

  return (
    <div className="stack">
      <p className="back-link">
        <Link href={`/parties/bills/${bill.id}`}>{bill.bill_no}</Link>
      </p>
      <header>
        <p className="eyebrow">Edit</p>
        <h1>{bill.bill_no}</h1>
        <p className="lede">
          The bill number does not change. Saving posts only the stock difference. A manager or the owner can edit.
        </p>
      </header>
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      <BillForm
        action={updateBill}
        parties={parties}
        accounts={accounts}
        submitLabel="Save edit"
        csrfToken={(await getSession())?.csrfToken ?? ""}
        defaults={{
          billId: bill.id,
          billType: bill.bill_type,
          billDate: bill.bill_date.slice(0, 10),
          partyId: bill.party_id ?? "",
          walkInName: bill.walk_in_name ?? "",
          originalBillNo: bill.original_bill_no ?? "",
          discount: bill.discount,
          notes: bill.notes ?? "",
          previousNet: Number(bill.net_amount),
          editing: true,
          lines: bill.lines.map((line) => ({
            id: line.id,
            sku: line.sku_code,
            qty: String(line.qty),
            rate: line.rate,
            below: line.below_cost_confirmed,
            rateOk: true,
            location: line.to_location_code ?? "WH",
          })),
          payments: bill.payments.map((pay) => ({
            account: pay.account_code ?? "",
            amount: pay.amount,
            offset: pay.is_offset,
            note: pay.offset_note ?? "",
            reference: pay.reference ?? "",
          })),
        }}
      />
    </div>
  );
}
