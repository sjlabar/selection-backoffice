import Link from "next/link";
import { safeDbError } from "@/lib/db";
import { formatPkr, isExampleText } from "@/lib/format";
import { hasPartyFilters, parsePartyFilters, partyRoleLabel } from "@/lib/party-format";
import { listParties, type PartyListRow } from "@/lib/parties";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = { title: "Parties" };

export default async function PartiesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const filters = parsePartyFilters(await searchParams);
  let rows: PartyListRow[] = [];
  let loadError: string | null = null;
  try {
    rows = await listParties(filters);
  } catch (err) {
    loadError = safeDbError(err);
  }
  const example = rows.some((row) => isExampleText(row.notes));

  return (
    <div className="stack">
      <header className="section-head">
        <div>
          <p className="eyebrow">Parties</p>
          <h1>Party balances</h1>
          <p className="lede">
            Wholesale buyers and suppliers are one list, separate from retail customers. A positive balance means the
            party owes us. The balance is calculated from the ledger, not stored on the bill.
          </p>
        </div>
        <p className="muted">
          <Link href="/parties/new">New party</Link>
          {" · "}
          <Link href="/parties/bills/new">New bill</Link>
          {" · "}
          <Link href="/parties/payments/new">Payment received</Link>
          {" · "}
          <Link href="/parties/review">Review</Link>
        </p>
      </header>

      {loadError ? <p className="error">{loadError}</p> : null}
      {example ? (
        <p className="banner">
          <strong>Example data.</strong> Rows marked EXAMPLE are synthetic. Remove them with{" "}
          <code>pnpm db:purge-example</code>.
        </p>
      ) : null}

      <section className="panel">
        <form className="filters" method="get" action="/parties">
          <label className="search">
            Search
            <input name="q" defaultValue={filters.q ?? ""} placeholder="Code, name, city" />
          </label>
          <label>
            Role
            <select name="role" defaultValue={filters.role ?? ""}>
              <option value="">All</option>
              <option value="buyer">Buyers</option>
              <option value="supplier">Suppliers</option>
            </select>
          </label>
          <p className="form-actions">
            <button type="submit">Filter</button>
            {hasPartyFilters(filters) ? <Link href="/parties">Clear</Link> : null}
          </p>
        </form>
      </section>

      <section>
        <h2>{rows.length} parties</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Code</th>
                <th>Name</th>
                <th>Role</th>
                <th>City</th>
                <th>Balance</th>
                <th>Limit</th>
                <th>Overdue</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={7}>No parties yet. Add one, or import a local parties file.</td>
                </tr>
              ) : (
                rows.map((row) => {
                  const overLimit =
                    row.credit_limit !== null && Number(row.balance) > Number(row.credit_limit);
                  return (
                    <tr key={row.id}>
                      <td>
                        <Link href={`/parties/${row.id}`}>{row.party_code}</Link>
                        {isExampleText(row.notes) ? <span className="badge warn"> Example</span> : null}
                      </td>
                      <td>{row.name}</td>
                      <td>{partyRoleLabel(row.is_buyer, row.is_supplier)}</td>
                      <td>{row.city ?? "—"}</td>
                      <td>
                        {formatPkr(row.balance)}
                        {overLimit ? <span className="badge warn"> Over limit</span> : null}
                      </td>
                      <td>{row.credit_limit === null ? "Not set" : formatPkr(row.credit_limit)}</td>
                      <td>{Number(row.overdue) > 0 ? formatPkr(row.overdue) : "—"}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
