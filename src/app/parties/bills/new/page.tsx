import Link from "next/link";
import { createBill } from "@/app/parties/actions";
import { BillForm, type BillAccountChoice, type BillPartyChoice } from "@/app/parties/bill-form";
import { safeDbError } from "@/lib/db";
import { getSession } from "@/lib/session";
import { listMoneyAccounts } from "@/lib/expenses";
import { isPartyBillType } from "@/lib/party-format";
import { listPartyOptions } from "@/lib/parties";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "New bill" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function NewBillPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);
  const requestedType = one(params.type);
  const billType = isPartyBillType(requestedType) ? requestedType : "credit_sale";
  const partyId = one(params.party);

  let parties: BillPartyChoice[] = [];
  let accounts: BillAccountChoice[] = [];
  let loadError: string | null = null;
  try {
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
  } catch (err) {
    loadError = safeDbError(err);
  }

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/parties">Parties</Link>
      </p>
      <header>
        <p className="eyebrow">Parties</p>
        <h1>New bill</h1>
        <p className="lede">
          Credit, cash, return, payment, or adjustment. The preview is the net before you save. Stock leaves the
          warehouse when a sale is saved, and comes back on a return. A payment does not move stock.
        </p>
      </header>
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      <BillForm
        action={createBill}
        parties={parties}
        accounts={accounts}
        submitLabel="Save bill"
        csrfToken={(await getSession())?.csrfToken ?? ""}
        defaults={{
          billId: null,
          billType,
          billDate: "",
          partyId,
          walkInName: "",
          originalBillNo: "",
          discount: "0",
          notes: "",
          previousNet: 0,
          editing: false,
          lines: [],
          payments: [],
        }}
      />
    </div>
  );
}
