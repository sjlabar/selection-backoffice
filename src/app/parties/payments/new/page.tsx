import Link from "next/link";
import { createBill } from "@/app/parties/actions";
import { safeDbError } from "@/lib/db";
import { listMoneyAccounts, type MoneyAccountOption } from "@/lib/expenses";
import { listPartyOptions, type PartyOption } from "@/lib/parties";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Payment received" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function NewPaymentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);
  const partyId = one(params.party);

  let parties: PartyOption[] = [];
  let accounts: MoneyAccountOption[] = [];
  let loadError: string | null = null;
  try {
    [parties, accounts] = await Promise.all([listPartyOptions(), listMoneyAccounts()]);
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
        <h1>Payment received</h1>
        <p className="lede">
          Money in from a party lowers what they owe. It is not an expense. Split it across accounts when one receipt
          is cash and bank. An offset is a note, not money into an account.
        </p>
      </header>
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
      <section className="panel">
        <form action={createBill} className="form-grid">
          <CsrfField />
          <input type="hidden" name="bill_type" value="payment" />
          <input type="hidden" name="discount" value="0" />
          <p>
            <label htmlFor="bill_date">Date</label>
            <input id="bill_date" name="bill_date" type="date" required />
          </p>
          <p>
            <label htmlFor="party_id">Party</label>
            <select id="party_id" name="party_id" required defaultValue={partyId}>
              <option value="">Choose</option>
              {parties.map((party) => (
                <option key={party.id} value={party.id}>
                  {party.party_code} {party.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="pay_account_0">Account</label>
            <select id="pay_account_0" name="pay_account_0" defaultValue="CASH">
              {accounts.map((account) => (
                <option key={account.code} value={account.code}>
                  {account.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="pay_amount_0">Amount</label>
            <input id="pay_amount_0" name="pay_amount_0" inputMode="decimal" required />
          </p>
          <p>
            <label htmlFor="pay_ref_0">Reference</label>
            <input id="pay_ref_0" name="pay_ref_0" />
          </p>
          <p>
            <label htmlFor="pay_account_1">Second account</label>
            <select id="pay_account_1" name="pay_account_1" defaultValue="">
              <option value="">None</option>
              {accounts.map((account) => (
                <option key={account.code} value={account.code}>
                  {account.name}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="pay_amount_1">Second amount</label>
            <input id="pay_amount_1" name="pay_amount_1" inputMode="decimal" />
          </p>
          <p>
            <label>
              <input type="checkbox" name="pay_offset_2" value="1" /> Offset instead of the third amount
            </label>
            <input name="pay_amount_2" inputMode="decimal" placeholder="Offset amount" aria-label="Offset amount" />
            <input name="pay_note_2" placeholder="Why this is not money in" aria-label="Offset note" />
          </p>
          <p>
            <label htmlFor="notes">Notes</label>
            <input id="notes" name="notes" />
          </p>
          <p className="form-actions">
            <button type="submit">Save payment</button>
          </p>
        </form>
      </section>
    </div>
  );
}
