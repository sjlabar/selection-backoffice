import Link from "next/link";
import { previewCourierStatement } from "@/app/payments/actions";
import { CsrfField } from "@/components/csrf-field";
import { getPool, safeDbError } from "@/lib/db";
import { listCourierAccountOptions, type CourierAccountOption } from "@/lib/statement-upload";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Upload statement" };

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw ?? "";
}

export default async function UploadStatementPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const error = one(params.error);

  let accounts: CourierAccountOption[] = [];
  let loadError: string | null = null;
  const client = await getPool().connect();
  try {
    await client.query("SET TIME ZONE 'Asia/Karachi'");
    accounts = await listCourierAccountOptions(client);
  } catch (err) {
    loadError = safeDbError(err);
  } finally {
    client.release();
  }

  return (
    <div className="stack">
      <p className="back-link">
        <Link href="/payments">Courier payments</Link>
      </p>
      <header>
        <p className="eyebrow">Payments</p>
        <h1>Upload a courier statement</h1>
        <p className="lede">
          Pick the courier, the account, and the statement reference, then choose the file. The next
          screen is a dry run. Nothing is written to the statement until you confirm. The file stays
          in the database for that confirm, not on local disk.
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}

      <section className="panel">
        <form className="form-grid" action={previewCourierStatement}>
          <CsrfField />
          <p>
            <label htmlFor="courier">Courier</label>
            <select id="courier" name="courier" required defaultValue="mnp">
              <option value="mnp">M&P</option>
              <option value="leopards">Leopards</option>
              <option value="tcs">TCS</option>
              <option value="postex">PostEx</option>
              <option value="trax">Trax</option>
            </select>
          </p>
          <p>
            <label htmlFor="account">Account</label>
            <select id="account" name="account" required defaultValue="">
              <option value="">Pick an account</option>
              {accounts.map((account) => (
                <option key={`${account.courier}:${account.account_no}`} value={account.account_no}>
                  {account.courier_name} · {account.account_no}
                  {account.account_name ? ` · ${account.account_name}` : ""}
                </option>
              ))}
            </select>
          </p>
          <p>
            <label htmlFor="statement_ref">Statement reference</label>
            <input id="statement_ref" name="statement_ref" required />
          </p>
          <p>
            <label htmlFor="statement_date">Statement date</label>
            <input id="statement_date" name="statement_date" type="date" />
          </p>
          <p>
            <label htmlFor="file">File</label>
            <input id="file" name="file" type="file" accept=".csv,.xlsx,.xls" required />
          </p>
          <p className="muted">CSV, XLSX, or a Leopards HTML .xls. Largest file is 8 MB.</p>
          <details>
            <summary>Optional fields</summary>
            <p>
              <label htmlFor="sheet">Workbook tab</label>
              <input id="sheet" name="sheet" />
            </p>
            <p>
              <label htmlFor="period_from">Period from</label>
              <input id="period_from" name="period_from" type="date" />
            </p>
            <p>
              <label htmlFor="period_to">Period to</label>
              <input id="period_to" name="period_to" type="date" />
            </p>
            <p>
              <label htmlFor="invoice_no">Invoice number</label>
              <input id="invoice_no" name="invoice_no" />
            </p>
            <p>
              <label htmlFor="courier_status">Courier status</label>
              <input id="courier_status" name="courier_status" />
            </p>
            <p>
              <label htmlFor="net">Printed net</label>
              <input id="net" name="net" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="gross_cod">Gross COD</label>
              <input id="gross_cod" name="gross_cod" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="charges">Charges</label>
              <input id="charges" name="charges" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="taxes">Taxes</label>
              <input id="taxes" name="taxes" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="adjustments">Adjustments</label>
              <input id="adjustments" name="adjustments" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="ibft_fee">M&P IBFT fee</label>
              <input id="ibft_fee" name="ibft_fee" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="adjustment">Signed adjustment</label>
              <input id="adjustment" name="adjustment" inputMode="decimal" />
            </p>
            <p>
              <label htmlFor="adjustment_note">Adjustment note</label>
              <input id="adjustment_note" name="adjustment_note" />
            </p>
            <p>
              <label htmlFor="file_kind">File kind</label>
              <select id="file_kind" name="file_kind" defaultValue="statement_detail">
                <option value="statement_detail">Statement detail</option>
                <option value="statement_summary">Statement summary</option>
                <option value="invoice_report">Invoice report</option>
                <option value="payments_list">Payments list</option>
                <option value="other">Other</option>
              </select>
            </p>
            <p>
              <label className="choice">
                <input type="checkbox" name="replace" value="1" />
                Replace while the statement is still imported
              </label>
            </p>
            <p>
              <label className="choice">
                <input type="checkbox" name="received" value="1" />
                Mark received after apply
              </label>
            </p>
          </details>
          <p className="form-actions">
            <button type="submit">Preview dry run</button>
            <Link href="/payments">Cancel</Link>
          </p>
        </form>
      </section>
    </div>
  );
}
