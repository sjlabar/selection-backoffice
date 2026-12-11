import Link from "next/link";
import { createParty } from "@/app/parties/actions";

import { CsrfField } from "@/components/csrf-field";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "New party" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function NewPartyPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/parties">Parties</Link>
      </p>
      <header>
        <p className="eyebrow">Parties</p>
        <h1>New party</h1>
        <p className="lede">
          A party is a wholesale buyer, a supplier, or both. Retail customers stay on the orders list. Opening balance
          is set here. Later changes are the owner only.
        </p>
      </header>
      {error ? <p className="error">{error}</p> : null}
      <section className="panel">
        <form action={createParty} className="form-grid">
          <CsrfField />
          <p>
            <label htmlFor="party_code">Code</label>
            <input id="party_code" name="party_code" required placeholder="P-EX-020" />
          </p>
          <p>
            <label htmlFor="name">Name</label>
            <input id="name" name="name" required />
          </p>
          <p>
            <label htmlFor="contact_name">Contact</label>
            <input id="contact_name" name="contact_name" />
          </p>
          <p>
            <label htmlFor="phone">Phone</label>
            <input id="phone" name="phone" />
          </p>
          <p>
            <label htmlFor="city">City</label>
            <input id="city" name="city" />
          </p>
          <p>
            <label htmlFor="address">Address</label>
            <input id="address" name="address" />
          </p>
          <p>
            <label htmlFor="credit_limit">Credit limit (blank = none)</label>
            <input id="credit_limit" name="credit_limit" inputMode="decimal" />
          </p>
          <p>
            <label htmlFor="terms_days">Payment terms (days)</label>
            <input id="terms_days" name="terms_days" inputMode="numeric" placeholder="15" />
          </p>
          <p>
            <label htmlFor="opening_balance">Opening balance</label>
            <input id="opening_balance" name="opening_balance" inputMode="decimal" defaultValue="0" />
          </p>
          <p>
            <label htmlFor="opening_date">Opening date</label>
            <input id="opening_date" name="opening_date" type="date" />
          </p>
          <p>
            <label>
              <input type="checkbox" name="is_buyer" value="1" defaultChecked /> Buyer
            </label>
            <label>
              <input type="checkbox" name="is_supplier" value="1" /> Supplier
            </label>
          </p>
          <p>
            <label htmlFor="notes">Notes</label>
            <input id="notes" name="notes" />
          </p>
          <p className="form-actions">
            <button type="submit">Save party</button>
          </p>
        </form>
      </section>
    </div>
  );
}
